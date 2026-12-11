/**
 * One-off correction journals for the HR accounting fixes (HR audit Phase 2).
 *
 * Before Phase 2:
 *  - a Paid payroll run posted only `Dr 5000 / Cr 1010 = net` — tax, PF,
 *    loan recoveries and other withholdings never reached the GL (A1/A2/A4);
 *  - manual loan repayments / pre-closures credited the WHOLE amount
 *    (principal + interest) to 1200 (A3);
 *  - a manual PF contribution credited 2100 with the employer share only (A5);
 *  - every expense reimbursement credited Bank, even when paid in Cash (A11).
 *
 * New postings are correct; this script fixes what was already posted, per
 * tenant, as clearly-labelled "HR audit correction" journals:
 *
 *  1. Each OLD-style Paid payroll run (its journal memo is exactly
 *     "Payroll Run") gets the difference between the full split posting and
 *     the net-only one it got. Loan withholdings are credited to 1200 in full
 *     here; step 2 moves the interest part to 4200.
 *  2. 1200 is reconciled to the loan sub-ledger (unpaid principal of Ongoing
 *     loans): GL too low -> Dr 1200 / Cr 4200 (interest that was credited to
 *     1200); GL too high -> Cr 1200 / Dr 5290 (unexplained, written off).
 *  3. 2100 is reconciled to the PF sub-ledger (sum of PF account balances):
 *     GL too low -> Dr 5100 / Cr 2100 (employee share of manual
 *     contributions the company effectively funded); too high -> reverse.
 *  4. Old Cash reimbursements (journal memo exactly "Expense Reimbursement",
 *     same amount, within 10s of the Cash expense's payment) -> Dr 1010 / Cr 1000.
 *
 * Idempotent: a run already corrected is skipped (journal memo carries its
 * run number), and steps 2-4 reconcile to the CURRENT state, so a second run
 * posts nothing new.
 *
 * Usage (from Backend/):
 *   npx ts-node scripts/hr-accounting-corrections.ts            # dry run, prints the journals
 *   npx ts-node scripts/hr-accounting-corrections.ts --apply    # posts them
 */
import "../source/config/load-env";
import mongoose from "mongoose";
import { ChartOfAccountModel } from "../source/model/finance/chart-of-account-model";
import { JournalEntryModel } from "../source/model/finance/journal-entry-model";
import { LedgerLineModel } from "../source/model/finance/ledger-line-model";
import { PayrollRunModel } from "../source/model/payroll/payroll-run-model";
import { LoanModel } from "../source/model/loan/loan-model";
import { PFAccountModel } from "../source/model/provident-fund/pf-account-model";
import { ExpenseModel } from "../source/model/expense/expense-model";
import { postMultiLineJournal } from "../source/service/finance/journal-service";
import { buildPayrollJournalLines } from "../source/service/payroll/payroll-run-service";
import { splitInstallment } from "../source/service/loan/loan-service";

const APPLY = process.argv.includes("--apply");
const PREFIX = "HR audit correction";
const r2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

type Line = { code: string; debit?: number; credit?: number };
type Tenant = { adminId: string | null; merchantId: string | null };

const tenantQuery = (t: Tenant) => ({
  adminId: t.adminId ? new mongoose.Types.ObjectId(t.adminId) : null,
  merchantId: t.merchantId ? new mongoose.Types.ObjectId(t.merchantId) : null,
});

// GL balance (debit - credit) per account code, for one tenant.
const glBalance = async (t: Tenant, code: string): Promise<number> => {
  const account = await ChartOfAccountModel.findOne({ ...tenantQuery(t), code }).select("_id").lean();
  if (!account) return 0;
  const agg = await LedgerLineModel.aggregate([
    { $match: { ...tenantQuery(t), accountId: account._id } },
    { $group: { _id: null, bal: { $sum: { $subtract: ["$debit", "$credit"] } } } },
  ]);
  return r2(agg[0]?.bal || 0);
};

// Net effect of a set of lines on one account (debit - credit).
const effectOn = (lines: Line[], code: string): number =>
  r2(lines.filter((l) => l.code === code).reduce((s, l) => s + (l.debit || 0) - (l.credit || 0), 0));

const show = (title: string, lines: Line[]) => {
  console.log(`    ${title}`);
  for (const l of lines) {
    if (!r2(l.debit || 0) && !r2(l.credit || 0)) continue;
    console.log(`      ${l.code}  ${l.debit ? `Dr ${r2(l.debit)}` : ""}${l.credit ? `Cr ${r2(l.credit)}` : ""}`);
  }
};

const post = async (t: Tenant, memo: string, lines: Line[]) => {
  show(memo, lines);
  if (!APPLY) return;
  await postMultiLineJournal({
    tenant: t,
    createdBy: t.merchantId || t.adminId || "",
    date: new Date(),
    memo,
    lines,
  });
};

