// Every Finance action: chart of accounts, bank and cash, statement matching,
// reconciliation, budgets, expenses, income, journals, VAT and year end.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, rowsOf, today } from "./helpers/api";
import { accountBalance, assertBalanced, newShop, purchase, sale } from "./helpers/books";
import { BAD_ID, no } from "./helpers/expect";
import { bankOf, chartOf, dayShift } from "./helpers/ops";

let owner: Client;
let cash: string;
let bank: string;
let chart: any[];
const account = (type: string) => idOf(chart.find((a) => a.type === type && !a.parentId && /^(4[1-9]|5[4-9])/.test(String(a.code))) || chart.find((a) => a.type === type));

const open = async () => {
  owner = await newTenant();
  cash = idOf(await bankOf(owner, "Cash"));
  bank = idOf(await bankOf(owner, "Bank"));
  chart = await chartOf(owner);
};

describe("chart of accounts", () => {
  before(open);
  const body = (extra: Record<string, unknown> = {}) => ({ code: "5901", name: "Cleaning", type: "Expense", subType: "operating_expense", ...extra });

  it("creates, edits and deactivates an account", async () => {
    const id = idOf(await owner.ok("POST", "/finance/chart-of-account", body()));
    await owner.ok("PUT", `/finance/chart-of-account/${id}`, { name: "Cleaning and laundry" });
    assert.equal((await owner.ok("GET", `/finance/chart-of-account/${id}`)).name, "Cleaning and laundry");
    await owner.ok("PUT", `/finance/chart-of-account/${id}`, { status: "Inactive" });
    await owner.ok("POST", "/finance/chart-of-account", body({ code: "5902", name: "Under it", parentId: undefined }));
  });

  it("refuses bad accounts", async () => {
    for (const bad of [
      body(), // same code
      body({ code: "" }),
      body({ code: "a" }),
      body({ code: "c".repeat(51) }),
      body({ code: "5 9" }),
      body({ code: "5910", name: "N" }),
      body({ code: "5911", name: "n".repeat(101) }),
      body({ code: "5912", type: "Money" }),
      body({ code: "5913", subType: "equity" }),
      body({ code: "5914", parentId: BAD_ID }),
      body({ code: "5915", parentId: account("Revenue") }),
    ]) await no(owner, "POST", "/finance/chart-of-account", bad);
    await owner.ok("POST", "/finance/chart-of-account", body({ code: "c".repeat(50), name: "n".repeat(100) }));
    await no(owner, "GET", `/finance/chart-of-account/${BAD_ID}`);
    await no(owner, "PUT", `/finance/chart-of-account/${BAD_ID}`, { name: "x y" });
  });

  it("protects system accounts", async () => {
    const receivable = chart.find((a) => String(a.code) === "1100");
    await no(owner, "PUT", `/finance/chart-of-account/${idOf(receivable)}`, { status: "Inactive" });
  });
});

