import { getTenantCurrency } from "../account/account-service";
import { assertBankFunds, assertFundsForChartAccount } from "../finance/bank-funds";
import { inTransaction, transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { positive, nonNegative, invalid, notInFuture } from "../../utility/helper/input-guard";
import { AssetModel, AssetStatus, DepreciationMethod, AssetAcquisitionType } from "../../model/asset/asset-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { AssetCategoryModel } from "../../model/asset/asset-category-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { TenantScope, toAggregateFilter } from "../../utility/helper/tenant-scope";
import { assetDto } from "../../utility/dtos/asset/asset-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/asset/asset-mapper";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { toDateOnly } from "../../utility/helper/date-only";
import {
  suggestPeriodDepreciation,
  computeMonthDepreciation,
  inclusiveDays,
  yearMonthKey,
  toUtcDateOnly,
} from "../../utility/helper/asset-depreciation";
import { createJournalEntry } from "../finance/journal-service";
import {
  ensureFixedAssetsAccount,
  ensureAccumulatedDepreciation,
  ensureAccountsPayable,
  ensureLossOnDisposal,
  ensureGainOnDisposal,
  ensureCashOnHand,
  ensureDepreciationExpense,
  ensureRevaluationReserve,
} from "../../utility/helper/finance-accounts";
import { BankAccountModel } from "../../model/finance/bank-account-model";

const POPULATE: [string, string][] = [
  ["categoryId", "code name"],
  ["assignedToId", "first_name last_name"],
  ["assignmentHistory.employeeId", "first_name last_name"],
  ["paymentHistory.bankAccountId", "name"],
];

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

const inTenant = (scope: TenantScope) => ({ adminId: scope.adminId, merchantId: scope.merchantId });

const round2 = (n: number): number => Math.round((n || 0) * 100) / 100;

export interface AssetListOptions {
  search?: string;
  status?: string;
  categoryId?: string;
  assignedToId?: string;
  location?: string;
  historyEmployeeId?: string;
  unassignedOnly?: boolean;
}

interface CreateAssetInput {
  name: string;
  categoryId: string;
  acquisitionType?: AssetAcquisitionType;
  serialNumber?: string;
  location?: string;
  purchaseDate?: string;
  purchaseCost?: number;
  warrantyUntil?: string;
  currentValue?: number;
  currency?: string;
  status?: AssetStatus;
  notes?: string;
  depreciationMethod?: DepreciationMethod;
  usefulLifeYears?: number;
  salvageValue?: number;
  skipAcquisitionJournal?: boolean;
  purchaseInvoiceId?: string;
  assetPurchaseId?: string;
  acquisitionJournalEntryId?: string;
  /** Purchased or opening (migration): Pending | Partial | Cleared (fully paid). */
  paymentStatus?: "Pending" | "Partial" | "Cleared";
  /** Amount already paid at create (required for Partial; ignored for Pending; optional for Cleared — defaults to full payable). */
  paidAmount?: number;
  paymentDate?: string;
  paymentMethod?: string;
  paymentReference?: string;
  bankAccountId?: string;
}

type AssetErrorCode =
  | "success"
  | "not_found"
  | "category_not_found"
  | "employee_not_found"
  | "already_disposed"
  | "already_assigned"
  | "not_assigned"
  | "maintenance_record_not_found"
  | "cost_locked"
  | "value_locked"
  | "invalid_amount"
  | "below_salvage"
  | "opening_value_required"
  | "purchase_value_required"
  | "exceeds_balance"
  | "payment_not_applicable"
  | "bank_account_required"
  | "invalid_paid_amount";

interface AssetResult {
  errorCode: AssetErrorCode;
  result: assetDto | null;
}

const generateAssetTag = async (scope: TenantScope): Promise<string> => {
  const year = new Date().getFullYear();
  return nextCode({ model: AssetModel, field: "assetTag", prefix: `AST-${year}-`, pad: 3, scope });
};

const getRetainedEarnings = async (scope: TenantScope) =>
  ChartOfAccountModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    code: "3000",
  }).lean();

