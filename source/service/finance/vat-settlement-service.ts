import mongoose from "mongoose";
import { getTenantCurrency } from "../account/account-service";
import { transactional } from "../../utility/helper/transaction";
import { notInFuture, invalid, checkLengths } from "../../utility/helper/input-guard";
import { VatSettlementModel, IVatSettlementModel } from "../../model/finance/vat-settlement-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope, toAggregateFilter } from "../../utility/helper/tenant-scope";
import { toDateOnly, formatDateOnly } from "../../utility/helper/date-only";
import { ensureVatPayable, ensureVatReceivable } from "../../utility/helper/finance-accounts";
import { createJournalEntry, postReversal } from "./journal-service";
import { assertBankFunds } from "./bank-funds";

// Every settlement journal (and its reversal) carries this memo prefix, so
// the VAT Summary and this preview can tell "VAT moved by trading" apart
// from "VAT cleared by a settlement".
export const VAT_SETTLEMENT_MEMO = "VAT settlement";
export const VAT_SETTLEMENT_SOURCE = new RegExp(`^${VAT_SETTLEMENT_MEMO}`);

const round2 = (n: number) => Math.round((n || 0) * 100) / 100;

const endOfDay = (d: Date) => {
  const e = new Date(d);
  e.setUTCHours(23, 59, 59, 999);
  return e;
};

export interface VatSettlementPreview {
  periodFrom: string | null;
  periodTo: string;
  outputVat: number;
  inputVat: number;
  inputOffset: number;
  amountPayable: number;
  carriedForward: number;
}

/**
 * What is still owed (output) and still claimable (input) up to the period
 * end: every trading VAT line dated on or before periodTo, plus every
 * settlement line ever posted (a settlement paid after the period end has
 * still cleared that period). Reversed settlements cancel themselves out.
 */
const outstandingVat = async (scope: TenantScope, periodTo: Date) => {
  const accounts = await ChartOfAccountModel.find(
    { adminId: scope.adminId, merchantId: scope.merchantId, code: { $in: ["2050", "1150"] } },
    { code: 1 }
  ).lean();
  if (!accounts.length) return { output: 0, input: 0 };
  const codeById = new Map(accounts.map((a) => [String(a._id), a.code]));
  const grouped = await LedgerLineModel.aggregate([
    {
      $match: {
        ...toAggregateFilter({ adminId: scope.adminId, merchantId: scope.merchantId }),
        accountId: { $in: accounts.map((a) => new mongoose.Types.ObjectId(String(a._id))) },
        $or: [{ source: VAT_SETTLEMENT_SOURCE }, { date: { $lte: endOfDay(periodTo) } }],
      },
    },
    { $group: { _id: "$accountId", debit: { $sum: "$debit" }, credit: { $sum: "$credit" } } },
  ]);
  let output = 0;
  let input = 0;
  for (const g of grouped) {
    const code = codeById.get(String(g._id));
    if (code === "2050") output += (g.credit || 0) - (g.debit || 0);
    if (code === "1150") input += (g.debit || 0) - (g.credit || 0);
  }
  return { output: round2(output), input: round2(input) };
};

const lastPosted = (scope: TenantScope) =>
  VatSettlementModel.findOne({ adminId: scope.adminId, merchantId: scope.merchantId, status: "Posted" })
    .sort({ periodTo: -1, _id: -1 })
    .lean();

const buildPreview = async (scope: TenantScope, periodToRaw: string): Promise<VatSettlementPreview> => {
  if (!periodToRaw) invalid("Period end date is required.");
  notInFuture(periodToRaw, "Period end");
  const periodTo = toDateOnly(periodToRaw);
  const last = await lastPosted(scope);
  if (last?.periodTo && periodTo.getTime() <= new Date(last.periodTo).getTime()) {
    invalid(
      `VAT is already settled up to ${formatDateOnly(last.periodTo)}. Choose a period end after that date, ` +
        "or reverse the last settlement first."
    );
  }
  const periodFrom = last?.periodTo ? new Date(new Date(last.periodTo).getTime() + 86400000) : null;

  const { output, input } = await outstandingVat(scope, periodTo);
  const outputVat = Math.max(0, output);
  const inputVat = Math.max(0, input);
  const inputOffset = Math.min(outputVat, inputVat);
  return {
    periodFrom: formatDateOnly(periodFrom),
    periodTo: formatDateOnly(periodTo) as string,
    outputVat,
    inputVat,
    inputOffset: round2(inputOffset),
    amountPayable: round2(outputVat - inputOffset),
    carriedForward: round2(inputVat - inputOffset),
  };
};

const toDto = (d: any) => ({
  _id: String(d._id),
  periodFrom: formatDateOnly(d.periodFrom),
  periodTo: formatDateOnly(d.periodTo),
  date: formatDateOnly(d.date),
  outputVat: d.outputVat || 0,
  inputVat: d.inputVat || 0,
  inputOffset: d.inputOffset || 0,
  amountPaid: d.amountPaid || 0,
  carriedForward: d.carriedForward || 0,
  currency: d.currency || null,
  bankAccount: d.bankAccountId && typeof d.bankAccountId === "object" && d.bankAccountId.name
    ? { _id: String(d.bankAccountId._id), name: d.bankAccountId.name }
    : null,
  reference: d.reference || null,
  notes: d.notes || null,
  status: d.status,
  journalEntryId: d.journalEntryId ? String(d.journalEntryId) : null,
  reversedAt: d.reversedAt || null,
  reverseReason: d.reverseReason || null,
  createdAt: d.createdAt || null,
});