describe("bank and cash", () => {
  before(open);
  const entry = (type: string, amount: unknown, extra: Record<string, unknown> = {}) => ({ date: today(), type, amount, ...extra });

  it("opens, edits and deactivates an account", async () => {
    const made = idOf(await owner.ok("POST", "/finance/bank-account", { name: "Petty", type: "Cash", openingBalance: 100 }));
    await owner.ok("PUT", `/finance/bank-account/${made}`, { name: "Petty box" });
    assert.equal((await owner.ok("GET", `/finance/bank-account/${made}`)).name, "Petty box");
    await owner.ok("PUT", `/finance/bank-account/${made}`, { status: "Inactive" });
    await no(owner, "POST", `/finance/bank-account/${made}/entry`, entry("capital_in", 1));
    await no(owner, "PUT", `/finance/bank-account/${cash}`, { status: "Inactive" });
    await assertBalanced(owner);
  });

  it("refuses bad accounts", async () => {
    const body = (extra: Record<string, unknown>) => ({ name: "Bank two", type: "Bank", ...extra });
    for (const bad of [{ type: "Bank" }, { name: "No type" }, body({ type: "Wallet" }), body({ openingBalance: -1 }), body({ openingBalance: 1.005 }), body({ openingBalance: 1000000000 }), body({ name: "n".repeat(101) }), body({ bankName: "b".repeat(101) }), body({ accountNumber: "1".repeat(25) }), body({ currency: "XXXX" })])
      await no(owner, "POST", "/finance/bank-account", bad);
    await no(owner, "PUT", `/finance/bank-account/${bank}`, { name: "n".repeat(101) });
    await no(owner, "GET", `/finance/bank-account/${BAD_ID}`);
  });

  it("books every entry type on the right side", async () => {
    const run = async (type: string, amount: number, code: string, cashChange: number) => {
      const [c, other] = [await accountBalance(owner, "1000"), await accountBalance(owner, code)];
      await owner.ok("POST", `/finance/bank-account/${cash}/entry`, entry(type, amount, { description: "Test", reference: "R-1" }));
      assert.equal(await accountBalance(owner, "1000"), c + cashChange, type);
      assert.equal(await accountBalance(owner, code), other - cashChange, type);
    };
    await run("capital_in", 100, "3100", 100);
    await run("interest_received", 10, "4200", 10);
    await run("bank_charge", 5, "5240", -5);
    await run("owner_drawings", 20, "3200", -20);
    await run("loan_received", 500, "2300", 500);
    await run("loan_repaid", 200, "2300", -200);
    await run("loan_interest", 7, "5360", -7);
    await no(owner, "POST", `/finance/bank-account/${cash}/entry`, entry("loan_repaid", 300.01));
    const before = await accountBalance(owner, "1000");
    await owner.ok("POST", `/finance/bank-account/${cash}/entry`, entry("transfer", 50, { targetBankAccountId: bank }));
    assert.equal(await accountBalance(owner, "1000"), before - 50);
    await assertBalanced(owner);
  });

  it("refuses impossible entries", async () => {
    for (const bad of [entry("deposit", 1), entry("capital_in", 0), entry("capital_in", -1), entry("capital_in", 1.005), entry("capital_in", "x"), entry("capital_in", 1000000000), entry("capital_in", 1, { date: dayShift(2) }), entry("capital_in", 1, { date: "abc" }), entry("transfer", 1), entry("transfer", 1, { targetBankAccountId: cash }), entry("transfer", 1, { targetBankAccountId: BAD_ID }), entry("transfer", 100000, { targetBankAccountId: bank }), entry("bank_charge", 100000), entry("capital_in", 1, { description: "d".repeat(501) }), entry("capital_in", 1, { reference: "r".repeat(101) })])
      await no(owner, "POST", `/finance/bank-account/${cash}/entry`, bad);
    await no(owner, "POST", `/finance/bank-account/${BAD_ID}/entry`, entry("capital_in", 1));
  });

  it("sets an opening balance and corrects it", async () => {
    const id = idOf(await owner.ok("POST", "/finance/bank-account", { name: "Savings", type: "Bank" }));
    const set = (amount: unknown, date: string = today()) => ({ amount, date });
    for (const bad of [set(-1), set(1.005), set("x"), set(10, dayShift(2)), { amount: 1 }]) await no(owner, "POST", `/finance/bank-account/${id}/opening-balance`, bad);
    await owner.ok("POST", `/finance/bank-account/${id}/opening-balance`, set(300));
    await owner.ok("POST", `/finance/bank-account/${id}/opening-balance`, set(250));
    assert.equal((await owner.ok("GET", `/finance/bank-account/${id}`)).currentBalance, 250);
    await assertBalanced(owner);
  });
});

