import { transactional } from "../../utility/helper/transaction";
import { BankStatementLineModel } from "../../model/finance/bank-statement-line-model";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { LedgerLineModel } from "../../model/finance/ledger-line-model";
import { invalid, notInFuture, checkLengths, MAX_AMOUNT } from "../../utility/helper/input-guard";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { bankStatementLineDto } from "../../utility/dtos/finance/bank-statement-line-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/bank-statement-line-mapper";

export interface BankStatementLineListOptions {
  bankAccountId?: string;
  matched?: string;
}

interface CreateBankStatementLineInput {
  bankAccountId: string;
  date: string;
  description?: string;
  amount: number;
  reference?: string;
}

interface BankStatementLineResult {
  errorCode: "success" | "not_found";
  result: bankStatementLineDto | null;
}

const create = async (
  data: CreateBankStatementLineInput,
  scope: TenantScope,
  createdBy: string
): Promise<BankStatementLineResult> => {
  checkLengths(data, { description: ["Description", 500], reference: ["Reference", 100] });
  if (Math.abs(Math.round(Number(data.amount) * 100) - Number(data.amount) * 100) > 1e-6) invalid("Amount can have at most 2 decimal places.");
  if (Math.abs(Number(data.amount)) > MAX_AMOUNT) invalid(`Amount cannot be more than ${MAX_AMOUNT.toLocaleString("en-US")}.`);
  const bankAccount = await BankAccountModel.findOne({
    _id: data.bankAccountId,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
  }).lean();
  if (!bankAccount) {
    return { errorCode: "not_found", result: null };
  }
  if (!data.date || isNaN(new Date(data.date).getTime())) invalid("Statement date is required.");
  notInFuture(data.date, "Statement date");
  const amount = Number(data.amount);
  if (!Number.isFinite(amount) || Math.abs(amount) < 0.005) invalid("Amount must be a non-zero number.");

  const line = await BankStatementLineModel.create({
    bankAccountId: bankAccount._id,
    date: new Date(data.date),
    description: data.description || null,
    amount: data.amount,
    reference: data.reference || null,
    matched: false,
    matchedLedgerLineId: null,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(line) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: BankStatementLineListOptions = {}
): Promise<{ totalCount: number; result: bankStatementLineDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query: Record<string, unknown> = {
    ...filter,
    ...(options.bankAccountId ? { bankAccountId: options.bankAccountId } : {}),
    ...(options.matched !== undefined ? { matched: options.matched === "true" } : {}),
  };

  const data = await BankStatementLineModel.find(query)
    .skip(startIndex)
    .limit(limit)
    .sort({ date: -1, _id: -1 })
    .lean();
  const count = await BankStatementLineModel.countDocuments(query);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

// Matching just links a statement line to a real ledger line the user
// visually confirmed corresponds to it — it never creates or changes any
// ledger data, purely a checkbox on top of what already posted.
const match = async (
  id: string,
  ledgerLineId: string,
  filter: Record<string, unknown>
): Promise<BankStatementLineResult> => {
  const ledgerLine = await LedgerLineModel.findOne({ _id: ledgerLineId, ...filter }).lean();
  if (!ledgerLine) {
    return { errorCode: "not_found", result: null };
  }
  const statementLine = await BankStatementLineModel.findOne({ _id: id, ...filter }).lean();
  if (!statementLine) {
    return { errorCode: "not_found", result: null };
  }
  // A statement line can only be ticked off against a ledger line of the
  // same bank account, for the same amount (deposit = debit, payment =
  // credit), that no other statement line has already claimed.
  const bank = await BankAccountModel.findById(statementLine.bankAccountId).select("chartAccountId").lean();
  if (!bank || String(bank.chartAccountId) !== String(ledgerLine.accountId)) {
    invalid("That ledger line belongs to a different account than this bank statement.");
  }
  const ledgerAmount = Math.round(((ledgerLine.debit || 0) - (ledgerLine.credit || 0)) * 100);
  if (ledgerAmount !== Math.round((Number(statementLine.amount) || 0) * 100)) {
    invalid("The ledger line's amount doesn't match this statement line.");
  }
  const taken = await BankStatementLineModel.exists({ matchedLedgerLineId: ledgerLineId, _id: { $ne: id } });
  if (taken) invalid("That ledger line is already matched to another statement line.");

  const updated = await BankStatementLineModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: { matched: true, matchedLedgerLineId: ledgerLineId } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

const unmatch = async (id: string, filter: Record<string, unknown>): Promise<BankStatementLineResult> => {
  const updated = await BankStatementLineModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: { matched: false, matchedLedgerLineId: null } },
    { returnDocument: "after" }
  ).lean();
  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const matchTx = transactional(match);
const unmatchTx = transactional(unmatch);

export {
  createTx as create,
  getAll,
  matchTx as match,
  unmatchTx as unmatch,
};