interface CreateVatSettlementInput {
  periodTo: string;
  date: string;
  bankAccountId?: string;
  reference?: string;
  notes?: string;
}

interface VatSettlementResult {
  errorCode: "success" | "not_found";
  result: ReturnType<typeof toDto> | null;
}

/**
 * Settles the period: Dr VAT Payable (all output VAT outstanding),
 * Cr VAT Receivable (the input VAT offset against it), Cr Bank (the
 * difference paid to the authority). When input exceeds output, only the
 * output amount is offset and the rest stays in VAT Receivable as a credit
 * for the next return — nothing is paid.
 */
const create = async (data: CreateVatSettlementInput, scope: TenantScope, actor: string): Promise<VatSettlementResult> => {
  checkLengths(data, { reference: ["Reference", 60], notes: ["Notes", 500] });
  if (!data.date) invalid("Payment date is required.");
  notInFuture(data.date, "Payment date");
  const preview = await buildPreview(scope, data.periodTo);
  const date = toDateOnly(data.date);
  if (date.getTime() < new Date(preview.periodTo).getTime()) {
    invalid("The settlement date can't be before the end of the VAT period.");
  }
  if (preview.outputVat <= 0 && preview.inputVat <= 0) {
    invalid("There is no VAT to settle for this period.");
  }
  if (preview.outputVat <= 0) {
    invalid("No output VAT is due for this period — the input VAT stays as a credit for the next return.");
  }

  let bankAccount: any = null;
  if (preview.amountPayable > 0) {
    if (!data.bankAccountId) invalid("Choose the bank/cash account the VAT is paid from.");
    bankAccount = await BankAccountModel.findOne({
      _id: data.bankAccountId,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
    }).lean();
    if (!bankAccount) return { errorCode: "not_found", result: null };
    if (bankAccount.status && bankAccount.status !== "Active") {
      invalid(`${bankAccount.name || "This bank/cash account"} is inactive. Choose an active account.`);
    }
    await assertBankFunds(bankAccount, preview.amountPayable, scope);
  }

  const vatPayable = await ensureVatPayable(scope, actor);
  const vatReceivable = await ensureVatReceivable(scope, actor);
  const lines = [{ accountId: String(vatPayable._id), debit: preview.outputVat, credit: 0 }];
  if (preview.inputOffset > 0) lines.push({ accountId: String(vatReceivable._id), debit: 0, credit: preview.inputOffset });
  if (preview.amountPayable > 0) {
    lines.push({ accountId: String(bankAccount.chartAccountId), debit: 0, credit: preview.amountPayable });
  }

  const journal = await createJournalEntry({
    tenant: scope,
    createdBy: actor,
    date,
    memo: `${VAT_SETTLEMENT_MEMO} ${preview.periodFrom ? `${preview.periodFrom} to ` : "up to "}${preview.periodTo}${
      data.reference ? ` (${data.reference})` : ""
    }`,
    lines,
  });

  const doc = await VatSettlementModel.create({
    periodFrom: preview.periodFrom ? new Date(preview.periodFrom) : null,
    periodTo: new Date(preview.periodTo),
    date,
    outputVat: preview.outputVat,
    inputVat: preview.inputVat,
    inputOffset: preview.inputOffset,
    amountPaid: preview.amountPayable,
    carriedForward: preview.carriedForward,
    currency: await getTenantCurrency(scope),
    bankAccountId: bankAccount?._id || null,
    reference: data.reference || null,
    notes: data.notes || null,
    journalEntryId: journal._id,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy: actor,
  });
  await doc.populate("bankAccountId", "name");
  return { errorCode: "success", result: toDto(doc) };
};

const getPreview = async (scope: TenantScope, periodTo: string): Promise<VatSettlementPreview> =>
  buildPreview(scope, periodTo);

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number
): Promise<{ totalCount: number; result: ReturnType<typeof toDto>[] }> => {
  const data = await VatSettlementModel.find(filter)
    .populate("bankAccountId", "name")
    .sort({ periodTo: -1, _id: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();
  const totalCount = await VatSettlementModel.countDocuments(filter);
  return { totalCount, result: data.map(toDto) };
};

/** Only the latest posted settlement can be reversed, so the chain of periods stays unbroken. */
const reverse = async (
  id: string,
  filter: Record<string, unknown>,
  actor: string,
  reason: string
): Promise<VatSettlementResult> => {
  const doc = await VatSettlementModel.findOne({ _id: id, ...filter });
  if (!doc) return { errorCode: "not_found", result: null };
  if (doc.status !== "Posted") invalid("This settlement is already reversed.");
  const scope: TenantScope = {
    adminId: doc.adminId ? String(doc.adminId) : null,
    merchantId: doc.merchantId ? String(doc.merchantId) : null,
  };
  const last = await lastPosted(scope);
  if (last && String(last._id) !== String(doc._id)) {
    invalid("Only the latest VAT settlement can be reversed. Reverse the later ones first.");
  }
  const reversal = await postReversal(
    doc.journalEntryId,
    scope,
    actor,
    new Date(),
    `${VAT_SETTLEMENT_MEMO} reversed — up to ${formatDateOnly(doc.periodTo)}`,
    reason
  );
  doc.status = "Reversed";
  doc.reversedAt = new Date();
  doc.reversedBy = actor as any;
  doc.reverseReason = reason;
  doc.reverseJournalEntryId = reversal._id;
  await doc.save();
  await doc.populate("bankAccountId", "name");
  return { errorCode: "success", result: toDto(doc as IVatSettlementModel) };
};

const createTx = transactional(create);
const reverseTx = transactional(reverse);

export { createTx as create, reverseTx as reverse, getAll, getPreview };
