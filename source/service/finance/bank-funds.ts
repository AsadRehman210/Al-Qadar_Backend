import mongoose from "mongoose";
import { BankAccountModel } from "../../model/finance/bank-account-model";
import { accountBalance, invalid } from "../../utility/helper/input-guard";

interface FundsAccount {
  _id: unknown;
  chartAccountId?: unknown;
  name?: string | null;
}

interface TenantLike {
  adminId?: string | mongoose.Types.ObjectId | null;
  merchantId?: string | mongoose.Types.ObjectId | null;
}

interface JournalLineLike {
  accountId: string;
  debit?: number | null;
  credit?: number | null;
}

const fmt = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/**
 * Refuses a payment that would take a bank/cash account below zero (no
 * overdraft). Balance comes from the ledger, like everywhere else.
 *
 * The bank account document is touched first: inside a transaction, two
 * payments from the same account at the same moment then conflict, so the
 * second one retries and sees the first one's ledger lines instead of both
 * passing the check against the same old balance.
 */
export const assertBankFunds = async (account: FundsAccount, amount: number, scope: TenantLike): Promise<void> => {
  await BankAccountModel.updateOne({ _id: account._id } as any, { $inc: { fundsVersion: 1 } } as any, { timestamps: false });
  const balance = await accountBalance(account.chartAccountId, scope);
  if (balance + 0.005 < Number(amount)) {
    invalid(
      `Not enough balance in ${account.name || "this account"}: available ${fmt(balance)}, needed ${fmt(Number(amount))}. ` +
        "Add money to it under Finance → Bank & Cash (opening balance, deposit or transfer), or pay from another account."
    );
  }
};

/** Same check, for a payment that names a chart account (e.g. 1000 Cash / 1010 Bank - Main). */
export const assertFundsForChartAccount = async (chartAccountId: unknown, amount: number, scope: TenantLike): Promise<void> => {
  if (!chartAccountId || !(amount > 0)) return;
  const bank = await BankAccountModel.findOne({ chartAccountId }).select("_id chartAccountId name").lean();
  if (bank) await assertBankFunds(bank, amount, scope);
};

/**
 * Called by the journal engine for EVERY entry: any bank/cash account the
 * entry takes money out of (net credit) must have that much in it. This is
 * what covers payroll, supplier payments, refunds, loans, settlements… —
 * every flow, without each one having to remember the check.
 */
export const guardCashOutflows = async (lines: JournalLineLike[], scope: TenantLike): Promise<void> => {
  const net = new Map<string, number>();
  for (const l of lines) net.set(String(l.accountId), (net.get(String(l.accountId)) || 0) + (Number(l.credit) || 0) - (Number(l.debit) || 0));
  const outflows = [...net.entries()].filter(([, v]) => v > 0.005);
  if (!outflows.length) return;
  const banks = await BankAccountModel.find({
    chartAccountId: { $in: outflows.map(([id]) => new mongoose.Types.ObjectId(id)) },
  })
    .select("_id chartAccountId name")
    .lean();
  for (const bank of banks) {
    await assertBankFunds(bank, net.get(String(bank.chartAccountId)) || 0, scope);
  }
};
