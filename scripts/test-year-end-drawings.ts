/**
 * Year-end close with Owner's Drawings — runs against a THROWAWAY database.
 * It points the backend at `<original db>_test_ye_close_<timestamp>` on the same
 * MongoDB server, never touches the real database, and drops the temp database
 * when done (also on failure).
 *
 * Run: npx ts-node scripts/test-year-end-drawings.ts
 */
import "../source/config/load-env";

const original = process.env.DB_ADDRESS || "mongodb://127.0.0.1:27017/al_qadar_erp";
const url = new URL(original);
const realDb = url.pathname.replace(/^\//, "");
const tempDb = `erp_test_ye_close_${Date.now()}`;
if (!realDb || tempDb === realDb) throw new Error("Refusing to run: could not derive a separate temp database.");
url.pathname = `/${tempDb}`;
process.env.DB_ADDRESS = url.toString();

/* eslint-disable @typescript-eslint/no-var-requires */
const run = async () => {
  const mongoose = require("mongoose");
  const { dbReady } = require("../source/config/database");
  await dbReady;
  if (mongoose.connection.name !== tempDb) throw new Error(`Connected to ${mongoose.connection.name}, expected ${tempDb} — aborting.`);
  console.log(`Using temp database: ${tempDb} (real db "${realDb}" untouched)\n`);

  const journal = require("../source/service/finance/journal-service");
  const bank = require("../source/service/finance/bank-account-service");
  const ye = require("../source/service/finance/year-end-close-service");
  const reports = require("../source/service/finance/reports-service");
  const ledger = require("../source/service/finance/ledger-service");
  const { ChartOfAccountModel } = require("../source/model/finance/chart-of-account-model");
  const { BankAccountModel } = require("../source/model/finance/bank-account-model");

  const actor = new mongoose.Types.ObjectId().toString();
  const merchantId = new mongoose.Types.ObjectId().toString();
  const scope = { adminId: null, merchantId };

  let failed = 0;
  const check = (label: string, actual: unknown, expected: unknown) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}: ${JSON.stringify(actual)}${ok ? "" : `  (expected ${JSON.stringify(expected)})`}`);
  };
  // getTrialBalance is cached per option set — a distinct toDate per call keeps
  // each read fresh (all seed data is dated well before 2030).
  let probe = 0;
  const bal = async (code: string, closing: "exclude" | "include") => {
    const toDate = new Date(Date.UTC(2030, 0, 1 + probe++)).toISOString().slice(0, 10);
    const { rows } = await ledger.getTrialBalance(scope, { closing, toDate });
    const r = rows.find((x: any) => x.code === code);
    return r ? Math.round((r.totalDebit - r.totalCredit) * 100) / 100 : 0;
  };

  // A real tenant gets the default chart (incl. 3000) at creation; a bare test tenant doesn't.
  await journal.resolveAccountByCode(scope, "3000", actor);

  // --- Seed a small year (2025) ------------------------------------------------
  const d = (s: string) => new Date(s);
  await journal.postMultiLineJournal({ tenant: scope, createdBy: actor, date: d("2025-01-10"), memo: "Seed capital", lines: [{ code: "1010", debit: 1000, credit: 0 }, { code: "3100", debit: 0, credit: 1000 }] });
  await journal.postMultiLineJournal({ tenant: scope, createdBy: actor, date: d("2025-03-01"), memo: "Seed revenue", lines: [{ code: "1010", debit: 500, credit: 0 }, { code: "4000", debit: 0, credit: 500 }] });
  await journal.postMultiLineJournal({ tenant: scope, createdBy: actor, date: d("2025-04-01"), memo: "Seed expense", lines: [{ code: "5290", debit: 120, credit: 0 }, { code: "1010", debit: 0, credit: 120 }] });
  await bank.ensureDefaultBankAccounts(scope, actor);
  const bankAcc = await BankAccountModel.findOne({ merchantId }).lean();
  // Drawings through the real Bank & Cash flow (fixed type, no contra picker).
  await bank.postEntry(String(bankAcc._id), { date: d("2025-06-01"), type: "owner_drawings", amount: 100, description: "June" }, scope, actor);
  await bank.postEntry(String(bankAcc._id), { date: d("2025-09-01"), type: "owner_drawings", amount: 30, description: "Sept" }, scope, actor);

  // A free-form contra account must be impossible now.
  let rejected = false;
  try { await bank.postEntry(String(bankAcc._id), { date: d("2025-09-02"), type: "withdrawal", amount: 5 }, scope, actor); } catch { rejected = true; }
  check("old 'withdrawal' type rejected", rejected, true);

  check("3200 drawings balance before close", await bal("3200", "include"), 130);

  // --- Preview -----------------------------------------------------------------
  const preview = await ye.getPreview(scope, "2025-01-01", "2025-12-31");
  check("preview revenue", preview.totalRevenue, 500);
  check("preview expenses", preview.totalExpenses, 120);
  check("preview net profit", preview.netProfit, 380);
  check("preview drawings", preview.drawings, 130);
  check("preview retainedChange (profit - drawings)", preview.retainedChange, 250);

  // --- Close -------------------------------------------------------------------
  const closed = await ye.create({ fromDate: "2025-01-01", toDate: "2025-12-31", lockBooks: false }, scope, actor);
  console.log(`\nClosing entry ${closed.journalNo} posted.`);
  check("3200 after close (incl. closing)", await bal("3200", "include"), 0);
  check("3000 Retained Earnings after close (credit)", await bal("3000", "include"), -250);
  check("4000 revenue after close", await bal("4000", "include"), 0);
  check("5290 expense after close", await bal("5290", "include"), 0);
  check("P&L still shows real activity: 3200 excl closing", await bal("3200", "exclude"), 130);
  const bs = await reports.getBalanceSheet(scope, { asOfDate: "2025-12-31" });
  check("Balance Sheet balanced", bs.balanced, true);
  check("Balance Sheet total equity (1000 capital + 250 retained)", bs.totalEquity, 1250);
  const closingJ = await require("../source/model/finance/journal-entry-model").JournalEntryModel.findById(closed.id).lean();
  const sumD = closingJ.lines.reduce((s: number, l: any) => s + l.debit, 0);
  const sumC = closingJ.lines.reduce((s: number, l: any) => s + l.credit, 0);
  check("closing journal balanced", Math.round(sumD * 100), Math.round(sumC * 100));

  // --- Closing again must be refused, then reopen ------------------------------
  let doubleRefused = false;
  try { await ye.create({ fromDate: "2025-01-01", toDate: "2025-12-31" }, scope, actor); } catch { doubleRefused = true; }
  check("second close of same year refused", doubleRefused, true);

  await ye.reverse(closed.id, { merchantId }, actor, "test reopen");
  check("3200 back after reopen", await bal("3200", "include"), 130);
  check("3000 back to zero after reopen", await bal("3000", "include"), 0);

  // Retained-earnings sanity: the chart account really is the seeded one.
  const re = await ChartOfAccountModel.findOne({ merchantId, code: "3000" }).lean();
  check("3000 exists in tenant chart", Boolean(re), true);

  console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
  return failed;
};

(async () => {
  const mongoose = require("mongoose");
  let code = 0;
  try {
    code = (await run()) ? 1 : 0;
  } catch (err: any) {
    console.error("Test crashed:", err?.message || err);
    code = 1;
  } finally {
    try {
      if (mongoose.connection.name === tempDb) {
        await mongoose.connection.dropDatabase();
        console.log(`Temp database ${tempDb} dropped.`);
      }
      await mongoose.disconnect();
    } catch (e: any) {
      console.error("Cleanup problem:", e?.message || e);
    }
    process.exit(code);
  }
})();
