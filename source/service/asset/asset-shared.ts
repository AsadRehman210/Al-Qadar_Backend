import { getTenantCurrency } from "../account/account-service";
import { assertBankFunds,assertFundsForChartAccount } from "../finance/bank-funds";
import { nextCode } from "../../utility/helper/sequence";
import { tenantToday } from "../../utility/helper/tenant-books";
import { nonNegativeMoney,invalid,notInFuture, checkLengths } from "../../utility/helper/input-guard";
import { AssetModel,AssetStatus,DepreciationMethod,AssetAcquisitionType } from "../../model/asset/asset-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { AssetCategoryModel } from "../../model/asset/asset-category-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { assetDto } from "../../utility/dtos/asset/asset-dto";
import { mapDbToDto } from "../../utility/mapper/asset/asset-mapper";
import { toDateOnly } from "../../utility/helper/date-only";
import {
toUtcDateOnly
} from "../../utility/helper/asset-depreciation";
import { createJournalEntry } from "../finance/journal-service";
import {
ensureFixedAssetsAccount,ensureAccountsPayable
} from "../../utility/helper/finance-accounts";
import { BankAccountModel } from "../../model/finance/bank-account-model";

export const POPULATE: [string, string][] = [
  ["categoryId", "code name"],
  ["assignedToId", "first_name last_name"],
  ["assignmentHistory.employeeId", "first_name last_name"],
  ["paymentHistory.bankAccountId", "name"],
];

export const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

export const inTenant = (scope: TenantScope) => ({ adminId: scope.adminId, merchantId: scope.merchantId });

export const round2 = (n: number): number => Math.round((n || 0) * 100) / 100;

// Disposed and voided assets are both closed: nothing may change on them.
export const isClosed = (asset: { status?: string | null }) => asset.status === "Disposed" || asset.status === "Voided";

// Nothing can happen to an asset before it was bought.
export const notBeforePurchase = (asset: { purchaseDate?: Date | string | null }, value: string | Date | undefined, label: string): void => {
  if (value && asset.purchaseDate && toUtcDateOnly(toDateOnly(value as string)) < toUtcDateOnly(asset.purchaseDate)) {
    invalid(`${label} can't be before the purchase date.`);
  }
};

export interface AssetListOptions {
  search?: string;
  status?: string;
  categoryId?: string;
  assignedToId?: string;
  location?: string;
  historyEmployeeId?: string;
  unassignedOnly?: boolean;
}

export interface CreateAssetInput {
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

export interface AssetResult {
  errorCode: AssetErrorCode;
  result: assetDto | null;
}

const generateAssetTag = async (scope: TenantScope): Promise<string> => {
  // The company's own year — not the server's — so a tag made just after
  // midnight on 1 January carries the right year.
  const year = (await tenantToday(scope)).slice(0, 4);
  return nextCode({ model: AssetModel, field: "assetTag", prefix: `AST-${year}-`, pad: 3, scope });
};

export const getRetainedEarnings = async (scope: TenantScope) =>
  ChartOfAccountModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    code: "3000",
  }).lean();

export const create = async (
  data: CreateAssetInput,
  scope: TenantScope,
  createdBy: string
): Promise<AssetResult> => {
  checkLengths(data, { name: ["Asset name", 100], serialNumber: ["Serial number", 100], location: ["Location", 100], notes: ["Notes", 500] });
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
        if (acquisitionType === "purchased" && initialPayAmount > 0) await assertBankFunds(bankAccount, Number(initialPayAmount), scope);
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
      (category).defaultDepreciationMethod ||
      "straight_line",
    usefulLifeYears:
      data.usefulLifeYears ||
      (category).defaultUsefulLifeYears ||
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
    asset.acquisitionJournalEntryId = journal._id;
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
          journalEntryId: payJournal._id,
        },
      ];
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
      ];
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

export interface AssetSummary {
  total: number;
  totalPurchaseCost: number;
  totalBookValue: number;
  byStatus: Record<string, number>;
}