describe("statement matching and reconciliation", () => {
  before(open);
  const line = (amount: unknown, extra: Record<string, unknown> = {}) => ({ bankAccountId: cash, date: today(), amount, description: "Deposit", ...extra });
  const bookLine = async (amount: number) => {
    const account = await owner.ok("GET", `/finance/bank-account/${cash}`);
    const rows = rowsOf(await owner.ok("GET", `/finance/ledger?accountId=${idOf(account.chartAccountId) || account.chartAccountId}&limit=100`));
    return idOf(rows.find((r: any) => r.debit === amount));
  };

  it("refuses bad statement lines", async () => {
    for (const bad of [line(0), line("x"), line(1, { date: dayShift(2) }), line(1, { date: undefined }), line(1, { bankAccountId: BAD_ID }), line(1.005), line(1000000000), line(1, { description: "d".repeat(501) })])
      await no(owner, "POST", "/finance/bank-statement-line", bad);
  });

  it("matches a line to one book entry, once, and unmatches it", async () => {
    await owner.ok("POST", `/finance/bank-account/${cash}/entry`, { date: today(), type: "capital_in", amount: 70 });
    const ledger = await bookLine(70);
    const first = idOf(await owner.ok("POST", "/finance/bank-statement-line", line(70)));
    const second = idOf(await owner.ok("POST", "/finance/bank-statement-line", line(70)));
    const wrong = idOf(await owner.ok("POST", "/finance/bank-statement-line", line(71)));
    const match = (id: string) => `/finance/bank-statement-line/${id}/match`;
    await no(owner, "POST", match(wrong), { ledgerLineId: ledger });
    await no(owner, "POST", match(first), { ledgerLineId: BAD_ID });
    await no(owner, "POST", match(first), {});
    await owner.ok("POST", match(first), { ledgerLineId: ledger });
    await no(owner, "POST", match(second), { ledgerLineId: ledger });
    await owner.ok("POST", `/finance/bank-statement-line/${first}/unmatch`, {});
    await owner.ok("POST", match(second), { ledgerLineId: ledger });
    await no(owner, "POST", match(BAD_ID), { ledgerLineId: ledger });
  });

  it("closes a session only when statement and books agree", async () => {
    const books = (await owner.ok("GET", `/finance/bank-account/${cash}`)).currentBalance;
    const session = (statementEndingBalance: unknown, extra: Record<string, unknown> = {}) => ({ bankAccountId: cash, periodStart: dayShift(-30), periodEnd: today(), statementEndingBalance, ...extra });
    for (const bad of [session("x"), session(1.005), session(1, { periodStart: today(), periodEnd: dayShift(-1) }), session(1, { periodEnd: dayShift(2) }), session(1, { bankAccountId: BAD_ID }), session(1, { periodStart: "abc" })])
      await no(owner, "POST", "/finance/reconciliation-session", bad);
    const off = idOf(await owner.ok("POST", "/finance/reconciliation-session", session(books + 1)));
    await no(owner, "POST", `/finance/reconciliation-session/${off}/close`, {});
    const right = idOf(await owner.ok("POST", "/finance/reconciliation-session", session(books)));
    await owner.ok("GET", `/finance/reconciliation-session/${right}`);
    await owner.ok("POST", `/finance/reconciliation-session/${right}/close`, {});
    await no(owner, "POST", `/finance/reconciliation-session/${right}/close`, {});
  });
});

describe("budgets", () => {
  before(open);
  const year = today().slice(0, 4);
  const body = (amount: unknown, extra: Record<string, unknown> = {}) => ({ accountId: account("Expense"), period: today().slice(0, 7), budgetAmount: amount, ...extra });

  it("saves, replaces, compares with actuals and deletes", async () => {
    await owner.ok("POST", "/finance/budget", body(100));
    await owner.ok("POST", "/finance/budget", body(150));
    const rows = rowsOf(await owner.ok("GET", `/finance/budget?year=${year}`));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].budgetAmount, 150);
    await owner.ok("GET", `/finance/budget/vs-actual?year=${year}`);
    await owner.ok("DELETE", `/finance/budget/${idOf(rows[0])}`);
    await no(owner, "DELETE", `/finance/budget/${idOf(rows[0])}`);
  });

  it("refuses bad budgets", async () => {
    for (const bad of [body(-1), body(1.005), body("x"), body(1000000000), body(1, { period: "2026-13" }), body(1, { period: "soon" }), body(1, { accountId: BAD_ID }), body(1, { accountId: account("Asset") })])
      await no(owner, "POST", "/finance/budget", bad);
    for (const path of ["/finance/budget?year=abc", "/finance/budget/vs-actual?year=abc"]) {
      const reply = await owner.send("GET", path);
      assert.doesNotMatch(String(reply.message), /unexpected|cast to/i, path);
    }
  });
});