const create = async (
  data: CreateAssetInput,
  scope: TenantScope,
  createdBy: string
): Promise<AssetResult> => {
  nonNegative(data.purchaseCost, "Purchase cost");
  nonNegative(data.salvageValue, "Salvage value");
  nonNegative(data.currentValue, "Current value");
  if (data.usefulLifeYears !== undefined && data.usefulLifeYears !== null && !(Number(data.usefulLifeYears) > 0)) {
    invalid("Useful life must be greater than zero.");
  }
  if (data.salvageValue && data.purchaseCost !== undefined && Number(data.salvageValue) > Number(data.purchaseCost)) {
    invalid("Salvage value cannot be more than the purchase cost.");
  }
  const category = await AssetCategoryModel.findOne({ _id: data.categoryId, ...inTenant(scope) }).lean();
  if (!category) {
    return { errorCode: "category_not_found", result: null };
  }

  const acquisitionType: AssetAcquisitionType =
    data.assetPurchaseId || data.skipAcquisitionJournal
      ? "from_purchase"
      : data.acquisitionType === "opening"
        ? "opening"
        : "purchased";

  let purchaseCost = round2(data.purchaseCost || 0);
  let currentValue = round2(data.currentValue ?? purchaseCost);
  let capitalizedAmount = 0;

  if (acquisitionType === "opening") {
    const book = round2(data.currentValue ?? 0);
    if (book <= 0) {
      return { errorCode: "opening_value_required", result: null };
    }
    currentValue = book;
    capitalizedAmount = book;
    if (purchaseCost <= 0) {
      purchaseCost = data.purchaseCost && data.purchaseCost > book ? round2(data.purchaseCost) : book;
    }
  } else if (acquisitionType === "purchased") {
    if (purchaseCost <= 0) {
      return { errorCode: "purchase_value_required", result: null };
    }
    currentValue = purchaseCost;
    capitalizedAmount = purchaseCost;
  } else {
    if (purchaseCost <= 0) {
      return { errorCode: "purchase_value_required", result: null };
    }
    currentValue = purchaseCost;
    capitalizedAmount = purchaseCost;
  }

  // Payment status on create: purchased (live AP) or opening (migration / already owned).
  const tracksPaymentOnCreate =
    acquisitionType === "purchased" || acquisitionType === "opening";
  const payableBase =
    acquisitionType === "opening"
      ? round2(purchaseCost > 0 ? purchaseCost : capitalizedAmount)
      : purchaseCost;

  let initialPayStatus: "Pending" | "Partial" | "Cleared" | null = null;
  let initialPayAmount = 0;
  let initialBankAccount: { _id: unknown; chartAccountId: unknown } | null = null;
  if (tracksPaymentOnCreate && data.paymentStatus) {
    initialPayStatus =
      data.paymentStatus === "Partial" || data.paymentStatus === "Cleared"
        ? data.paymentStatus
        : "Pending";
    if (initialPayStatus === "Partial" || initialPayStatus === "Cleared") {
      if (initialPayStatus === "Partial") {
        initialPayAmount = round2(data.paidAmount || 0);
        if (initialPayAmount <= 0 || initialPayAmount >= payableBase) {
          return { errorCode: "invalid_paid_amount", result: null };
        }
      } else {
        initialPayAmount = round2(
          data.paidAmount != null && data.paidAmount > 0 ? data.paidAmount : payableBase
        );
        if (initialPayAmount < payableBase) {
          return { errorCode: "invalid_paid_amount", result: null };
        }
        if (initialPayAmount > payableBase) {
          return { errorCode: "exceeds_balance", result: null };
        }
        initialPayAmount = payableBase;
      }
      // Optional bank account; live purchased payments fall back to Cash/Bank COA by method.
      if (data.bankAccountId) {
        const bankAccount = await BankAccountModel.findOne({
          _id: data.bankAccountId,
          ...inTenant(scope),
          status: "Active",
        }).lean();
        if (!bankAccount?.chartAccountId) {
          return { errorCode: "bank_account_required", result: null };
        }
        initialBankAccount = bankAccount as any;
        // No overdraft on the chosen bank/cash account — checked before the
        // asset is created, so a refusal leaves nothing behind.
        // Opening assets only record history (no cash leaves the ledger).
        if (acquisitionType === "purchased" && initialPayAmount > 0) await assertBankFunds(bankAccount as any, Number(initialPayAmount), scope);
      } else if (acquisitionType === "purchased" && initialPayAmount > 0) {
        // Paid from the default Cash on Hand / Bank - Main: same check, up front.
        const fallback = await ChartOfAccountModel.findOne({ ...inTenant(scope), code: data.paymentMethod === "Cash" ? "1000" : "1010" }).select("_id").lean();
        if (fallback) await assertFundsForChartAccount(fallback._id, Number(initialPayAmount), scope);
      }
    }
  } else if (acquisitionType === "purchased") {
    initialPayStatus = "Pending";
  }

  const assetTag = await generateAssetTag(scope);
  const postedDepreciationAmount =
    acquisitionType === "opening" && purchaseCost > currentValue
      ? round2(purchaseCost - currentValue)
      : 0;

  const asset = await AssetModel.create({
    assetTag,
    name: data.name,
    categoryId: data.categoryId,
    acquisitionType,
    serialNumber: data.serialNumber || null,
    location: data.location || null,
    purchaseDate: data.purchaseDate ? toDateOnly(data.purchaseDate) : null,
    purchaseCost,
    warrantyUntil: data.warrantyUntil ? toDateOnly(data.warrantyUntil) : null,
    currentValue,
    capitalizedAmount,
    currency: data.currency || (await getTenantCurrency(scope)),
    status: data.status || "In storage",
    notes: data.notes || null,
    depreciationMethod:
      data.depreciationMethod ||
      (category as any).defaultDepreciationMethod ||
      "straight_line",
    usefulLifeYears:
      data.usefulLifeYears ||
      (category as any).defaultUsefulLifeYears ||
      5,
    salvageValue: data.salvageValue || 0,
    locationHistory: data.location
      ? [{ location: data.location, date: new Date(), notes: "Initial placement", movedBy: createdBy }]
      : [],
    purchaseInvoiceId: data.purchaseInvoiceId || null,
    assetPurchaseId: data.assetPurchaseId || null,
    postedDepreciationAmount,
    valuationHistory: [],
    lastDepreciationMonth: null,
    lastDepreciationThrough: null,
    paymentStatus: initialPayStatus,
    paymentHistory: [],
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  if (data.acquisitionJournalEntryId) {
    asset.acquisitionJournalEntryId = data.acquisitionJournalEntryId as any;
    await asset.save({ timestamps: false });
  } else if (!data.skipAcquisitionJournal && capitalizedAmount > 0) {
    const fixedAssets = await ensureFixedAssetsAccount(scope, createdBy);
    const journalDate = data.purchaseDate ? toDateOnly(data.purchaseDate) : toDateOnly(new Date());
    let journal;

    if (acquisitionType === "opening") {
      const retained = await getRetainedEarnings(scope);
      if (!retained) {
        throw new Error("Chart of Accounts is missing code 3000 (Retained Earnings) for this tenant.");
      }
      // Unpaid remnant of a historical purchase → recognize AP liability.
      const unpaid =
        initialPayStatus === "Pending"
          ? payableBase
          : initialPayStatus === "Partial"
            ? round2(payableBase - initialPayAmount)
            : 0;
      const equityCredit = round2(Math.max(0, capitalizedAmount - unpaid));
      const lines: { accountId: string; debit: number; credit: number }[] = [
        { accountId: String(fixedAssets._id), debit: capitalizedAmount, credit: 0 },
      ];
      if (equityCredit > 0) {
        lines.push({ accountId: String(retained._id), debit: 0, credit: equityCredit });
      }
      if (unpaid > 0) {
        const accountsPayable = await ensureAccountsPayable(scope, createdBy);
        lines.push({ accountId: String(accountsPayable._id), debit: 0, credit: unpaid });
      }
      // If unpaid > capitalized (edge), still balance via RE debit.
      const debitSum = lines.reduce((s, l) => s + l.debit, 0);
      const creditSum = lines.reduce((s, l) => s + l.credit, 0);
      if (round2(debitSum - creditSum) !== 0) {
        const gap = round2(debitSum - creditSum);
        if (gap > 0) {
          lines.push({ accountId: String(retained._id), debit: 0, credit: gap });
        } else if (gap < 0) {
          lines.push({ accountId: String(retained._id), debit: round2(-gap), credit: 0 });
        }
      }
      journal = await createJournalEntry({
        tenant: scope,
        createdBy,
        date: journalDate,
        memo: `Opening asset ${assetTag} — ${data.name}`,
        lines,
      });
    } else {
      const accountsPayable = await ensureAccountsPayable(scope, createdBy);
      journal = await createJournalEntry({
        tenant: scope,
        createdBy,
        date: journalDate,
        memo: `Asset acquisition ${assetTag} — ${data.name}`,
        lines: [
          { accountId: String(fixedAssets._id), debit: capitalizedAmount, credit: 0 },
          { accountId: String(accountsPayable._id), debit: 0, credit: capitalizedAmount },
        ],
      });
    }
    asset.acquisitionJournalEntryId = journal._id as any;
    await asset.save({ timestamps: false });
  }

  // Record initial paid amount on create.
  if (initialPayStatus && initialPayStatus !== "Pending" && initialPayAmount > 0) {
    const payDate = data.paymentDate
      ? toDateOnly(data.paymentDate)
      : data.purchaseDate
        ? toDateOnly(data.purchaseDate)
        : toDateOnly(new Date());

    if (acquisitionType === "purchased") {
      const accountsPayable = await ensureAccountsPayable(scope, createdBy);
      let creditAccountId: string;
      let bankAccountId: unknown = null;
      if (initialBankAccount) {
        creditAccountId = String(initialBankAccount.chartAccountId);
        bankAccountId = initialBankAccount._id;
      } else {
        const code = data.paymentMethod === "Cash" ? "1000" : "1010";
        const cashOrBank = await ChartOfAccountModel.findOne({ ...inTenant(scope), code }).lean();
        if (!cashOrBank) {
          throw new Error(`Chart of Accounts is missing code ${code} for this tenant.`);
        }
        creditAccountId = String(cashOrBank._id);
      }
      const payJournal = await createJournalEntry({
        tenant: scope,
        createdBy,
        date: payDate,
        memo: `Payment sent — Asset ${assetTag}`,
        lines: [
          { accountId: String(accountsPayable._id), debit: initialPayAmount, credit: 0 },
          { accountId: creditAccountId, debit: 0, credit: initialPayAmount },
        ],
      });
      asset.paymentHistory = [
        {
          date: payDate,
          amount: initialPayAmount,
          method: data.paymentMethod || null,
          reference: data.paymentReference || null,
          bankAccountId: bankAccountId as any,
          journalEntryId: payJournal._id as any,
        },
      ] as any;
    } else {
      // Opening / historical: store payment detail without cash GL (already happened).
      asset.paymentHistory = [
        {
          date: payDate,
          amount: initialPayAmount,
          method: data.paymentMethod || null,
          reference: data.paymentReference || null,
          bankAccountId: (initialBankAccount?._id as any) || null,
          journalEntryId: null,
        },
      ] as any;
    }
    asset.paymentStatus = initialPayAmount >= payableBase ? "Cleared" : "Partial";
    await asset.save({ timestamps: false });
  } else if (initialPayStatus === "Pending") {
    asset.paymentStatus = "Pending";
    await asset.save({ timestamps: false });
  }

  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: AssetListOptions = {}
): Promise<{ totalCount: number; result: assetDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["name", "assetTag", "serialNumber"]),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      categoryId: "categoryId",
      assignedToId: "assignedToId",
      location: "location",
    }),
    ...(options.historyEmployeeId ? { "assignmentHistory.employeeId": options.historyEmployeeId } : {}),
    ...(options.unassignedOnly ? { assignedToId: null, status: { $ne: "Disposed" } } : {}),
  };

  let cursor = AssetModel.find(query).skip(startIndex).limit(limit).sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  const count = await AssetModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<assetDto | null> => {
  let cursor = AssetModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  return data ? mapDbToDto(data) : null;
};