const correctTenant = async (t: Tenant) => {
  const q = tenantQuery(t);
  console.log(`\n== tenant admin=${t.adminId} merchant=${t.merchantId}`);
  // What steps 1/4 WOULD add in a dry run (not yet in the GL), so the
  // reconciliation in steps 2/3 sees it. In --apply mode they are already
  // posted, so the GL balance includes them and nothing is tracked here.
  const pending: Line[] = [];
  const track = (lines: Line[]) => {
    if (!APPLY) pending.push(...lines);
  };

  // 1. Old-style payroll runs.
  const runs = await PayrollRunModel.find({ ...q, status: "Paid", isDeleted: { $ne: true } }).lean();
  for (const run of runs) {
    const memo = `${PREFIX} — Payroll ${run.runNumber}`;
    if (await JournalEntryModel.exists({ ...q, memo })) continue;
    const oldJournal = await JournalEntryModel.exists({ ...q, memo: "Payroll Run", date: run.processedOn });
    if (!oldJournal) continue; // new-style (already split) or never posted
    const lines = run.employees || [];
    const loanWithheld = r2(lines.reduce((s, l) => s + (l.loanDeduction || 0), 0));
    const proper = buildPayrollJournalLines(lines, [{ loanId: "", installmentNo: 0, principal: loanWithheld, interest: 0 }]);
    // Subtract what was already posted: Dr 5000 net / Cr 1010 net.
    const net = r2(run.totalNet || 0);
    const diff: Line[] = proper
      .map((l) => {
        if (l.code === "5000") return { ...l, debit: r2((l.debit || 0) - net) };
        if (l.code === "1010") return { ...l, credit: r2((l.credit || 0) - net) };
        return l;
      })
      .filter((l) => r2(l.debit || 0) || r2(l.credit || 0));
    if (!diff.length) continue;
    track(diff);
    await post(t, memo, diff);
  }

  // 4. Old Cash reimbursements credited to Bank.
  const cashExpenses = await ExpenseModel.find({ ...q, paymentStatus: "Reimbursed", paymentMethod: "Cash", isDeleted: { $ne: true } }).lean();
  for (const exp of cashExpenses) {
    const memo = `${PREFIX} — Expense ${exp.expenseNumber} paid in cash`;
    if (await JournalEntryModel.exists({ ...q, memo })) continue;
    const paidAt = [...(exp.paymentHistory || [])].reverse().find((h: any) => h.status === "Reimbursed")?.date;
    if (!paidAt) continue;
    const at = new Date(paidAt).getTime();
    const old = await JournalEntryModel.findOne({
      ...q,
      memo: "Expense Reimbursement",
      date: { $gte: new Date(at - 10000), $lte: new Date(at + 10000) },
    }).lean();
    if (!old) continue;
    const bank = await ChartOfAccountModel.findOne({ ...q, code: "1010" }).select("_id").lean();
    const creditedBank = (old.lines || []).some((l: any) => bank && String(l.accountId) === String(bank._id) && r2(l.credit) === r2(exp.amount || 0));
    if (!creditedBank) continue;
    const lines: Line[] = [
      { code: "1010", debit: exp.amount || 0 },
      { code: "1000", credit: exp.amount || 0 },
    ];
    track(lines);
    await post(t, memo, lines);
  }

  // 2. Reconcile 1200 to the loan sub-ledger.
  const loans = await LoanModel.find({ ...q, status: "Ongoing", isDeleted: { $ne: true } }).lean();
  const target1200 = r2(
    loans.reduce((s, l) => s + (l.emiSchedule || []).filter((i) => !i.paid).reduce((a, i) => a + splitInstallment(i).principal, 0), 0)
  );
  const gl1200 = r2((await glBalance(t, "1200")) + effectOn(pending, "1200"));
  const gap1200 = r2(target1200 - gl1200);
  console.log(`    1200: sub-ledger ${target1200}, GL ${gl1200}, gap ${gap1200}`);
  if (gap1200 > 0) {
    await post(t, `${PREFIX} — 1200 interest credited to Loan Receivable`, [
      { code: "1200", debit: gap1200 },
      { code: "4200", credit: gap1200 },
    ]);
  } else if (gap1200 < 0) {
    await post(t, `${PREFIX} — 1200 reconciliation write-off`, [
      { code: "5290", debit: -gap1200 },
      { code: "1200", credit: -gap1200 },
    ]);
  }

  // 3. Reconcile 2100 to the PF sub-ledger (2100 is a liability: credit balance).
  const pfAgg = await PFAccountModel.aggregate([{ $match: q }, { $group: { _id: null, bal: { $sum: "$currentBalance" } } }]);
  const target2100 = r2(pfAgg[0]?.bal || 0);
  const gl2100 = r2(-((await glBalance(t, "2100")) + effectOn(pending, "2100")));
  const gap2100 = r2(target2100 - gl2100);
  console.log(`    2100: sub-ledger ${target2100}, GL ${gl2100}, gap ${gap2100}`);
  if (gap2100 > 0) {
    await post(t, `${PREFIX} — 2100 PF contributions not credited`, [
      { code: "5100", debit: gap2100 },
      { code: "2100", credit: gap2100 },
    ]);
  } else if (gap2100 < 0) {
    await post(t, `${PREFIX} — 2100 PF over-credited`, [
      { code: "2100", debit: -gap2100 },
      { code: "5100", credit: -gap2100 },
    ]);
  }
};

const main = async () => {
  const dbAddress = process.env.DB_ADDRESS || "mongodb://127.0.0.1:27017/al_qadar_erp";
  await mongoose.connect(dbAddress, { serverSelectionTimeoutMS: 30000 });
  console.log(`[hr-corrections] mode: ${APPLY ? "APPLY" : "DRY RUN (nothing is posted)"}`);
  const tenants = await ChartOfAccountModel.aggregate([{ $group: { _id: { adminId: "$adminId", merchantId: "$merchantId" } } }]);
  for (const row of tenants) {
    await correctTenant({
      adminId: row._id.adminId ? String(row._id.adminId) : null,
      merchantId: row._id.merchantId ? String(row._id.merchantId) : null,
    });
  }
  await mongoose.disconnect();
};

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