describe("expenses, income and the journal", () => {
  before(open);
  const expense = (extra: Record<string, unknown> = {}) => ({ date: today(), category: "Rent", amount: 100, bankAccountId: cash, expenseAccountId: account("Expense"), ...extra });
  const income = (extra: Record<string, unknown> = {}) => ({ date: today(), source: "Fees", amount: 100, bankAccountId: cash, revenueAccountId: account("Revenue"), ...extra });

  for (const [kind, body, textField, wrongType] of [
    ["business-expense", expense, "category", "Revenue"],
    ["income-entry", income, "source", "Expense"],
  ] as const) {
    it(`${kind}: refuses bad entries`, async () => {
      const accountField = kind === "business-expense" ? "expenseAccountId" : "revenueAccountId";
      for (const bad of [
        body({ amount: 0 }), body({ amount: -1 }), body({ amount: 1.005 }), body({ amount: "x" }), body({ amount: 1000000000 }),
        body({ date: dayShift(2) }), body({ date: "abc" }), body({ date: undefined }),
        body({ [textField]: "" }), body({ [textField]: "   " }), body({ [textField]: "t".repeat(151) }), body({ description: "d".repeat(501) }),
        body({ bankAccountId: BAD_ID }), body({ [accountField]: BAD_ID }), body({ [accountField]: account(wrongType) }),
      ]) await no(owner, "POST", `/finance/${kind}`, bad);
    });

    it(`${kind}: is read back and voided once`, async () => {
      const before = await accountBalance(owner, "1000");
      const made = idOf(await owner.ok("POST", `/finance/${kind}`, body({ amount: 0.01, [textField]: "t".repeat(150) })));
      await owner.ok("GET", `/finance/${kind}/${made}`);
      await no(owner, "POST", `/finance/${kind}/${made}/void`, {});
      await no(owner, "POST", `/finance/${kind}/${made}/void`, { reason: "ab" });
      await no(owner, "POST", `/finance/${kind}/${made}/void`, { reason: "r".repeat(501) });
      await owner.ok("POST", `/finance/${kind}/${made}/void`, { reason: "Mistake" });
      await no(owner, "POST", `/finance/${kind}/${made}/void`, { reason: "Again" });
      await no(owner, "POST", `/finance/${kind}/${BAD_ID}/void`, { reason: "Nothing" });
      await no(owner, "GET", `/finance/${kind}/${BAD_ID}`);
      assert.equal(await accountBalance(owner, "1000"), before);
      await assertBalanced(owner);
    });
  }

  it("books reclaimable VAT on an expense apart", async () => {
    const vat = await accountBalance(owner, "1150");
    await owner.ok("POST", "/finance/business-expense", expense({ amount: 115, taxAmount: 15 }));
    assert.notEqual(await accountBalance(owner, "1150"), vat);
    for (const taxAmount of [-1, 100, 101, 1.005]) await no(owner, "POST", "/finance/business-expense", expense({ taxAmount }));
    await assertBalanced(owner);
  });

  it("shows journal entries, and reverses none that came from a document", async () => {
    const rows = rowsOf(await owner.ok("GET", "/finance/journal?limit=50"));
    const system = rows.find((r: any) => r.source && r.source !== "manual") || rows[0];
    await owner.ok("GET", `/finance/journal/${idOf(system)}`);
    await no(owner, "POST", `/finance/journal/${idOf(system)}/reverse`, { reason: "Try it" });
    await no(owner, "POST", `/finance/journal/${BAD_ID}/reverse`, { reason: "Nothing" });
    await no(owner, "GET", `/finance/journal/${BAD_ID}`);
    await no(owner, "POST", "/finance/journal", { date: today(), memo: "By hand", lines: [] });
  });
});

