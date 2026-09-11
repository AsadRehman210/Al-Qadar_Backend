/**
 * Supplier + customer opening-balance payment math (no DB).
 * Run: npx ts-node scripts/test-opening-balance-payments.ts
 */
import { money, computeSupplierBalance, sumOpeningPayments } from "../source/utility/helper/supplier-balance";
import { computeCustomerBalance } from "../source/utility/helper/customer-balance";

type Case = { name: string; run: () => void };

const assertEq = (actual: unknown, expected: unknown, label: string) => {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

const remainingOpening = (opening: number, history: { amount?: number }[]) =>
  money(opening) - sumOpeningPayments(history);

const tryPayOpening = (opening: number, history: { amount?: number }[], amount: number) => {
  const rem = remainingOpening(opening, history);
  const pay = money(amount);
  if (!pay || pay > rem) return "exceeds_balance";
  return "success";
};

const cases: Case[] = [
  {
    name: "TC1: remaining opening after partial payment",
    run: () => {
      const history = [{ amount: 400 }, { amount: 100 }];
      assertEq(sumOpeningPayments(history), 500, "paid");
      assertEq(remainingOpening(1500, history), 1000, "remaining");
      assertEq(
        computeSupplierBalance(1500, [], new Map(), 500),
        1000,
        "supplier balance due"
      );
      assertEq(
        computeCustomerBalance(1500, [], new Map(), 500),
        1000,
        "customer balance due"
      );
    },
  },
  {
    name: "TC2: cannot pay more than remaining opening",
    run: () => {
      assertEq(tryPayOpening(1000, [{ amount: 600 }], 500), "exceeds_balance", "overpay");
      assertEq(tryPayOpening(1000, [{ amount: 600 }], 400), "success", "exact remaining");
      assertEq(tryPayOpening(1000, [], 0), "exceeds_balance", "zero amount");
    },
  },
  {
    name: "TC3: balance math includes opening payments with invoices",
    run: () => {
      const invId = "inv1";
      const invoices = [
        {
          _id: invId,
          total: 2000,
          paymentHistory: [{ amount: 500 }],
          refundHistory: [],
        },
      ];
      const emptyAdj = new Map<string, number>();
      // 800 OB - 200 OB paid + 2000 - 500 = 2100
      assertEq(computeSupplierBalance(800, invoices, emptyAdj, 200), 2100, "supplier");
      assertEq(computeCustomerBalance(800, invoices, emptyAdj, 200), 2100, "customer");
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
console.log(`\nAll ${cases.length} opening-payment cases passed.`);
