import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, rowsOf, today } from "./helpers/api";
import { accountBalance, assertBalanced } from "./helpers/books";

describe("expenses, income and journals", () => {
  let owner: Client;
  let cashBook: string;
  let account: (code: string) => string;

  before(async () => {
    owner = await newTenant();
    const banks = rowsOf(await owner.ok("GET", "/finance/bank-account"));
    cashBook = idOf(banks.find((b: any) => b.type === "Cash"));
    const chart = rowsOf(await owner.ok("GET", "/finance/chart-of-account?limit=100"));
    account = (type) => idOf(chart.find((a: any) => a.type === type && a.parentId === null && /^(5[1-9]|4[1-9])/.test(a.code)));
  });

  const expense = (amount: number) => ({
    date: today(),
    category: "Office",
    amount,
    bankAccountId: cashBook,
    expenseAccountId: account("Expense"),
  });

  it("takes an expense out of cash and puts it back when voided, only once", async () => {
    const posted = await owner.ok("POST", "/finance/business-expense", expense(250));
    assert.equal(await accountBalance(owner, "1000"), 9750);
    await owner.ok("POST", `/finance/business-expense/${idOf(posted)}/void`, { reason: "Entered by mistake" });
    assert.equal(await accountBalance(owner, "1000"), 10000);
    const again = await owner.send("POST", `/finance/business-expense/${idOf(posted)}/void`, { reason: "Again" });
    assert.equal(again.success, false);
    assert.equal(await accountBalance(owner, "1000"), 10000);
    await assertBalanced(owner);
  });

  it("adds income to cash", async () => {
    await owner.ok("POST", "/finance/income-entry", {
      date: today(),
      source: "Service fee",
      amount: 400,
      bankAccountId: cashBook,
      revenueAccountId: account("Revenue"),
    });
    assert.equal(await accountBalance(owner, "1000"), 10400);
    await assertBalanced(owner);
  });

  it("refuses an expense larger than the cash held, and amounts that are not money", async () => {
    await owner.refused("POST", "/finance/business-expense", expense(10400.01), /balance|insufficient|enough|overdraw/i);
    for (const amount of [0, -5, 1.005]) {
      const reply = await owner.send("POST", "/finance/business-expense", expense(amount));
      assert.equal(reply.success, false, `amount ${amount} was accepted`);
    }
    assert.equal(await accountBalance(owner, "1000"), 10400);
  });

  it("does not accept a journal entry typed by hand", async () => {
    await owner.refused("POST", "/finance/journal", { date: today(), description: "x", lines: [] }, /not allowed/i);
  });
});