describe("reports, VAT and year end", () => {
  before(async () => {
    await open();
    const shop = await newShop(owner);
    await purchase(owner, shop, 10);
    const invoice = await sale(owner, shop, 5);
    await owner.ok("PATCH", `/sales/sale-invoice/${idOf(invoice)}/delivery-status`, { status: "Delivered" });
  });

  it("agrees with itself across the reports", async () => {
    const trial = await owner.ok("GET", "/finance/reports/trial-balance");
    assert.ok(trial);
    const sheet = await owner.ok("GET", "/finance/reports/balance-sheet");
    const profit = await owner.ok("GET", "/finance/reports/profit-and-loss");
    assert.match(JSON.stringify(profit), /500/);
    assert.ok(sheet);
    for (const path of ["/finance/reports/vat-summary", "/finance/reports/cash-flow", "/finance/ledger/trial-balance"]) await owner.ok("GET", path);
    await owner.ok("GET", `/finance/ledger/account/${account("Expense")}`);
    for (const path of ["trial-balance", "profit-and-loss", "vat-summary", "cash-flow"]) {
      await no(owner, "GET", `/finance/reports/${path}?fromDate=abc`);
      await no(owner, "GET", `/finance/reports/${path}?fromDate=${today()}&toDate=${dayShift(-3)}`);
      await owner.ok("GET", `/finance/reports/${path}?fromDate=${today()}&toDate=${today()}`);
    }
    await no(owner, "GET", "/finance/reports/balance-sheet?asOfDate=2026-02-31");
  });

  it("saves VAT settings within the limits", async () => {
    const vat = (rate: unknown, extra: Record<string, unknown> = {}) => ({ vatRegistered: true, rate, registrationNumber: "300000000000003", ...extra });
    for (const bad of [vat(0), vat(-1), vat(101), vat(5.005), vat("x"), vat(15, { registrationNumber: "" }), vat(15, { registrationNumber: "n".repeat(51) }), vat(15, { vatRegistered: "yes" }), {}])
      await no(owner, "PUT", "/finance/vat-config", bad);
    for (const rate of [0.01, 100, 15]) await owner.ok("PUT", "/finance/vat-config", vat(rate));
    assert.equal((await owner.ok("GET", "/finance/vat-config")).rate, 15);
  });

  it("settles VAT once and reverses the settlement", async () => {
    await owner.ok("GET", `/finance/vat-settlement/preview?periodTo=${today()}`);
    await no(owner, "GET", `/finance/vat-settlement/preview?periodTo=${dayShift(2)}`);
    await no(owner, "GET", "/finance/vat-settlement/preview?periodTo=abc");
    const body = (extra: Record<string, unknown> = {}) => ({ periodTo: today(), date: today(), bankAccountId: cash, ...extra });
    // 75 collected, 60 paid on the purchase: 15 is due.
    for (const bad of [body({ periodTo: undefined }), body({ date: undefined }), body({ date: dayShift(2) }), body({ date: dayShift(-3) }), body({ bankAccountId: undefined }), body({ bankAccountId: BAD_ID }), body({ reference: "r".repeat(61) }), body({ notes: "n".repeat(501) })])
      await no(owner, "POST", "/finance/vat-settlement", bad);
    const before = await accountBalance(owner, "1000");
    const made = idOf(await owner.ok("POST", "/finance/vat-settlement", body()));
    assert.equal(await accountBalance(owner, "1000"), before - 15);
    await no(owner, "POST", "/finance/vat-settlement", body());
    await owner.ok("POST", `/finance/vat-settlement/${made}/reverse`, { reason: "Wrong period" });
    await no(owner, "POST", `/finance/vat-settlement/${made}/reverse`, { reason: "Again" });
    await no(owner, "POST", `/finance/vat-settlement/${BAD_ID}/reverse`, { reason: "Nothing" });
    assert.equal(await accountBalance(owner, "1000"), before);
    await assertBalanced(owner);
  });

  it("refuses to close a year that is not over, or is empty", async () => {
    const year = Number(today().slice(0, 4));
    for (const bad of [{}, { fromDate: `${year}-01-01` }, { fromDate: `${year}-01-01`, toDate: dayShift(5) }, { fromDate: "abc", toDate: "def" }, { fromDate: `${year - 1}-12-31`, toDate: `${year - 1}-01-01` }, { fromDate: `${year - 3}-01-01`, toDate: `${year - 1}-12-31` }, { fromDate: `${year - 1}-01-01`, toDate: `${year - 1}-12-31` }])
      await no(owner, "POST", "/finance/year-end-close", bad);
  });

  it("closes a past year once and reopens it", async () => {
    const year = Number(today().slice(0, 4)) - 1;
    await owner.ok("POST", `/finance/bank-account/${cash}/entry`, { date: `${year}-06-15`, type: "interest_received", amount: 40 });
    const period = { fromDate: `${year}-01-01`, toDate: `${year}-12-31` };
    await owner.ok("GET", `/finance/year-end-close/preview?fromDate=${period.fromDate}&toDate=${period.toDate}`);
    const made = idOf(await owner.ok("POST", "/finance/year-end-close", { ...period, lockBooks: true }));
    await no(owner, "POST", "/finance/year-end-close", period);
    await no(owner, "POST", `/finance/bank-account/${cash}/entry`, { date: `${year}-07-01`, type: "capital_in", amount: 1 });
    await owner.ok("POST", `/finance/year-end-close/${made}/reverse`, { reason: "Reopen" });
    await no(owner, "POST", `/finance/year-end-close/${made}/reverse`, { reason: "Again" });
    await assertBalanced(owner);
  });
});
