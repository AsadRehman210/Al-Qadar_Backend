import { getTenantCurrency } from "../account/account-service";
import { assertBankFunds, assertFundsForChartAccount } from "../finance/bank-funds";
import { inTransaction, transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { tenantToday } from "../../utility/helper/tenant-books";
import { positiveMoney, nonNegativeMoney, nonNegative, invalid, notInFuture, assertInTenant } from "../../utility/helper/input-guard";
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
import { createJournalEntry, postReversal } from "../finance/journal-service";
import {
  ensureFixedAssetsAccount,
  ensureAccumulatedDepreciation,
  ensureAccountsPayable,
  ensureLossOnDisposal,
  ensureGainOnDisposal,
  ensureCashOnHand,
  ensureDepreciationExpense,
  ensureRevaluationReserve,
  ensureRepairsMaintenance,
  ensureVatPayable,
  ensureAccountsReceivable,
} from "../../utility/helper/finance-accounts";
import { CustomerModel } from "../../model/sales/customer-model";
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

// Disposed and voided assets are both closed: nothing may change on them.
const isClosed = (asset: { status?: string | null }) => asset.status === "Disposed" || asset.status === "Voided";

// Nothing can happen to an asset before it was bought.
const notBeforePurchase = (asset: { purchaseDate?: Date | string | null }, value: string | Date | undefined, label: string): void => {
  if (value && asset.purchaseDate && toUtcDateOnly(toDateOnly(value as string)) < toUtcDateOnly(asset.purchaseDate)) {
    invalid(`${label} can't be before the purchase date.`);
  }
};

// Payments that still count (a reversed payment stays on record but no
// longer counts as paid).
const livePayments = (history: { amount?: number | null; reversedAt?: Date | null }[] | undefined) =>
  (history || []).filter((p) => !p.reversedAt);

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
  // The company's own year — not the server's — so a tag made just after
  // midnight on 1 January carries the right year.
  const year = (await tenantToday(scope)).slice(0, 4);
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
  nonNegativeMoney(data.purchaseCost, "Purchase cost");
  nonNegativeMoney(data.salvageValue, "Salvage value");
  nonNegativeMoney(data.currentValue, "Current value");
  nonNegativeMoney(data.paidAmount, "Paid amount");
  if (data.acquisitionType === "opening" && Number(data.currentValue) > 0 && Number(data.salvageValue) > Number(data.currentValue)) {
    invalid("Salvage value cannot be more than the current value.");
  }
  if (data.usefulLifeYears !== undefined && data.usefulLifeYears !== null && !(Number(data.usefulLifeYears) > 0)) {
    invalid("Useful life must be greater than zero.");
  }
  // An opening asset may be worth more today than it cost (land, for one), so its
  // residual value is limited by the current value above, not by the old cost.
  if (data.acquisitionType !== "opening" && data.salvageValue && data.purchaseCost !== undefined && Number(data.salvageValue) > Number(data.purchaseCost)) {
    invalid("Salvage value cannot be more than the purchase cost.");
  }
  if (data.purchaseDate) notInFuture(data.purchaseDate, "Purchase date");
  const category = await AssetCategoryModel.findOne({ _id: data.categoryId, ...inTenant(scope) }).lean();
  if (!category) {
    return { errorCode: "category_not_found", result: null };
  }
  // A newly bought asset goes through Asset Purchases, which records the
  // supplier and the VAT. Booking it here put a payable with no supplier on
  // the books and left its VAT out. (Assets already recorded this way keep
  // working.)
  if (!data.assetPurchaseId && !data.skipAcquisitionJournal && data.acquisitionType !== "opening") {
    invalid("Record a newly purchased asset under Assets → Purchases (it records the supplier and the VAT). Use \"Opening\" here only for assets the company already owned.");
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

  // A serial number identifies one physical item: importing the same sheet
  // twice must not make a second copy of it.
  if (data.serialNumber) {
    const twin = await AssetModel.exists({ ...inTenant(scope), serialNumber: data.serialNumber, status: { $ne: "Voided" } });
    if (twin) invalid(`An asset with serial number ${data.serialNumber} already exists.`);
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
    // Always the company currency.
    currency: await getTenantCurrency(scope),
    status: data.status === "In use" || data.status === "Maintenance" ? data.status : "In storage",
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
    ...(options.unassignedOnly ? { assignedToId: null, status: { $nin: ["Disposed", "Voided"] } } : {}),
  };
  // Voided (recorded-by-mistake) assets only show when asked for.
  if (!options.status && !options.unassignedOnly) (query as any).status = { $ne: "Voided" };

  let cursor = AssetModel.find(query as any).skip(startIndex).limit(limit).sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select) as any;
  const data = await cursor.lean();
  const count = await AssetModel.countDocuments(query as any);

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
  if (isClosed(asset)) {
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
  // The purchase date drives the depreciation timeline and dates the
  // acquisition journal — once either exists it can't move.
  if (
    data.purchaseDate !== undefined &&
    String(data.purchaseDate || "").slice(0, 10) !== (asset.purchaseDate ? new Date(asset.purchaseDate).toISOString().slice(0, 10) : "") &&
    (asset.acquisitionJournalEntryId || asset.lastDepreciationThrough || (asset.valuationHistory || []).length)
  ) {
    invalid("The purchase date can't be changed after the asset is booked or depreciated.");
  }
  if (data.purchaseDate) notInFuture(data.purchaseDate, "Purchase date");
  nonNegativeMoney(data.purchaseCost, "Purchase cost");
  if (data.salvageValue !== undefined) {
    nonNegativeMoney(data.salvageValue, "Salvage value");
    const cost = Number(data.purchaseCost ?? asset.purchaseCost ?? 0);
    const limit = asset.acquisitionType === "opening" ? Math.max(cost, Number(asset.currentValue) || 0) : cost;
    if (limit > 0 && Number(data.salvageValue) > limit) invalid("Salvage value cannot be more than the purchase cost.");
  }
  if (data.usefulLifeYears !== undefined && data.usefulLifeYears !== null && !(Number(data.usefulLifeYears) > 0)) {
    invalid("Useful life must be greater than zero.");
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
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (asset.assignedToId) {
    return { errorCode: "already_assigned", result: null };
  }
  const employee = await EmployeeModel.findOne({ _id: data.employeeId, adminId: asset.adminId, merchantId: asset.merchantId });
  if (!employee) {
    return { errorCode: "employee_not_found", result: null };
  }
  if (employee.status && !["active", "probation"].includes(String(employee.status))) {
    invalid("Assets can only be assigned to an active employee.");
  }
  if (data.assignedDate) notInFuture(data.assignedDate, "Assigned date");
  notBeforePurchase(asset, data.assignedDate, "Assigned date");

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
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (!asset.assignedToId) {
    return { errorCode: "not_assigned", result: null };
  }

  if (data.returnDate) notInFuture(data.returnDate, "Return date");
  const returnDate = data.returnDate ? toDateOnly(data.returnDate) : new Date();
  const openEntry = asset.assignmentHistory.find((h) => !h.returnDate);
  if (openEntry?.assignedDate && toUtcDateOnly(returnDate) < toUtcDateOnly(openEntry.assignedDate)) {
    invalid("Return date can't be before the assigned date.");
  }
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
  bankAccountId?: string;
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
  filter: Record<string, unknown>,
  actor?: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }

  nonNegativeMoney(data.cost, "Maintenance cost");
  notBeforePurchase(asset, data.date, "Maintenance date");
  if (data.nextMaintenanceDate && toDateOnly(data.nextMaintenanceDate) < toDateOnly(data.date || (await tenantToday({ adminId: asset.adminId ? String(asset.adminId) : null, merchantId: asset.merchantId ? String(asset.merchantId) : null })))) {
    invalid("Next maintenance date can't be before the maintenance date.");
  }
  const cost = round2(Number(data.cost) || 0);
  const maintDate = data.date ? toDateOnly(data.date) : toDateOnly(new Date());
  // A maintenance cost is a real expense: it is booked as Repairs &
  // Maintenance and paid from the chosen bank/cash account (it used to be
  // written on the record only, never reaching the P&L or the bank).
  let maintJournalId: unknown = null;
  let maintBankId: unknown = null;
  if (cost > 0) {
    if (data.date) notInFuture(data.date, "Maintenance date");
    if (!data.bankAccountId) invalid("Choose the bank/cash account the maintenance cost was paid from.");
    const scope: TenantScope = {
      adminId: asset.adminId ? String(asset.adminId) : null,
      merchantId: asset.merchantId ? String(asset.merchantId) : null,
    };
    const bank = await BankAccountModel.findOne({ _id: data.bankAccountId, ...inTenant(scope), status: "Active" }).lean();
    if (!bank?.chartAccountId) return { errorCode: "bank_account_required", result: null };
    const actorId = actor || String(asset.createdBy || scope.merchantId || scope.adminId);
    const expense = await ensureRepairsMaintenance(scope, actorId);
    const journal = await createJournalEntry({
      tenant: scope,
      createdBy: actorId,
      date: maintDate,
      memo: `Asset maintenance ${asset.assetTag} — ${data.type || data.description || "maintenance"}${data.vendor ? ` (${data.vendor})` : ""}`,
      lines: [
        { accountId: String(expense._id), debit: cost, credit: 0 },
        { accountId: String(bank.chartAccountId), debit: 0, credit: cost },
      ],
    });
    maintJournalId = journal._id;
    maintBankId = bank._id;
  }
  asset.maintenanceHistory.unshift({
    date: maintDate,
    type: data.type || null,
    description: data.description || null,
    cost,
    bankAccountId: maintBankId as any,
    journalEntryId: maintJournalId as any,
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
  if (isClosed(asset)) return;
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
  notBeforePurchase(asset, data.date, "Maintenance date");
  const newDate = data.date ? toDateOnly(data.date) : record.date;
  if (data.nextMaintenanceDate && newDate && toDateOnly(data.nextMaintenanceDate) < newDate) {
    invalid("Next maintenance date can't be before the maintenance date.");
  }
  if (data.date !== undefined) record.date = data.date ? toDateOnly(data.date) : null;
  if (data.type !== undefined) record.type = data.type;
  if (data.description !== undefined) record.description = data.description;
  if (data.cost !== undefined && round2(Number(data.cost) || 0) !== round2(record.cost || 0)) {
    // A booked cost is final; a record with no cost yet can't get one here
    // either (it would never reach the books) — add a new record instead.
    invalid("The cost of a maintenance record can't be changed. Add a new maintenance record for an extra cost.");
  }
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
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (data) {
    nonNegativeMoney(data.premiumAmount, "Premium amount");
    nonNegativeMoney(data.coverageAmount, "Coverage amount");
    if (data.startDate && data.expiryDate && toDateOnly(data.expiryDate) < toDateOnly(data.startDate)) {
      invalid("Insurance expiry date can't be before the start date.");
    }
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
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  if (data.date) notInFuture(data.date, "Transfer date");
  notBeforePurchase(asset, data.date, "Transfer date");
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
  // The link is opened from the asset page, so only a web address is allowed.
  if (data.url && !/^https?:\/\//i.test(String(data.url).trim())) invalid("Document link must start with http:// or https://.");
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
  // Output VAT on the sale price (selling a used asset is a taxable supply).
  taxPercent?: number;
  // Sold on credit: the buyer owes the price (+ VAT) and pays later through
  // addDisposalReceipt. Needs a customer; no bank account is used now.
  onCredit?: boolean;
  customerId?: string;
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
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  if (data.date) notInFuture(data.date, "Disposal date");
  nonNegativeMoney(data.salePrice, "Sale price");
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
  nonNegative(data.taxPercent, "VAT %");
  const taxPercent = Number(data.taxPercent) || 0;
  if (taxPercent > 100) invalid("VAT % can't be more than 100.");
  const saleVat = salePrice > 0 ? round2(salePrice * (taxPercent / 100)) : 0;
  const bookValue = round2(asset.currentValue || 0);
  const accDep = round2(Math.max(0, grossFa - bookValue));
  const gain = round2(salePrice - bookValue);
  const onCredit = Boolean(data.onCredit);
  if (onCredit) {
    if (salePrice <= 0) invalid("A sale on credit needs a sale price.");
    if (!data.customerId) invalid("Choose the customer who bought the asset on credit.");
    await assertInTenant(CustomerModel, data.customerId, scope, "Customer");
  }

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
      if (onCredit) {
        // Owed by the customer: lands on Accounts Receivable, cleared by receipts later.
        proceedsAccountId = String((await ensureAccountsReceivable(scope, actor))._id);
      } else if (data.bankAccountId) {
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
      lines.push({ accountId: proceedsAccountId, debit: round2(salePrice + saleVat), credit: 0 });
      if (saleVat > 0) {
        const vatPayable = await ensureVatPayable(scope, actor);
        lines.push({ accountId: String(vatPayable._id), debit: 0, credit: saleVat });
      }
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
    taxPercent,
    taxAmount: saleVat,
    reason: data.reason || null,
    approvedBy: actor as any,
    journalEntryId: journalEntryId as any,
    customerId: onCredit ? (data.customerId as any) : null,
    receivable: onCredit ? round2(salePrice + saleVat) : 0,
    receipts: [],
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

interface DisposalReceiptInput {
  date: string;
  amount: number;
  method?: string;
  bankAccountId?: string;
  reference?: string;
}

/**
 * Money received from the customer an asset was sold to on credit:
 * Dr bank / cash, Cr Accounts Receivable. Cannot exceed what is still owed.
 */
const addDisposalReceipt = async (
  id: string,
  data: DisposalReceiptInput,
  filter: Record<string, unknown>,
  actor: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) return { errorCode: "not_found", result: null };
  const disposal: any = asset.disposal;
  const receivable = round2(Number(disposal?.receivable) || 0);
  if (asset.status !== "Disposed" || receivable <= 0) invalid("This asset was not sold on credit.");
  positiveMoney(data.amount, "Amount");
  const amount = round2(Number(data.amount));
  const received = round2((disposal.receipts || []).reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0));
  if (amount > round2(receivable - received) + 0.004) {
    return { errorCode: "exceeds_balance", result: null };
  }
  if (!data.date) invalid("Enter the date the money was received.");
  notInFuture(data.date, "Receipt date");
  const date = toDateOnly(data.date);
  if (toUtcDateOnly(date) < toUtcDateOnly(disposal.date)) invalid("Receipt date can't be before the sale date.");

  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  let bankChartId: string;
  if (data.bankAccountId) {
    const bank = await BankAccountModel.findOne({ _id: data.bankAccountId, ...inTenant(scope), status: "Active" }).lean();
    if (!bank?.chartAccountId) return { errorCode: "bank_account_required", result: null };
    bankChartId = String(bank.chartAccountId);
  } else if (data.method === "Cash") {
    bankChartId = String((await ensureCashOnHand(scope, actor))._id);
  } else {
    const main = await ChartOfAccountModel.findOne({ ...inTenant(scope), code: "1010" }).lean();
    if (!main) throw new Error("Chart of Accounts is missing code 1010 for this tenant.");
    bankChartId = String(main._id);
  }
  const receivableAccount = await ensureAccountsReceivable(scope, actor);
  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date,
    memo: `Receipt for asset sale ${asset.assetTag} — ${asset.name}`,
    lines: [
      { accountId: bankChartId, debit: amount, credit: 0 },
      { accountId: String(receivableAccount._id), debit: 0, credit: amount },
    ],
  });
  disposal.receipts = [
    ...(disposal.receipts || []),
    {
      date,
      amount,
      method: data.method || null,
      reference: data.reference || null,
      bankAccountId: data.bankAccountId || null,
      journalEntryId: journal._id,
      createdBy: actor,
    },
  ];
  asset.markModified("disposal");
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
  // Grouped in the database — the register is never loaded into memory.
  const groups = await AssetModel.aggregate([
    { $match: { ...toAggregateFilter(filter), status: { $ne: "Voided" } } },
    {
      $group: {
        _id: { $ifNull: ["$status", "In storage"] },
        count: { $sum: 1 },
        cost: {
          $sum: {
            $cond: [{ $gt: [{ $ifNull: ["$purchaseCost", 0] }, 0] }, "$purchaseCost", { $ifNull: ["$currentValue", 0] }],
          },
        },
        book: { $sum: { $ifNull: ["$currentValue", 0] } },
      },
    },
  ]);

  const byStatus: Record<string, number> = {};
  let total = 0;
  let totalPurchaseCost = 0;
  let totalBookValue = 0;
  for (const g of groups) {
    byStatus[String(g._id)] = g.count;
    total += g.count;
    totalPurchaseCost += g.cost || 0;
    totalBookValue += g.book || 0;
  }

  return {
    total,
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
  // A Date must go through toISOString (String(date) gives "Tue Dec 15").
  const purchaseDate = invoice.date
    ? invoice.date instanceof Date
      ? invoice.date.toISOString().slice(0, 10)
      : String(invoice.date).slice(0, 10)
    : undefined;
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
  positiveMoney(data.amount, "Amount");
  const amount = round2(data.amount);
  if (amount <= 0) {
    return { errorCode: "invalid_amount", result: null };
  }
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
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
  const entryDate = data.date ? toDateOnly(data.date) : toDateOnly(new Date());
  // Never on or before a day already depreciated (those days would be
  // counted twice) or before the asset was bought.
  if (asset.lastDepreciationThrough && toUtcDateOnly(entryDate) <= toUtcDateOnly(asset.lastDepreciationThrough)) {
    invalid(`Depreciation is already posted up to ${toUtcDateOnly(asset.lastDepreciationThrough).toISOString().slice(0, 10)}. Use a later date.`);
  }
  if (asset.purchaseDate && toUtcDateOnly(entryDate) < toUtcDateOnly(asset.purchaseDate)) {
    invalid("The depreciation date can't be before the purchase date.");
  }
  const depExpense = await ensureDepreciationExpense(scope, actor);
  const accumulatedDep = await ensureAccumulatedDepreciation(scope, actor);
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
  positiveMoney(data.amount, "Amount");
  const amount = round2(data.amount);
  if (amount <= 0) {
    return { errorCode: "invalid_amount", result: null };
  }
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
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
  notBeforePurchase(asset, data.date, "Appreciation date");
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
  positiveMoney((data as { amount?: unknown }).amount, "Amount");
  const amount = round2(data.amount);
  if (amount <= 0) {
    return { errorCode: "invalid_amount", result: null };
  }
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) {
    return { errorCode: "not_found", result: null };
  }
  if (isClosed(asset)) {
    return { errorCode: "already_disposed", result: null };
  }
  // Only an asset that put an amount in Accounts Payable can be paid: a
  // purchased asset, or an opening asset recorded as Pending/Partial. An
  // opening asset with no payment status was booked fully to equity — paying
  // it took AP below zero.
  const tracksPayment =
    asset.acquisitionType === "purchased" ||
    (asset.acquisitionType === "opening" && (asset.paymentStatus === "Pending" || asset.paymentStatus === "Partial"));
  if (!tracksPayment) {
    return { errorCode: "payment_not_applicable", result: null };
  }
  notInFuture(data.date, "Payment date");

  const payable = round2(asset.purchaseCost || asset.capitalizedAmount || asset.currentValue || 0);
  const paidToDate = livePayments(asset.paymentHistory).reduce((sum, p) => sum + (p.amount || 0), 0);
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

/**
 * Reverses one asset payment (with a reason): posts the opposite journal,
 * keeps the payment on record as reversed and recomputes the status.
 */
const reversePayment = async (
  id: string,
  paymentId: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) return { errorCode: "not_found", result: null };
  if (isClosed(asset)) return { errorCode: "already_disposed", result: null };
  const payment: any = (asset.paymentHistory || []).find((p: any) => String(p._id) === String(paymentId));
  if (!payment) invalid("Payment not found.");
  if (payment.reversedAt) invalid("This payment is already reversed.");
  if (!payment.journalEntryId) invalid("This payment was recorded without a journal (opening history) and has nothing to reverse.");
  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  const reversal = await postReversal(payment.journalEntryId, scope, actor, new Date(), `Payment reversed — Asset ${asset.assetTag}`, reason);
  payment.reversedAt = new Date();
  payment.reverseReason = reason;
  payment.reverseJournalEntryId = reversal._id;
  const payable = round2(asset.purchaseCost || asset.capitalizedAmount || asset.currentValue || 0);
  const paid = round2(livePayments(asset.paymentHistory).reduce((sum, p) => sum + (p.amount || 0), 0));
  asset.paymentStatus = paid <= 0 ? "Pending" : paid >= payable ? "Cleared" : "Partial";
  asset.markModified("paymentHistory");
  await asset.save();
  await populateAll(asset);
  return { errorCode: "success", result: mapDbToDto(asset) };
};

/**
 * Voids an asset recorded by mistake (wrong cost, duplicate import…): its
 * acquisition journal is reversed and the asset is kept on record as
 * Voided. Only while nothing else has happened to it — no depreciation or
 * revaluation, no maintenance cost and no live payment. Assets that came
 * from an Asset Purchase are voided by voiding that purchase.
 */
const voidAsset = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<AssetResult> => {
  const asset = await AssetModel.findOne({ _id: id, ...filter });
  if (!asset) return { errorCode: "not_found", result: null };
  if (isClosed(asset)) return { errorCode: "already_disposed", result: null };
  if (asset.assetPurchaseId) invalid("This asset came from an asset purchase — void that purchase instead.");
  if ((asset.valuationHistory || []).length || asset.lastDepreciationThrough) {
    invalid("This asset already has depreciation or revaluation posted — dispose of it instead.");
  }
  if ((asset.maintenanceHistory || []).some((m: any) => m.journalEntryId)) {
    invalid("This asset has a booked maintenance cost — dispose of it instead.");
  }
  if (livePayments(asset.paymentHistory).some((p: any) => p.journalEntryId)) {
    invalid("Reverse this asset's payments first.");
  }
  const scope: TenantScope = {
    adminId: asset.adminId ? String(asset.adminId) : null,
    merchantId: asset.merchantId ? String(asset.merchantId) : null,
  };
  if (asset.acquisitionJournalEntryId) {
    const reversal = await postReversal(asset.acquisitionJournalEntryId, scope, actor, new Date(), `Asset voided ${asset.assetTag} — ${asset.name}`, reason);
    asset.voidJournalEntryId = reversal._id as any;
  }
  asset.status = "Voided";
  asset.voidedAt = new Date();
  asset.voidReason = reason;
  asset.assignedToId = null;
  asset.assignedDate = null;
  for (const entry of asset.assignmentHistory || []) {
    if (!entry.returnDate) entry.returnDate = new Date();
  }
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
const reversePaymentTx = transactional(reversePayment);
const voidAssetTx = transactional(voidAsset);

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
  addDisposalReceipt,
  postDepreciationTx as postDepreciation,
  postAppreciationTx as postAppreciation,
  addPaymentTx as addPayment,
  reversePaymentTx as reversePayment,
  voidAssetTx as voidAsset,
  suggestMonthlyDepreciation,
};