const UPDATABLE_FIELDS: (keyof CreateAssetInput)[] = [
  "name",
  "categoryId",
  "serialNumber",
  "purchaseDate",
  "purchaseCost",
  "warrantyUntil",
  "currency",
  "notes",
  "depreciationMethod",
  "usefulLifeYears",
  "salvageValue",
];

const update = async (
  id: string,
  data: Partial<CreateAssetInput>,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  if (data.currentValue !== undefined) {
    return { errorCode: "value_locked", result: null };
  }
  if (
    (asset.acquisitionJournalEntryId || asset.purchaseInvoiceId || asset.assetPurchaseId) &&
    data.purchaseCost !== undefined &&
    Number(data.purchaseCost) !== Number(asset.purchaseCost || 0)
  ) {
    return { errorCode: "cost_locked", result: null };
  }
  if (data.categoryId !== undefined) {
    const category = await AssetCategoryModel.findOne({ _id: data.categoryId, adminId: asset.adminId, merchantId: asset.merchantId }).lean();
    if (!category) {
      return { errorCode: "category_not_found", result: null };
    }
  }

  for (const field of UPDATABLE_FIELDS) {
    if (data[field] === undefined) continue;
    if (field === "purchaseDate" || field === "warrantyUntil") {
      (asset as any)[field] = data[field] ? toDateOnly(data[field] as string) : null;
    } else {
      (asset as any)[field] = data[field];
    }
  }

  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface AssignAssetInput {
  employeeId: string;
  assignedDate?: string;
  notes?: string;
}

const assign = async (
  id: string,
  data: AssignAssetInput,
  filter: Record<string, unknown>,
  actingUserId: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  if (asset.assignedToId) {
    return { errorCode: "already_assigned", result: null };
  }
  const employee = await EmployeeModel.findOne({ _id: data.employeeId, adminId: asset.adminId, merchantId: asset.merchantId });
  if (!employee) {
    return { errorCode: "employee_not_found", result: null };
  }

  const assignedDate = data.assignedDate ? toDateOnly(data.assignedDate) : new Date();
  asset.assignmentHistory.unshift({
    employeeId: employee._id as any,
    assignedDate,
    returnDate: null,
    notes: data.notes || null,
    assignedBy: actingUserId as any,
  });
  asset.assignedToId = employee._id as any;
  asset.assignedDate = assignedDate;
  asset.status = "In use";
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface ReturnAssetInput {
  returnDate?: string;
  notes?: string;
}

const returnAsset = async (
  id: string,
  data: ReturnAssetInput,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  if (!asset.assignedToId) {
    return { errorCode: "not_assigned", result: null };
  }

  const returnDate = data.returnDate ? toDateOnly(data.returnDate) : new Date();
  const openEntry = asset.assignmentHistory.find((h) => !h.returnDate);
  if (openEntry) {
    openEntry.returnDate = returnDate;
    if (data.notes) openEntry.notes = data.notes;
  }
  asset.assignedToId = null;
  asset.assignedDate = null;
  asset.status = "In storage";
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface MaintenanceInput {
  date?: string;
  type?: string;
  description?: string;
  cost?: number;
  vendor?: string;
  status?: string;
  nextMaintenanceDate?: string;
}

const addMaintenance = async (
  id: string,
  data: MaintenanceInput,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }

  asset.maintenanceHistory.unshift({
    date: data.date ? toDateOnly(data.date) : new Date(),
    type: data.type || null,
    description: data.description || null,
    cost: data.cost || 0,
    vendor: data.vendor || null,
    status: data.status || "Completed",
    nextMaintenanceDate: data.nextMaintenanceDate ? toDateOnly(data.nextMaintenanceDate) : null,
  });
  if (data.type === "Breakdown" || data.status === "In Progress") {
    asset.status = "Maintenance";
  }
  restoreStatusAfterMaintenance(asset);
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

const restoreStatusAfterMaintenance = (asset: { status?: AssetStatus | null; assignedToId?: unknown; maintenanceHistory: { status?: string | null }[] }) => {
  if (asset.status === "Disposed") return;
  const stillOpen = (asset.maintenanceHistory || []).some((r) => r.status === "In Progress");
  if (stillOpen) {
    asset.status = "Maintenance";
    return;
  }
  asset.status = asset.assignedToId ? "In use" : "In storage";
};

const updateMaintenance = async (
  id: string,
  recordId: string,
  data: MaintenanceInput,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  const record = (asset.maintenanceHistory as any).find((r: any) => String(r._id) === recordId);
  if (!record) {
    return { errorCode: "maintenance_record_not_found", result: null };
  }
  if (data.date !== undefined) record.date = data.date ? toDateOnly(data.date) : null;
  if (data.type !== undefined) record.type = data.type;
  if (data.description !== undefined) record.description = data.description;
  if (data.cost !== undefined) record.cost = data.cost;
  if (data.vendor !== undefined) record.vendor = data.vendor;
  if (data.status !== undefined) record.status = data.status;
  if (data.nextMaintenanceDate !== undefined) {
    record.nextMaintenanceDate = data.nextMaintenanceDate ? toDateOnly(data.nextMaintenanceDate) : null;
  }
  restoreStatusAfterMaintenance(asset);
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface InsuranceInput {
  policyNo?: string;
  provider?: string;
  startDate?: string;
  expiryDate?: string;
  premiumAmount?: number;
  coverageAmount?: number;
  notes?: string;
}

const updateInsurance = async (
  id: string,
  data: InsuranceInput | null,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  asset.insurance = data
    ? {
        policyNo: data.policyNo || null,
        provider: data.provider || null,
        startDate: data.startDate ? toDateOnly(data.startDate) : null,
        expiryDate: data.expiryDate ? toDateOnly(data.expiryDate) : null,
        premiumAmount: data.premiumAmount || 0,
        coverageAmount: data.coverageAmount || 0,
        notes: data.notes || null,
      }
    : null;
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface TransferLocationInput {
  location: string;
  date?: string;
  notes?: string;
}

const transferLocation = async (
  id: string,
  data: TransferLocationInput,
  filter: Record<string, unknown>,
  actingUserId: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  asset.locationHistory.unshift({
    location: data.location,
    date: data.date ? toDateOnly(data.date) : new Date(),
    notes: data.notes || null,
    movedBy: actingUserId as any,
  });
  asset.location = data.location;
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface DocumentInput {
  name: string;
  docType?: string;
  url?: string;
}

const addDocument = async (
  id: string,
  data: DocumentInput,
  filter: Record<string, unknown>,
  actingUserId: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  asset.documents.unshift({
    name: data.name,
    docType: data.docType || null,
    uploadedAt: new Date(),
    uploadedBy: actingUserId as any,
    url: data.url || null,
  });
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

const removeDocument = async (
  id: string,
  docId: string,
  filter: Record<string, unknown>
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  asset.documents = asset.documents.filter((d: any) => String(d._id) !== docId) as any;
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

interface DisposeAssetInput {
  date?: string;
  method?: string;
  salePrice?: number;
  reason?: string;
  // Where the sale proceeds land: a Bank & Cash record, or "Cash" / "Bank"
  // for the default Cash on Hand / Bank - Main. Cash on Hand when omitted.
  bankAccountId?: string;
  receiptMethod?: string;
}

/**
 * Depreciation the asset has earned since its last post, up to and
 * including the disposal day (the month-end job only runs after a month
 * closes). Posted before the disposal so its gain/loss is on the real
 * carrying amount.
 */
const catchUpDepreciation = async (asset: any, disposalDate: Date, scope: TenantScope, actor: string): Promise<void> => {
  const day = toUtcDateOnly(disposalDate);
  const ym = yearMonthKey(day);
  const snap = { ...(typeof asset.toObject === "function" ? asset.toObject() : asset) };
  if (snap.lastDepreciationMonth === ym) snap.lastDepreciationMonth = null;
  const full = computeMonthDepreciation(snap, ym);
  if (full.skip || !full.amount || !full.periodStart || !full.periodEnd || !full.days) return;
  if (day < full.periodStart) return;
  const through = day < full.periodEnd ? day : full.periodEnd;
  const days = inclusiveDays(full.periodStart, through);
  const bookBefore = round2(asset.currentValue || 0);
  const salvage = round2(asset.salvageValue || 0);
  const amount = round2(Math.min(full.amount * (days / full.days), bookBefore - salvage));
  if (!(amount >= 0.01)) return;

  const depExpense = await ensureDepreciationExpense(scope, actor);
  const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: through,
    memo: `Depreciation to disposal ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: String(depExpense._id), debit: amount, credit: 0 },
      { accountId: String(accumulatedDep._id), debit: 0, credit: amount },
    ],
  });
  const bookAfter = round2(bookBefore - amount);
  asset.postedDepreciationAmount = round2((asset.postedDepreciationAmount || 0) + amount);
  asset.currentValue = bookAfter;
  asset.lastDepreciationThrough = through as any;
  asset.valuationHistory.unshift({
    type: "depreciation",
    amount,
    date: through,
    bookValueBefore: bookBefore,
    bookValueAfter: bookAfter,
    notes: "Depreciation up to the disposal date.",
    journalEntryId: journal._id as any,
    createdBy: actor as any,
  });
};

const dispose = async (
  id: string,
  data: DisposeAssetInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  if (data.date) notInFuture(data.date, "Disposal date");
  const disposalDate = data.date ? toDateOnly(data.date) : new Date();
  if (asset.purchaseDate && toUtcDateOnly(disposalDate) < toUtcDateOnly(asset.purchaseDate)) {
    invalid("Disposal date can't be before the purchase date.");
  }
  if (asset.lastDepreciationThrough && toUtcDateOnly(disposalDate) < toUtcDateOnly(asset.lastDepreciationThrough)) {
    invalid("Disposal date can't be before the last depreciation already posted for this asset.");
  }
  await catchUpDepreciation(asset, disposalDate, scope, actor);
  const grossFa = round2(asset.capitalizedAmount || asset.purchaseCost || asset.currentValue || 0);
  const salePrice = round2(data.salePrice || 0);
  const bookValue = round2(asset.currentValue || 0);
  const accDep = round2(Math.max(0, grossFa - bookValue));
  const gain = round2(salePrice - bookValue);

  let journalEntryId: string | null = null;
  if (grossFa > 0) {
    const lines: { accountId: string; debit: number; credit: number }[] = [];
    const fixedAssets = await ensureFixedAssetsAccount(scope, actor);
    if (accDep > 0) {
      const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);
      lines.push({ accountId: String(accumulatedDep._id), debit: accDep, credit: 0 });
    }
    if (salePrice > 0) {
      let proceedsAccountId: string;
      if (data.bankAccountId) {
        const bankAccount = await BankAccountModel.findOne({ _id: data.bankAccountId, ...inTenant(scope), status: "Active" }).lean();
        if (!bankAccount?.chartAccountId) invalid("Choose an active bank or cash account for the sale proceeds.");
        proceedsAccountId = String(bankAccount!.chartAccountId);
      } else if (data.receiptMethod === "Bank") {
        const bank = await ChartOfAccountModel.findOne({ ...inTenant(scope), code: "1010" }).lean();
        if (!bank) throw new Error("Chart of Accounts is missing code 1010 for this tenant.");
        proceedsAccountId = String(bank._id);
      } else {
        const cash = await ensureCashOnHand(scope, actor);
        proceedsAccountId = String(cash._id);
      }
      lines.push({ accountId: proceedsAccountId, debit: salePrice, credit: 0 });
    }
    if (gain < 0) {
      const lossAccount = await ensureLossOnDisposal(scope, actor);
      lines.push({ accountId: String(lossAccount._id), debit: round2(-gain), credit: 0 });
    } else if (gain > 0) {
      const gainAccount = await ensureGainOnDisposal(scope, actor);
      lines.push({ accountId: String(gainAccount._id), debit: 0, credit: gain });
    }
    lines.push({ accountId: String(fixedAssets._id), debit: 0, credit: grossFa });

    // The revaluation surplus this asset built up is realised on disposal:
    // it moves from the Revaluation Reserve to Retained Earnings (IAS 16.41)
    // instead of sitting in equity for an asset that no longer exists.
    const surplus = round2(
      (asset.valuationHistory || []).filter((v: any) => v.type === "appreciation").reduce((sum: number, v: any) => sum + (v.amount || 0), 0)
    );
    if (surplus > 0) {
      const retained = await getRetainedEarnings(scope);
      if (!retained) throw new Error("Chart of Accounts is missing code 3000 (Retained Earnings) for this tenant.");
      const revaluation = await ensureRevaluationReserve(scope, actor);
      lines.push(
        { accountId: String(revaluation._id), debit: surplus, credit: 0 },
        { accountId: String(retained._id), debit: 0, credit: surplus }
      );
    }

    const journal = await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      date: disposalDate,
      memo: `Asset Disposal ${asset.assetTag} — ${asset.name}`,
      lines,
    });
    journalEntryId = String(journal._id);
  }

  asset.status = "Disposed";
  asset.disposal = {
    date: disposalDate,
    method: data.method || null,
    salePrice,
    reason: data.reason || null,
    approvedBy: actor as any,
    journalEntryId: journalEntryId as any,
  };
  asset.assignedToId = null;
  asset.assignedDate = null;
  for (const entry of asset.assignmentHistory || []) {
    if (!entry.returnDate) entry.returnDate = disposalDate;
  }
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

export interface AssetSummary {
  total: number;
  totalPurchaseCost: number;
  totalBookValue: number;
  byStatus: Record<string, number>;
}

// Stat cards above the (now server-paginated) list — reflects the tenant's
// whole asset register regardless of the list's own search/status/category
// filters, same convention Stock's summary cards already follow.
const getSummary = async (filter: Record<string, unknown>): Promise<AssetSummary> => {
  const assets = await AssetModel.find(filter, {
    purchaseCost: 1,
    currentValue: 1,
    salvageValue: 1,
    usefulLifeYears: 1,
    depreciationMethod: 1,
    purchaseDate: 1,
    status: 1,
  }).lean();

  const byStatus: Record<string, number> = {};
  let totalPurchaseCost = 0;
  let totalBookValue = 0;

  for (const asset of assets) {
    const cost = asset.purchaseCost || asset.currentValue || 0;
    totalPurchaseCost += cost;
    totalBookValue += asset.currentValue || 0;
    const status = asset.status || "In storage";
    byStatus[status] = (byStatus[status] || 0) + 1;
  }

  return {
    total: assets.length,
    totalPurchaseCost: round2(totalPurchaseCost),
    totalBookValue: round2(totalBookValue),
    byStatus,
  };
};

// Distinct, non-empty location strings this tenant's assets actually use —
// backs the location filter dropdown now that the main list is
// server-paginated (the frontend no longer has "every asset" in memory to
// derive this from client-side).
const getDistinctLocations = async (filter: Record<string, unknown>): Promise<string[]> => {
  const locations = await AssetModel.distinct("location", { ...filter, location: { $ne: null } });
  return (locations as string[]).filter(Boolean).sort();
};

// Paginated + searchable variant for the location filter dropdown: one page
// of distinct locations (alphabetical), plus how many distinct ones exist.
const getDistinctLocationsPaged = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  search?: string
): Promise<{ totalCount: number; result: string[] }> => {
  const match: Record<string, unknown> = {
    ...toAggregateFilter(filter),
    location: { $nin: [null, ""] },
    ...buildSearchCondition(search, ["location"]),
  };
  const [out] = await AssetModel.aggregate([
    { $match: match },
    { $group: { _id: "$location" } },
    { $sort: { _id: 1 } },
    { $facet: { rows: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: "n" }] } },
  ]);
  return {
    totalCount: out?.total?.[0]?.n || 0,
    result: (out?.rows || []).map((r: { _id: string }) => r._id),
  };
};

export const createFromAssetPurchase = async (
  invoice: { id: string; purchaseNumber?: string | null; date?: Date | string | null },
  lines: {
    name: string;
    categoryId: string;
    qty: number;
    unitCost: number;
    serialNumber?: string;
    location?: string;
    usefulLifeYears?: number;
  }[],
  scope: TenantScope,
  createdBy: string,
  journalEntryId?: string
): Promise<void> => {
  const purchaseDate = invoice.date ? String(invoice.date).slice(0, 10) : undefined;
  // All-or-nothing: if any unit fails, remove the units this call already
  // created so a failed post leaves no half-made assets behind.
  try {
  for (const line of lines) {
    const units = Math.max(1, Math.round(Number(line.qty) || 1));
    const unitCost = round2(line.unitCost || 0);
    for (let i = 0; i < units; i++) {
      const suffix = units > 1 ? ` (${i + 1}/${units})` : "";
      const res = await create(
        {
          name: `${line.name || "Asset"}${suffix}`,
          categoryId: line.categoryId,
          serialNumber: units === 1 ? line.serialNumber : undefined,
          location: line.location,
          purchaseDate,
          purchaseCost: unitCost,
          usefulLifeYears: line.usefulLifeYears,
          notes: `Capitalized from ${invoice.purchaseNumber || "asset purchase"}`,
          skipAcquisitionJournal: true,
          acquisitionType: "from_purchase",
          assetPurchaseId: invoice.id,
          acquisitionJournalEntryId: journalEntryId,
        },
        scope,
        createdBy
      );
      if (res.errorCode !== "success") {
        invalid(`Asset "${line.name || "Asset"}" could not be created (${res.errorCode}).`);
      }
    }
  }
  } catch (err) {
    // Inside a transaction the rollback removes them (and a write after a
    // failed one would itself fail and hide the real error).
    if (!inTransaction()) await removeAssetsOfPurchase(invoice.id, scope);
    throw err;
  }
};

const purchaseAssetsFilter = (assetPurchaseId: string, scope: TenantScope) => ({
  assetPurchaseId,
  adminId: scope.adminId,
  merchantId: scope.merchantId,
});

/** Undo assets created by a purchase post that did not complete. */
export const removeAssetsOfPurchase = async (assetPurchaseId: string, scope: TenantScope): Promise<void> => {
  await AssetModel.deleteMany(purchaseAssetsFilter(assetPurchaseId, scope));
};

/** Link assets created by a purchase post to the acquisition journal posted after them. */
export const linkPurchaseAssetsToJournal = async (
  assetPurchaseId: string,
  scope: TenantScope,
  journalEntryId: string
): Promise<void> => {
  await AssetModel.updateMany(purchaseAssetsFilter(assetPurchaseId, scope), {
    $set: { acquisitionJournalEntryId: journalEntryId },
  });
};

interface ValuationInput {
  amount: number;
  date?: string;
  notes?: string;
}

const postDepreciation = async (
  id: string,
  data: ValuationInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  const amount = round2(data.amount);
  if (amount <= 0) {
    return { errorCode: "invalid_amount", result: null };
  }
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  const bookBefore = round2(asset.currentValue || 0);
  const salvage = round2(asset.salvageValue || 0);
  const bookAfter = round2(bookBefore - amount);
  if (bookAfter < salvage) {
    return { errorCode: "below_salvage", result: null };
  }

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  if (data.date) notInFuture(data.date, "Depreciation date");
  const depExpense = await ensureDepreciationExpense(scope, actor);
  const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);
  const entryDate = data.date ? toDateOnly(data.date) : toDateOnly(new Date());
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: entryDate,
    memo: `Depreciation ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: String(depExpense._id), debit: amount, credit: 0 },
      { accountId: String(accumulatedDep._id), debit: 0, credit: amount },
    ],
  });

  asset.postedDepreciationAmount = round2((asset.postedDepreciationAmount || 0) + amount);
  asset.currentValue = bookAfter;
  // lastDepreciationMonth is deliberately NOT set here: it is the auto job's
  // "month done" marker, and setting it made the month-end run skip the
  // whole month — the days after a mid-month manual post were never
  // depreciated. lastDepreciationThrough (below) already stops the job from
  // counting the days this post covered.
  // Manual post covers through the entry date so auto job does not double-count those days.
  const through = toUtcDateOnly(entryDate);
  if (
    !asset.lastDepreciationThrough ||
    toUtcDateOnly(asset.lastDepreciationThrough).getTime() < through.getTime()
  ) {
    asset.lastDepreciationThrough = through as any;
  }
  asset.valuationHistory.unshift({
    type: "depreciation",
    amount,
    date: entryDate,
    bookValueBefore: bookBefore,
    bookValueAfter: bookAfter,
    notes: data.notes || null,
    journalEntryId: journal._id as any,
    createdBy: actor as any,
  });
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

const postAppreciation = async (
  id: string,
  data: ValuationInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  const amount = round2(data.amount);
  if (amount <= 0) {
    return { errorCode: "invalid_amount", result: null };
  }
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  const bookBefore = round2(asset.currentValue || 0);
  const bookAfter = round2(bookBefore + amount);

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  const fixedAssets = await ensureFixedAssetsAccount(scope, actor);
  const revaluation = await ensureRevaluationReserve(scope, actor);
  if (data.date) notInFuture(data.date, "Appreciation date");
  const entryDate = data.date ? toDateOnly(data.date) : toDateOnly(new Date());
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date: entryDate,
    memo: `Appreciation ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: String(fixedAssets._id), debit: amount, credit: 0 },
      { accountId: String(revaluation._id), debit: 0, credit: amount },
    ],
  });

  asset.currentValue = bookAfter;
  asset.capitalizedAmount = round2((asset.capitalizedAmount || asset.purchaseCost || 0) + amount);
  asset.valuationHistory.unshift({
    type: "appreciation",
    amount,
    date: entryDate,
    bookValueBefore: bookBefore,
    bookValueAfter: bookAfter,
    notes: data.notes || null,
    journalEntryId: journal._id as any,
    createdBy: actor as any,
  });
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

/**
 * UI helper: IAS 16 daily pro-rata suggestion for the current month to date.
 * Auto posting still runs at month-end via agenda (asset-depreciation-job).
 */
const suggestMonthlyDepreciation = (asset: {
  purchaseDate?: Date | string | null;
  createdAt?: Date | string | null;
  purchaseCost?: number | null;
  salvageValue?: number | null;
  usefulLifeYears?: number | null;
  depreciationMethod?: string | null;
  currentValue?: number | null;
  capitalizedAmount?: number | null;
  lastDepreciationThrough?: Date | string | null;
  lastDepreciationMonth?: string | null;
  status?: string | null;
}): number => suggestPeriodDepreciation(asset, new Date());

const addPayment = async (
  id: string,
  data: {
    date: string;
    amount: number;
    method?: string;
    reference?: string;
    bankAccountId?: string;
  },
  filter: Record<string, unknown>,
  createdBy: string
): Promise<AssetResult> => {
  positive((data as { amount?: unknown }).amount, "Amount");
  const amount = round2(data.amount);
  if (amount <= 0) {
    return { errorCode: "invalid_amount", result: null };
  }
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (asset.status === "Disposed") {
    return { errorCode: "already_disposed", result: null };
  }
  const tracksPayment =
    asset.acquisitionType === "purchased" ||
    asset.acquisitionType === "opening" ||
    Boolean(asset.paymentStatus) ||
    (asset.paymentHistory || []).length > 0;
  if (!tracksPayment) {
    return { errorCode: "payment_not_applicable", result: null };
  }

  const payable = round2(asset.purchaseCost || asset.capitalizedAmount || asset.currentValue || 0);
  const paidToDate = (asset.paymentHistory || []).reduce((sum, p) => sum + (p.amount || 0), 0);
  const balanceDue = round2(payable - paidToDate);
  if (amount > balanceDue) {
    return { errorCode: "exceeds_balance", result: null };
  }

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };

  let creditAccountId: string;
  let bankAccountId: unknown = null;
  if (data.bankAccountId) {
    const bankAccount = await BankAccountModel.findOne({
      _id: data.bankAccountId,
      ...inTenant(scope),
      status: "Active",
    }).lean();
    if (!bankAccount?.chartAccountId) {
      return { errorCode: "bank_account_required", result: null };
    }
    creditAccountId = String(bankAccount.chartAccountId);
    bankAccountId = bankAccount._id;
  } else {
    const code = data.method === "Cash" ? "1000" : "1010";
    const cashOrBank = await ChartOfAccountModel.findOne({ ...inTenant(scope), code }).lean();
    if (!cashOrBank) {
      throw new Error(`Chart of Accounts is missing code ${code} for this tenant.`);
    }
    creditAccountId = String(cashOrBank._id);
  }

  const accountsPayable = await ensureAccountsPayable(scope, createdBy);
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy,
    date: new Date(data.date),
    memo: `Payment sent — Asset ${asset.assetTag}`,
    lines: [
      { accountId: String(accountsPayable._id), debit: amount, credit: 0 },
      { accountId: creditAccountId, debit: 0, credit: amount },
    ],
  });

  asset.paymentHistory = [
    ...(asset.paymentHistory || []),
    {
      date: toDateOnly(data.date),
      amount,
      method: data.method || null,
      reference: data.reference || null,
      bankAccountId: bankAccountId as any,
      journalEntryId: journal._id as any,
    },
  ] as any;
  const newPaid = round2(paidToDate + amount);
  asset.paymentStatus = newPaid >= payable ? "Cleared" : "Partial";
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const assignTx = transactional(assign);
const returnAssetTx = transactional(returnAsset);
const addMaintenanceTx = transactional(addMaintenance);
const updateMaintenanceTx = transactional(updateMaintenance);
const updateInsuranceTx = transactional(updateInsurance);
const transferLocationTx = transactional(transferLocation);
const addDocumentTx = transactional(addDocument);
const removeDocumentTx = transactional(removeDocument);
const disposeTx = transactional(dispose);
const postDepreciationTx = transactional(postDepreciation);
const postAppreciationTx = transactional(postAppreciation);
const addPaymentTx = transactional(addPayment);

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  assignTx as assign,
  returnAssetTx as returnAsset,
  addMaintenanceTx as addMaintenance,
  updateMaintenanceTx as updateMaintenance,
  updateInsuranceTx as updateInsurance,
  transferLocationTx as transferLocation,
  addDocumentTx as addDocument,
  removeDocumentTx as removeDocument,
  disposeTx as dispose,
  getDistinctLocations,
  getDistinctLocationsPaged,
  getSummary,
  postDepreciationTx as postDepreciation,
  postAppreciationTx as postAppreciation,
  addPaymentTx as addPayment,
  suggestMonthlyDepreciation,
};
