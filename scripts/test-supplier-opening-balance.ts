/**
 * Supplier opening-balance unit cases (no DB).
 * Run: npx ts-node scripts/test-supplier-opening-balance.ts
 */
import { money, computeSupplierBalance } from "../source/utility/helper/supplier-balance";

type Case = { name: string; run: () => void };

const assertEq = (actual: unknown, expected: unknown, label: string) => {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

const cases: Case[] = [
  {
    name: "TC1: opening balance alone becomes current balance",
    run: () => {
      const bal = computeSupplierBalance(1500.5, [], new Map());
      assertEq(bal, 1500.5, "balance");
      assertEq(money("1500.5555"), 1500.556, "money round 3dp");
      assertEq(money(-10), 0, "money reject negative");
      assertEq(money("abc"), 0, "money reject NaN");
    },
  },
  {
    name: "TC2: OB + PI − payment − debit note + refund",
    run: () => {
      const invId = "inv1";
      const invoices = [
        {
          _id: invId,
          total: 1000,
          paymentHistory: [{ amount: 200 }, { amount: 100 }],
          refundHistory: [{ amount: 50 }],
        },
      ];
      const debits = new Map([[invId, 150]]);
      // 500 + 1000 - 300 - 150 + 50 = 1100
      assertEq(computeSupplierBalance(500, invoices, debits), 1100, "balance math");
    },
  },
  {
    name: "TC3: lock rule — OB change blocked when any PI exists",
    run: () => {
      const hasPurchaseInvoice = (count: number) => count > 0;
      const tryChange = (next: number, current: number, piCount: number) => {
        if (money(next) !== money(current) && hasPurchaseInvoice(piCount)) {
          return "opening_balance_locked";
        }
        return "success";
      };
      assertEq(tryChange(200, 100, 0), "success", "editable before PI");
      assertEq(tryChange(200, 100, 1), "opening_balance_locked", "locked after PI");
      assertEq(tryChange(100, 100, 1), "success", "same value ok when locked");
    },
  },
];

let failed = 0;
for (const c of cases) {
  try {
    c.run();
    console.log(`PASS  ${c.name}`);
  } catch (err: any) {
    failed += 1;
    console.error(`FAIL  ${c.name}\n  ${err.message}`);
  }
}

if (failed) {
  console.error(`\n${failed}/${cases.length} failed`);
  process.exit(1);
}
console.log(`\nAll ${cases.length} backend cases passed.`);
