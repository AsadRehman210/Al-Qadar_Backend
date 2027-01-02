import { asOfEnd } from "../../utility/helper/as-of";
import { getTenantCurrency } from "../account/account-service";
import { assertBankFunds, assertFundsForChartAccount } from "../finance/bank-funds";
import { inTransaction, runInTransaction, transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import { positiveQty, positiveMoney, nonNegativeMoney, nonNegative, invalid, notInFuture, assertInTenant, checkLengths } from "../../utility/helper/input-guard";
import { SupplierModel } from "../../model/purchase/supplier-model";
import { AssetModel } from "../../model/asset/asset-model";
import { AssetPurchaseModel } from "../../model/asset/asset-purchase-model";
import { AssetCategoryModel } from "../../model/asset/asset-category-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { assetPurchaseDto } from "../../utility/dtos/asset/asset-purchase-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/asset/asset-purchase-mapper";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { toDateOnly, formatDateOnly } from "../../utility/helper/date-only";
import { createJournalEntry, postReversal } from "../finance/journal-service";
import {
  ensureAccountsPayable,
  ensureVatReceivable,
  ensureFixedAssetsAccount,
} from "../../utility/helper/finance-accounts";
import { createFromAssetPurchase, removeAssetsOfPurchase, linkPurchaseAssetsToJournal } from "./asset-service";

const POPULATE: [string, string][] = [
  ["supplierId", "name"],
  ["lines.categoryId", "name"],
  ["paymentHistory.bankAccountId", "name"],
];

const populateAll = async (doc: any) => {
  for (const [field, select] of POPULATE) await doc.populate(field, select);
  return doc;
};

const inTenant = (scope: TenantScope) => ({ adminId: scope.adminId, merchantId: scope.merchantId });

const round2 = (n: number): number => Math.round((n || 0) * 100) / 100;

const effectiveLineTaxPercent = (line: { taxPercent?: number | null }, invoiceTaxPercent: number): number =>
  line.taxPercent !== undefined && line.taxPercent !== null ? Number(line.taxPercent) : Number(invoiceTaxPercent) || 0;

interface LineInput {
  name: string;
  categoryId: string;
  qty: number;
  price: number;
  taxPercent?: number | null;
  serialNumber?: string;
  location?: string;
  usefulLifeYears?: number;
}

interface CreateInput {
  supplierId: string;
  date: string;
  lines: LineInput[];
  taxPercent?: number;
  taxRecoverable?: boolean;
  notes?: string;
  currency?: string;
  status?: string;
  paymentStatus?: "Pending" | "Partial" | "Cleared";
  paidAmount?: number;
  bankAccountId?: string;
  paymentMethod?: string;
  paymentDate?: string;
  paymentReference?: string;
}

type ErrorCode =
  | "success"
  | "not_found"
  | "invalid_status"
  | "already_posted"
  | "not_posted"
  | "category_required"
  | "exceeds_balance"
  | "invalid_paid_amount"
  | "bank_account_required";

interface Result {
  errorCode: ErrorCode;
  result: assetPurchaseDto | null;
}

const generateNumber = async (scope: TenantScope): Promise<string> => {
  // Atomic per-tenant counter: never repeats a number, even after a delete.
  return nextCode({ model: AssetPurchaseModel, field: "purchaseNumber", prefix: "AP-", pad: 6, scope: scope });
};

const computeTotals = (lines: LineInput[], invoiceTaxPercent = 0) => {
  let subtotal = 0;
  let taxAmount = 0;
  for (const line of lines) {
    const lineSub = (Number(line.qty) || 0) * (Number(line.price) || 0);
    subtotal += lineSub;
    taxAmount += lineSub * (effectiveLineTaxPercent(line, invoiceTaxPercent) / 100);
  }
  return { subtotal: round2(subtotal), taxAmount: round2(taxAmount), total: round2(subtotal + taxAmount) };
};

const withLineAmounts = (lines: LineInput[], invoiceTaxPercent: number, taxRecoverable: boolean) =>
  lines.map((line) => {
    const lineSub = (Number(line.qty) || 0) * (Number(line.price) || 0);
    const rate = effectiveLineTaxPercent(line, invoiceTaxPercent);
    const taxAmount = round2(lineSub * (rate / 100));
    const unitCost = taxRecoverable ? round2(line.price) : round2((Number(line.price) || 0) * (1 + rate / 100));
    return { ...line, taxAmount, unitCost };
  });

const getCashOrBankAccount = async (scope: TenantScope, method: string | undefined) => {
  const code = method === "Cash" ? "1000" : "1010";
  const account = await ChartOfAccountModel.findOne({ ...inTenant(scope), code }).lean();
  if (!account) {
    throw new Error(`Chart of Accounts is missing code ${code} for this tenant.`);
  }
  return account;
};

const validateCategories = async (lines: LineInput[], scope: TenantScope): Promise<boolean> => {
  for (const line of lines) {
    if (!line.categoryId || !line.name || !Number(line.qty) || line.price == null) return false;
    const category = await AssetCategoryModel.findOne({ _id: line.categoryId, ...inTenant(scope) }).lean();
    if (!category) return false;
  }
  return true;
};

const resolvePaymentIntent = (
  data: Partial<CreateInput>,
  total: number
):
  | { errorCode: ErrorCode }
  | {
      paymentStatus: "Pending" | "Partial" | "Cleared";
      initialPaidAmount: number | null;
      initialBankAccountId: string | null;
      initialPaymentMethod: string | null;
      initialPaymentDate: Date | null;
      initialPaymentReference: string | null;
    } => {
  const paymentStatus =
    data.paymentStatus === "Partial" || data.paymentStatus === "Cleared"
      ? data.paymentStatus
      : "Pending";

  if (paymentStatus === "Pending") {
    return {
      paymentStatus,
      initialPaidAmount: null,
      initialBankAccountId: null,
      initialPaymentMethod: null,
      initialPaymentDate: null,
      initialPaymentReference: null,
    };
  }

  let paidAmount =
    paymentStatus === "Cleared"
      ? round2(data.paidAmount != null && data.paidAmount > 0 ? data.paidAmount : total)
      : round2(data.paidAmount || 0);

  if (paymentStatus === "Partial") {
    if (paidAmount <= 0 || paidAmount >= total) return { errorCode: "invalid_paid_amount" };
  } else {
    if (paidAmount < total) return { errorCode: "invalid_paid_amount" };
    if (paidAmount > total) return { errorCode: "exceeds_balance" };
    paidAmount = total;
  }

  return {
    paymentStatus,
    initialPaidAmount: paidAmount,
    initialBankAccountId: data.bankAccountId || null,
    initialPaymentMethod: data.paymentMethod || null,
    initialPaymentDate: data.paymentDate ? toDateOnly(data.paymentDate) : data.date ? toDateOnly(data.date) : toDateOnly(new Date()),
    initialPaymentReference: data.paymentReference || null,
  };
};

// Checks shared by create and update: a supplier of this company, no
// future dates, sane tax and line amounts.
const checkInputs = async (data: Partial<CreateInput>, scope: TenantScope) => {
  checkLengths(data, { notes: ["Notes", 500] });
  for (const line of data.lines || []) checkLengths(line, { name: ["Asset name", 100] });
  if (data.supplierId !== undefined) await assertInTenant(SupplierModel, data.supplierId, scope, "Supplier");
  if (data.date) notInFuture(data.date, "Purchase date");
  nonNegativeMoney(data.paidAmount, "Paid amount");
  if (data.paymentDate) notInFuture(data.paymentDate, "Payment date");
  if (data.taxPercent !== undefined && data.taxPercent !== null) {
    nonNegative(data.taxPercent, "VAT %");
    if (Number(data.taxPercent) > 100) invalid("VAT % can't be more than 100.");
  }
  for (const line of data.lines || []) {
    positiveQty(line.qty, "Quantity");
    nonNegativeMoney(line.price, "Price");
    if (line.taxPercent !== undefined && line.taxPercent !== null) {
      nonNegative(line.taxPercent, "Line VAT %");
      if (Number(line.taxPercent) > 100) invalid("VAT % can't be more than 100.");
    }
  }
};

const create = async (data: CreateInput, scope: TenantScope, createdBy: string): Promise<Result> => {
  if (!data.supplierId) invalid("Supplier is required.");
  await checkInputs(data, scope);
  if (!(await validateCategories(data.lines || [], scope))) {
    return { errorCode: "category_required", result: null };
  }
  const taxRecoverable = data.taxRecoverable !== false;
  const { subtotal, taxAmount, total } = computeTotals(data.lines, data.taxPercent || 0);
  const intent = resolvePaymentIntent(data, total);
  if ("errorCode" in intent) {
    return { errorCode: intent.errorCode, result: null };
  }
  if (intent.initialBankAccountId) {
    const bank = await BankAccountModel.findOne({
      _id: intent.initialBankAccountId,
      ...inTenant(scope),
      status: "Active",
    }).lean();
    if (!bank?.chartAccountId) {
      return { errorCode: "bank_account_required", result: null };
    }
  }

  const doc = await AssetPurchaseModel.create({
    purchaseNumber: await generateNumber(scope),
    supplierId: data.supplierId,
    date: toDateOnly(data.date),
    lines: withLineAmounts(data.lines, data.taxPercent || 0, taxRecoverable),
    subtotal,
    taxPercent: data.taxPercent || 0,
    taxAmount,
    taxRecoverable,
    total,
    status: "Draft",
    posted: false,
    paymentStatus: intent.paymentStatus,
    paymentHistory: [],
    initialPaidAmount: intent.initialPaidAmount,
    initialBankAccountId: intent.initialBankAccountId,
    initialPaymentMethod: intent.initialPaymentMethod,
    initialPaymentDate: intent.initialPaymentDate,
    initialPaymentReference: intent.initialPaymentReference,
    notes: data.notes || null,
    // Always the company currency (the books keep one currency).
    currency: await getTenantCurrency(scope),
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
  await populateAll(doc);
  return { errorCode: "success", result: mapDbToDto(doc) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; supplierId?: string; status?: string } = {}
): Promise<{ totalCount: number; result: assetPurchaseDto[] }> => {
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["purchaseNumber", "notes"]),
    ...buildExactFilters(options as Record<string, unknown>, { supplierId: "supplierId", status: "status" }),
  };
  let cursor = AssetPurchaseModel.find(query)
    .skip((page - 1) * limit)
    .limit(limit)
    .sort({ createdAt: -1 });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
  const data = await cursor.lean();
  const totalCount = await AssetPurchaseModel.countDocuments(query);
  return { totalCount, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<assetPurchaseDto | null> => {
  let cursor = AssetPurchaseModel.findOne({ _id: id, ...filter });
  for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
  const data = await cursor.lean();
  return data ? mapDbToDto(data) : null;
};

const update = async (id: string, data: Partial<CreateInput>, filter: Record<string, unknown>): Promise<Result> => {
  const doc = await AssetPurchaseModel.findOne({ _id: id, ...filter });
  if (!doc) return { errorCode: "not_found", result: null };
  if (doc.posted) return { errorCode: "already_posted", result: null };
  if (doc.status === "Voided") return { errorCode: "invalid_status", result: null };

  const tenant: TenantScope = {
    adminId: doc.adminId ? String(doc.adminId) : null,
    merchantId: doc.merchantId ? String(doc.merchantId) : null,
  };
  await checkInputs(data, tenant);

  if (data.supplierId !== undefined) doc.supplierId = data.supplierId as any;
  if (data.date !== undefined) doc.date = toDateOnly(data.date);
  if (data.notes !== undefined) doc.notes = data.notes;
  if (data.taxRecoverable !== undefined) doc.taxRecoverable = data.taxRecoverable;

  const scope: TenantScope = {
    adminId: doc.adminId ? String(doc.adminId) : null,
    merchantId: doc.merchantId ? String(doc.merchantId) : null,
  };

  if (data.lines !== undefined && !(await validateCategories(data.lines, scope))) {
    return { errorCode: "category_required", result: null };
  }
  // Totals and each line's unit cost depend on the lines, the VAT % and
  // whether VAT is recoverable — recompute whenever any of them changes
  // (changing only the VAT % used to leave the old totals in place).
  if (data.lines !== undefined || data.taxPercent !== undefined || data.taxRecoverable !== undefined) {
    const lines: LineInput[] =
      data.lines ??
      (doc.lines || []).map((line: any) => ({
        name: line.name,
        categoryId: String(line.categoryId),
        qty: line.qty,
        price: line.price,
        taxPercent: line.taxPercent,
        serialNumber: line.serialNumber || undefined,
        location: line.location || undefined,
        usefulLifeYears: line.usefulLifeYears || undefined,
      }));
    const taxPercent = data.taxPercent ?? doc.taxPercent ?? 0;
    const taxRecoverable = doc.taxRecoverable !== false;
    const { subtotal, taxAmount, total } = computeTotals(lines, taxPercent);
    doc.lines = withLineAmounts(lines, taxPercent, taxRecoverable) as any;
    doc.taxPercent = taxPercent;
    doc.subtotal = subtotal;
    doc.taxAmount = taxAmount;
    doc.total = total;
  }

  if (
    data.paymentStatus !== undefined ||
    data.paidAmount !== undefined ||
    data.bankAccountId !== undefined
  ) {
    const intent = resolvePaymentIntent(
      {
        paymentStatus: data.paymentStatus ?? (doc.paymentStatus) ?? "Pending",
        paidAmount: data.paidAmount ?? doc.initialPaidAmount ?? undefined,
        bankAccountId: data.bankAccountId ?? (doc.initialBankAccountId ? String(doc.initialBankAccountId) : undefined),
        paymentMethod: data.paymentMethod ?? doc.initialPaymentMethod ?? undefined,
        paymentDate: data.paymentDate ?? (doc.initialPaymentDate ? formatDateOnly(doc.initialPaymentDate) || undefined : undefined),
        paymentReference: data.paymentReference ?? doc.initialPaymentReference ?? undefined,
        date: data.date ?? (formatDateOnly(doc.date) || undefined),
      },
      doc.total || 0
    );
    if ("errorCode" in intent) {
      return { errorCode: intent.errorCode, result: null };
    }
    if (intent.initialBankAccountId) {
      const bank = await BankAccountModel.findOne({
        _id: intent.initialBankAccountId,
        ...scope,
        status: "Active",
      }).lean();
      if (!bank?.chartAccountId) {
        return { errorCode: "bank_account_required", result: null };
      }
    }
    doc.paymentStatus = intent.paymentStatus;
    doc.initialPaidAmount = intent.initialPaidAmount;
    doc.initialBankAccountId = intent.initialBankAccountId as any;
    doc.initialPaymentMethod = intent.initialPaymentMethod;
    doc.initialPaymentDate = intent.initialPaymentDate;
    doc.initialPaymentReference = intent.initialPaymentReference;
  }

  await doc.save();
  await populateAll(doc);
  return { errorCode: "success", result: mapDbToDto(doc) };
};

const post = async (id: string, filter: Record<string, unknown>, actor: string): Promise<Result> => {
  const doc = await AssetPurchaseModel.findOne({ _id: id, ...filter });
  if (!doc) return { errorCode: "not_found", result: null };
  if (doc.posted) return { errorCode: "already_posted", result: null };
  if (doc.status === "Voided") return { errorCode: "invalid_status", result: null };
  if (!doc.lines?.length) return { errorCode: "category_required", result: null };
  if (doc.date) notInFuture(doc.date, "Purchase date");

  const scope: TenantScope = {
    adminId: doc.adminId ? String(doc.adminId) : null,
    merchantId: doc.merchantId ? String(doc.merchantId) : null,
  };
  const lines = (doc.lines || []).map((line) => ({
    name: line.name || "Asset",
    categoryId: String(line.categoryId),
    qty: line.qty || 1,
    price: line.price || 0,
    taxPercent: line.taxPercent,
    serialNumber: line.serialNumber || undefined,
    location: line.location || undefined,
    usefulLifeYears: line.usefulLifeYears || undefined,
  }));
  if (!(await validateCategories(lines, scope))) {
    return { errorCode: "category_required", result: null };
  }

  // The draft's payment (Partial / Fully paid) is applied right after
  // posting — check the paying account has the money BEFORE anything is
  // posted, so a refusal never leaves a posted-but-unpaid purchase behind.
  if ((doc.paymentStatus === "Partial" || doc.paymentStatus === "Cleared") && (doc.initialPaidAmount || 0) > 0) {
    let payChartId: unknown = null;
    if (doc.initialBankAccountId) {
      const bank = await BankAccountModel.findOne({ _id: doc.initialBankAccountId, ...inTenant(scope), status: "Active" }).select("chartAccountId").lean();
      if (!bank?.chartAccountId) return { errorCode: "bank_account_required", result: null };
      payChartId = bank.chartAccountId;
    } else {
      payChartId = (await getCashOrBankAccount(scope, doc.initialPaymentMethod || undefined))._id;
    }
    await assertFundsForChartAccount(payChartId, round2(doc.initialPaidAmount || 0), scope);
  }

  const taxRecoverable = doc.taxRecoverable !== false;
  const accountsPayable = await ensureAccountsPayable(scope, actor);
  const fixedAssets = await ensureFixedAssetsAccount(scope, actor);
  const vatLines = [];
  let assetDebit = doc.subtotal || 0;
  if (doc.taxAmount) {
    if (taxRecoverable) {
      const vatReceivable = await ensureVatReceivable(scope, actor);
      vatLines.push({ accountId: String(vatReceivable._id), debit: doc.taxAmount, credit: 0 });
    } else {
      assetDebit = round2(assetDebit + (doc.taxAmount || 0));
    }
  }

  // Assets first, journal second: if the assets cannot be created nothing is
  // posted to the ledger at all; if the journal then fails, the just-created
  // assets are removed. Either way a failed post leaves no trace (QA C2).
  await createFromAssetPurchase(
    { id: String(doc._id), purchaseNumber: doc.purchaseNumber, date: doc.date },
    (doc.lines || []).map((line) => ({
      name: line.name || "Asset",
      categoryId: String(line.categoryId),
      qty: line.qty || 1,
      unitCost: taxRecoverable ? (line.price || 0) : (line.unitCost || line.price || 0),
      serialNumber: line.serialNumber || undefined,
      location: line.location || undefined,
      usefulLifeYears: line.usefulLifeYears || undefined,
    })),
    scope,
    actor
  );

  let journal;
  try {
    journal = await createJournalEntry({
      tenant: scope,
      createdBy: actor,
      // Booked on the purchase date (it used to land on the day it was posted).
      date: doc.date || new Date(),
      memo: `Asset Purchase ${doc.purchaseNumber}`,
      lines: [
        { accountId: String(fixedAssets._id), debit: assetDebit, credit: 0 },
        ...vatLines,
        { accountId: String(accountsPayable._id), debit: 0, credit: doc.total || 0 },
      ],
    });
  } catch (err) {
    if (!inTransaction()) await removeAssetsOfPurchase(String(doc._id), scope);
    throw err;
  }
  await linkPurchaseAssetsToJournal(String(doc._id), scope, String(journal._id));

  doc.status = "Posted";
  doc.posted = true;
  doc.journalEntryId = journal._id;
  await doc.save();

  // Apply draft payment intent (Partial / Fully paid) right after posting AP.
  if (
    (doc.paymentStatus === "Partial" || doc.paymentStatus === "Cleared") &&
    (doc.initialPaidAmount || 0) > 0
  ) {
    const payResult = await addPayment(
      String(doc._id),
      {
        date: formatDateOnly(doc.initialPaymentDate) || formatDateOnly(doc.date) || new Date().toISOString().slice(0, 10),
        amount: round2(doc.initialPaidAmount || 0),
        method: doc.initialPaymentMethod || undefined,
        reference: doc.initialPaymentReference || undefined,
        bankAccountId: doc.initialBankAccountId ? String(doc.initialBankAccountId) : undefined,
      },
      filter,
      actor
    );
    if (payResult.errorCode === "success" && payResult.result) {
      // Clear draft intent fields so they are not re-applied.
      const fresh = await AssetPurchaseModel.findOne({ _id: id, ...filter });
      if (fresh) {
        fresh.initialPaidAmount = null;
        fresh.initialBankAccountId = null;
        fresh.initialPaymentMethod = null;
        fresh.initialPaymentDate = null;
        fresh.initialPaymentReference = null;
        await fresh.save({ timestamps: false });
        await populateAll(fresh);
        return { errorCode: "success", result: mapDbToDto(fresh) };
      }
      return payResult;
    }
  }

  await populateAll(doc);
  return { errorCode: "success", result: mapDbToDto(doc) };
};

async function addPayment(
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
): Promise<Result> {
  positiveMoney(data.amount, "Amount");
  const doc = await AssetPurchaseModel.findOne({ _id: id, ...filter });
  if (!doc) return { errorCode: "not_found", result: null };
  if (!doc.posted) return { errorCode: "not_posted", result: null };
  if (doc.status === "Voided") return { errorCode: "invalid_status", result: null };
  notInFuture(data.date, "Payment date");

  const paidToDate = (doc.paymentHistory || []).filter((p) => !p.reversedAt).reduce((sum, p) => sum + (p.amount || 0), 0);
  const balanceDue = (doc.total || 0) - paidToDate;
  if (data.amount > balanceDue) return { errorCode: "exceeds_balance", result: null };

  const scope: TenantScope = {
    adminId: doc.adminId ? String(doc.adminId) : null,
    merchantId: doc.merchantId ? String(doc.merchantId) : null,
  };

  let cashOrBankChartId: string;
  let bankAccountId: string | null = null;
  if (data.bankAccountId) {
    const bankAccount = await BankAccountModel.findOne({
      _id: data.bankAccountId,
      ...inTenant(scope),
      status: "Active",
    }).lean();
    if (!bankAccount?.chartAccountId) {
      return { errorCode: "bank_account_required", result: null };
    }
    cashOrBankChartId = String(bankAccount.chartAccountId);
    bankAccountId = String(bankAccount._id);
    // No overdraft on the chosen bank/cash account.
    await assertBankFunds(bankAccount, Number(data.amount), scope);
  } else {
    const cashOrBank = await getCashOrBankAccount(scope, data.method);
    cashOrBankChartId = String(cashOrBank._id);
  }

  const accountsPayable = await ensureAccountsPayable(scope, createdBy);
  const payJournal = await createJournalEntry({
    tenant: scope,
    createdBy,
    date: toDateOnly(data.date),
    memo: `Payment sent — Asset Purchase ${doc.purchaseNumber}`,
    lines: [
      { accountId: String(accountsPayable._id), debit: data.amount, credit: 0 },
      { accountId: cashOrBankChartId, debit: 0, credit: data.amount },
    ],
  });

  doc.paymentHistory = [
    ...(doc.paymentHistory || []),
    {
      date: toDateOnly(data.date),
      amount: data.amount,
      method: data.method || null,
      reference: data.reference || null,
      bankAccountId: bankAccountId as any,
      journalEntryId: payJournal._id,
    },
  ];
  const newPaid = paidToDate + data.amount;
  doc.paymentStatus = newPaid >= (doc.total || 0) ? "Cleared" : "Partial";
  await doc.save();
  await populateAll(doc);
  return { errorCode: "success", result: mapDbToDto(doc) };
}

/** Reverses one payment of a posted asset purchase (with a reason). */
const reversePayment = async (
  id: string,
  paymentId: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<Result> => {
  const doc = await AssetPurchaseModel.findOne({ _id: id, ...filter });
  if (!doc) return { errorCode: "not_found", result: null };
  if (doc.status === "Voided") return { errorCode: "invalid_status", result: null };
  const payment: any = (doc.paymentHistory || []).find((p) => String(p._id) === String(paymentId));
  if (!payment) invalid("Payment not found.");
  if (payment.reversedAt) invalid("This payment is already reversed.");
  if (!payment.journalEntryId) {
    invalid("This payment was recorded before reversals were supported and has no linked journal — reverse it from the journal entries instead.");
  }
  const scope: TenantScope = {
    adminId: doc.adminId ? String(doc.adminId) : null,
    merchantId: doc.merchantId ? String(doc.merchantId) : null,
  };
  const reversal = await postReversal(payment.journalEntryId, scope, actor, new Date(), `Payment reversed — Asset Purchase ${doc.purchaseNumber}`, reason);
  payment.reversedAt = new Date();
  payment.reverseReason = reason;
  payment.reverseJournalEntryId = reversal._id;
  const paid = round2((doc.paymentHistory || []).filter((p) => !p.reversedAt).reduce((s, p) => s + (p.amount || 0), 0));
  doc.paymentStatus = paid <= 0 ? "Pending" : paid >= (doc.total || 0) ? "Cleared" : "Partial";
  doc.markModified("paymentHistory");
  await doc.save();
  await populateAll(doc);
  return { errorCode: "success", result: mapDbToDto(doc) };
};

/**
 * Voids a posted asset purchase recorded by mistake: the purchase journal is
 * reversed, the assets it created are removed, and the purchase is kept on
 * record as Voided. Only while its payments are all reversed and none of its
 * assets has been depreciated, revalued, maintained at a cost, assigned or
 * disposed of.
 */
const voidPurchase = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<Result> => {
  const doc = await AssetPurchaseModel.findOne({ _id: id, ...filter });
  if (!doc) return { errorCode: "not_found", result: null };
  if (!doc.posted || doc.status !== "Posted") return { errorCode: "not_posted", result: null };
  if ((doc.paymentHistory || []).some((p) => !p.reversedAt)) {
    invalid("Reverse this purchase's payments first.");
  }
  const scope: TenantScope = {
    adminId: doc.adminId ? String(doc.adminId) : null,
    merchantId: doc.merchantId ? String(doc.merchantId) : null,
  };
  const assets = await AssetModel.find({ assetPurchaseId: doc._id, ...inTenant(scope) }).lean();
  for (const a of assets) {
    if (
      a.status === "Disposed" ||
      a.assignedToId ||
      a.lastDepreciationThrough ||
      (a.valuationHistory || []).length ||
      (a.maintenanceHistory || []).some((m) => m.journalEntryId) ||
      (a.assignmentHistory || []).length
    ) {
      invalid(`Asset ${a.assetTag || a.name} from this purchase is already in use (assigned, depreciated, maintained or disposed) — dispose of it instead.`);
    }
  }
  if (doc.journalEntryId) {
    const reversal = await postReversal(doc.journalEntryId, scope, actor, new Date(), `Asset Purchase voided ${doc.purchaseNumber}`, reason);
    (doc).voidJournalEntryId = reversal._id;
  }
  await removeAssetsOfPurchase(String(doc._id), scope);
  doc.status = "Voided";
  (doc).voidedAt = new Date();
  (doc).voidReason = reason;
  await doc.save();
  await populateAll(doc);
  return { errorCode: "success", result: mapDbToDto(doc) };
};

const deleteByID = async (id: string, filter: Record<string, unknown>): Promise<ErrorCode> => {
  const doc = await AssetPurchaseModel.findOne({ _id: id, ...filter });
  if (!doc) return "not_found";
  if (doc.posted) return "already_posted";
  await doc.deleteOne();
  return "success";
};

const listOpenPayables = async (
  filter: Record<string, unknown>,
  options: { search?: string; supplierId?: string; asOf?: string } = {}
): Promise<
  {
    id: string;
    invoiceNumber: string | null;
    supplierId: string | null;
    supplierName: string | null;
    date: string | null;
    balanceDue: number;
    refundDue: number;
    currency: string;
    source: "asset_purchase";
    total: number;
    paymentStatus: string | null;
  }[]
> => {
  const cutoff = asOfEnd(options.asOf);
  const query = {
    ...filter,
    posted: true,
    status: { $ne: "Voided" },
    ...buildSearchCondition(options.search, ["purchaseNumber"]),
    ...buildExactFilters(options as Record<string, unknown>, { supplierId: "supplierId" }),
  };
  let cursor = AssetPurchaseModel.find(query as any).sort({ date: -1 });
  cursor = cursor.populate("supplierId", "name");
  const data = await cursor.lean();
  const rows = [];
  for (const raw of data) {
    const dto = mapDbToDto(raw);
    if (cutoff) {
      // As of that day: purchases made later are not owed yet, and a payment
      // counts only if it was made (and not yet reversed) by then.
      if (dto.date && new Date(dto.date).getTime() > cutoff.getTime()) continue;
      const paid = (dto.paymentHistory || [])
        .filter(
          (p) =>
            (!p.date || new Date(p.date).getTime() <= cutoff.getTime()) &&
            (!p.reversedAt || new Date(p.reversedAt).getTime() > cutoff.getTime())
        )
        .reduce((s: number, p) => s + (Number(p.amount) || 0), 0);
      dto.balanceDue = Math.round(((dto.total || 0) - paid) * 100) / 100;
    }
    if ((dto.balanceDue || 0) <= 0) continue;
    rows.push({
      id: dto.id,
      invoiceNumber: dto.purchaseNumber || null,
      supplierId: dto.supplierId || null,
      supplierName: dto.supplierName || null,
      date: dto.date || formatDateOnly(raw.date),
      balanceDue: dto.balanceDue || 0,
      refundDue: 0,
      currency: dto.currency || "SAR",
      source: "asset_purchase" as const,
      total: dto.total || 0,
      paymentStatus: dto.paymentStatus || null,
    });
  }
  return rows;
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);
const postTx = transactional(post);
const addPaymentTx = transactional(addPayment);
const reversePaymentTx = transactional(reversePayment);
const voidPurchaseTx = transactional(voidPurchase);
const deleteByIDTx = (...args: Parameters<typeof deleteByID>) =>
  runInTransaction(() => deleteByID(...args), { abortIf: (code) => code !== "success" });

export {
  createTx as create,
  getAll,
  get,
  updateTx as update,
  postTx as post,
  addPaymentTx as addPayment,
  reversePaymentTx as reversePayment,
  voidPurchaseTx as voidPurchase,
  deleteByIDTx as deleteByID,
  listOpenPayables,
};
