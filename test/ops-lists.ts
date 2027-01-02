// Every Operations and Finance list: pages, search, filters, bad input and
// other companies' data.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Client, idOf, newTenant, Reply, rowsOf, today } from "./helpers/api";
import { dayShift, OpsData, seedOps } from "./helpers/ops";

type Rows = any[];
type Filter = [query: string, keeps: (row: any) => boolean];
interface List {
  path: string;
  // "paged" lists honour page and limit; the others answer everything at once.
  search?: (row: any) => string;
  // Also searchable by the customer or supplier name, as the box on screen says.
  nameSearch?: "Customer" | "Supplier";
  filters?: (d: OpsData) => Filter[];
  dates?: boolean;
  unpaged?: boolean;
}

const ref = (value: any): string => String(value?.id || value?._id || value || "");
const day = (value: any): string => String(value || "").slice(0, 10);
const between = (field: string): Filter => [
  `fromDate=${dayShift(-1)}&toDate=${today()}`,
  (row) => day(row[field]) >= dayShift(-1) && day(row[field]) <= today(),
];

const LISTS: List[] = [
  { path: "/sales/customer", search: (r) => r.name, filters: () => [["status=Active", (r) => r.status === "Active"], ["status=Inactive", (r) => r.status === "Inactive"]] },
  { path: "/purchase/supplier", search: (r) => r.name, filters: () => [["status=Active", (r) => r.status === "Active"]] },
  {
    path: "/sales/sale-invoice", search: (r) => r.invoiceNumber, dates: true,
    filters: (d) => [
      [`customerId=${d.shops[0].customerId}`, (r) => ref(r.customerId) === d.shops[0].customerId],
      ["deliveryStatus=Delivered", (r) => r.deliveryStatus === "Delivered"],
      ["deliveryStatus=Pending", (r) => r.deliveryStatus === "Pending"],
      ["paymentStatus=Partial", (r) => r.paymentStatus === "Partial"],
      between("date"),
    ],
  },
  { path: "/sales/sale-invoice/receivables", search: (r) => r.invoiceNumber, filters: (d) => [[`customerId=${d.shops[0].customerId}`, (r) => ref(r.customerId) === d.shops[0].customerId]] },
  { path: "/sales/sale-invoice/collected-tax-report", search: (r) => r.invoiceNumber, dates: true, filters: (d) => [[`customerId=${d.shops[0].customerId}`, (r) => !r.customerId || ref(r.customerId) === d.shops[0].customerId]] },
  {
    path: "/sales/quotation", search: (r) => r.quotationNumber,
    filters: (d) => [
      [`customerId=${d.shops[0].customerId}`, (r) => ref(r.customerId) === d.shops[0].customerId],
      ["status=Draft", (r) => r.status === "Draft"],
      ["status=Sent", (r) => r.status === "Sent"],
    ],
  },
  {
    path: "/sales/credit-note", search: (r) => r.creditNoteNumber, nameSearch: "Customer",
    filters: (d) => [
      [`customerId=${d.shops[0].customerId}`, (r) => ref(r.customerId) === d.shops[0].customerId],
      ["status=Draft", (r) => r.status === "Draft"],
      ["status=Applied", (r) => r.status === "Applied"],
    ],
  },
  {
    path: "/purchase/purchase-invoice", search: (r) => r.invoiceNumber, dates: true,
    filters: (d) => [
      [`supplierId=${d.shops[0].supplierId}`, (r) => ref(r.supplierId) === d.shops[0].supplierId],
      ["status=Draft", (r) => r.status === "Draft"],
      ["status=Received", (r) => r.status === "Received"],
      ["paymentStatus=Partial", (r) => r.paymentStatus === "Partial"],
      between("date"),
    ],
  },
  { path: "/purchase/purchase-invoice/payables", search: (r) => r.invoiceNumber, filters: (d) => [[`supplierId=${d.shops[0].supplierId}`, (r) => ref(r.supplierId) === d.shops[0].supplierId]] },
  { path: "/purchase/purchase-invoice/recoverable-tax-report", search: (r) => r.invoiceNumber, dates: true },
  {
    path: "/purchase/debit-note", search: (r) => r.debitNoteNumber, nameSearch: "Supplier",
    filters: (d) => [
      [`supplierId=${d.shops[0].supplierId}`, (r) => ref(r.supplierId) === d.shops[0].supplierId],
      ["status=Draft", (r) => r.status === "Draft"],
      ["status=Approved", (r) => r.status === "Approved"],
    ],
  },
  { path: "/inventory/category", search: (r) => r.name, filters: () => [["status=Active", (r) => r.status === "Active"]] },
  { path: "/inventory/product", search: (r) => r.productName, filters: () => [["status=Active", (r) => r.status === "Active"]] },
  { path: "/inventory/variant", search: (r) => r.sku },
  { path: "/inventory/stock-batch" },
  { path: "/inventory/production", filters: () => [["status=Draft", (r) => r.status === "Draft"], ["status=Completed", (r) => r.status === "Completed"]] },
  { path: "/inventory/quarantine-lot", filters: () => [["status=Open", (r) => r.status === "Open"]] },
  { path: "/warehouse/warehouse", search: (r) => r.name, filters: () => [["status=Active", (r) => r.status === "Active"]] },
  {
    path: "/inventory/stock", search: (r) => r.sku,
    filters: (d) => [[`warehouseId=${d.shops[0].warehouseId}`, () => true], [`variantId=${d.shops[0].variantId}`, (r) => ref(r.variantId || r.id) === d.shops[0].variantId]],
  },
  { path: "/inventory/stock/adjustment-history", dates: true },
  {
    path: "/warehouse/stock-transfer",
    filters: (d) => [
      ["status=Pending", (r) => r.status === "Pending"],
      ["status=Completed", (r) => r.status === "Completed"],
      [`fromWarehouseId=${d.shops[0].warehouseId}`, (r) => ref(r.fromWarehouseId) === d.shops[0].warehouseId],
      [`toWarehouseId=${d.second}`, (r) => ref(r.toWarehouseId) === d.second],
    ],
  },
  {
    path: "/warehouse/stock-issue",
    filters: (d) => [
      ["issueType=Damage", (r) => r.issueType === "Damage"],
      ["status=Reversed", (r) => r.status === "Reversed"],
      [`warehouseId=${d.shops[0].warehouseId}`, (r) => ref(r.warehouseId) === d.shops[0].warehouseId],
    ],
  },
  { path: "/asset-category", search: (r) => r.name },
  {
    path: "/asset", search: (r) => r.name,
    filters: (d) => [
      [`categoryId=${d.categoryIds[0]}`, (r) => ref(r.categoryId) === d.categoryIds[0]],
      ["status=In use", (r) => r.status === "In use"],
      [`assignedToId=${d.employeeId}`, (r) => ref(r.assignedToId) === d.employeeId],
      ["location=Room 1", (r) => r.location === "Room 1"],
      ["unassignedOnly=true", (r) => !ref(r.assignedToId)],
    ],
  },
  { path: "/asset-purchase", search: (r) => r.purchaseNumber, filters: (d) => [[`supplierId=${d.shops[0].supplierId}`, (r) => ref(r.supplierId) === d.shops[0].supplierId], ["status=Draft", (r) => r.status === "Draft"], ["status=Posted", (r) => r.status === "Posted"]] },
  { path: "/finance/bank-account", search: (r) => r.name, filters: () => [["status=Active", (r) => r.status === "Active"]] },
  { path: "/finance/bank-statement-line", filters: (d) => [[`bankAccountId=${idOf(d.cash)}`, (r) => ref(r.bankAccountId) === idOf(d.cash)], ["matched=false", (r) => !r.matchedLedgerLineId], ["matched=true", (r) => !!r.matchedLedgerLineId]] },
  { path: "/finance/reconciliation-session", filters: (d) => [[`bankAccountId=${idOf(d.cash)}`, (r) => ref(r.bankAccountId) === idOf(d.cash)]] },
  { path: "/finance/business-expense", search: (r) => r.category, dates: true, filters: () => [between("date")] },
  { path: "/finance/income-entry", search: (r) => r.source, dates: true, filters: () => [between("date")] },
  { path: "/finance/journal", search: (r) => r.entryNumber, dates: true, filters: () => [["status=Posted", (r) => r.status === "Posted"], between("date")] },
  { path: "/finance/ledger", dates: true, filters: (d) => [["source=manual", (r) => r.source === "manual"], [`accountId=${d.expenseAcc}`, (r) => ref(r.accountId) === d.expenseAcc], between("date")] },
  { path: "/finance/chart-of-account", search: (r) => r.name, filters: () => [["type=Expense", (r) => r.type === "Expense"], ["type=Asset", (r) => r.type === "Asset"], ["rootOnly=true", (r) => !r.parentId]] },
  { path: "/finance/vat-settlement" },
  { path: "/finance/year-end-close" },
];

// What must never reach a user: a crash dressed up as a reply.
const assertHandled = (reply: Reply, url: string): void => {
  const text = `${reply.message} ${reply.error_message || ""}`;
  assert.doesNotMatch(text, /unexpected|something went wrong|cast to|is not a function|cannot read|regular expression|MongoServerError/i, `${url} → ${text}`);
};

describe("lists: pagination, search and filters", () => {
  let owner: Client;
  let stranger: Client;
  let data: OpsData;

  before(async () => {
    owner = await newTenant();
    data = await seedOps(owner);
    stranger = await newTenant();
  });

  const url = (path: string, query: string) => `${path}${query ? `?${encodeURI(query)}` : ""}`;
  const fetchList = async (path: string, query: string): Promise<{ reply: any; rows: Rows }> => {
    const reply: any = await owner.send("GET", url(path, query));
    assertHandled(reply, url(path, query));
    if (!reply.success) assert.match(String(reply.message), /no record/i, `${url(path, query)} → ${reply.message}`);
    return { reply, rows: reply.success ? rowsOf(reply.result) : [] };
  };
  const key = (row: any) => JSON.stringify(row.id || row._id || row);

  for (const list of LISTS) {
    describe(list.path, () => {
      it("pages through every row exactly once", async () => {
        const all = await fetchList(list.path, "limit=100");
        assert.ok(all.rows.length || /vat-settlement|year-end/.test(list.path), "the list is empty, so nothing is proved");
        const total = all.reply.total_records;
        if (total === undefined) return; // answers everything at once
        assert.equal(total, all.rows.length, "total_records differs from the rows sent");
        const seen: string[] = [];
        const pages = Math.ceil(total / 2);
        for (let page = 1; page <= pages; page++) {
          const { reply, rows } = await fetchList(list.path, `page=${page}&limit=2`);
          assert.equal(rows.length, page < pages ? 2 : total - 2 * (pages - 1), `page ${page} has the wrong size`);
          assert.equal(reply.total_records, total);
          assert.equal(reply.total_pages, pages);
          seen.push(...rows.map(key));
        }
        assert.equal(new Set(seen).size, total, "a row is repeated or missing across pages");
        assert.equal((await fetchList(list.path, `page=${pages + 1}&limit=2`)).rows.length, 0);
      });

      it("copes with page and limit values that make no sense", async () => {
        for (const query of ["page=0", "page=-1", "page=abc", "page=1.5", "limit=0", "limit=-5", "limit=abc", "limit=100000", "page=999999999&limit=100"]) {
          const reply = await owner.send("GET", url(list.path, query));
          assertHandled(reply, url(list.path, query));
        }
      });

      if (list.search) {
        it("finds a row by search and nothing for gibberish", async () => {
          const row = (await fetchList(list.path, "limit=100")).rows.find((r) => list.search!(r));
          if (!row) return;
          const term = list.search!(row);
          const found = await fetchList(list.path, `search=${term}&limit=100`);
          assert.ok(found.rows.some((r) => key(r) === key(row)), `search "${term}" lost its own row`);
          assert.equal((await fetchList(list.path, "search=zzzqqq-nothing")).rows.length, 0);
          for (const odd of ["(", "[", ".*", "+", "a".repeat(500)]) assert.equal((await fetchList(list.path, `search=${encodeURIComponent(odd)}`)).rows.length, 0, `search "${odd.slice(0, 10)}" matched rows`);
        });
      }

      if (list.nameSearch) {
        it("finds rows by the ${list.nameSearch} name", async () => {
          const found = await fetchList(list.path, `search=${list.nameSearch}&limit=100`);
          const all = await fetchList(list.path, "limit=100");
          assert.ok(all.rows.length > 0);
          assert.equal(found.rows.length, all.rows.length);
        });
      }

      if (list.filters) {
        it("applies each filter to every row it returns", async () => {
          for (const [query, keeps] of list.filters!(data)) {
            const { rows } = await fetchList(list.path, `${query}&limit=100`);
            const wrong = rows.filter((r) => !keeps(r));
            assert.equal(wrong.length, 0, `${query} returned ${wrong.length} row(s) that do not match: ${String(JSON.stringify(wrong[0])).slice(0, 300)}`);
            const everything = (await fetchList(list.path, "limit=100")).rows.filter(keeps);
            if (!/^warehouseId|^unassigned/.test(query)) assert.equal(rows.length, everything.length, `${query} left out matching rows: got ${rows.length} of ${everything.length}; missing ${String(JSON.stringify(everything.filter((e) => !rows.some((r) => key(r) === key(e)))[0])).slice(0, 300)}; got first ${String(JSON.stringify(rows[0])).slice(0, 300)}`);
          }
        });
        it("copes with filter values that do not exist", async () => {
          for (const [query] of list.filters!(data)) {
            const name = query.split("=")[0];
            for (const bad of ["nonsense", "000000000000000000000000"]) {
              const reply = await owner.send("GET", url(list.path, `${name}=${bad}`));
              assertHandled(reply, url(list.path, `${name}=${bad}`));
            }
          }
        });
      }

      if (list.dates) {
        it("refuses junk and backwards dates", async () => {
          for (const query of [`fromDate=abc`, `toDate=2026-13-45`, `fromDate=${today()}&toDate=${dayShift(-5)}`]) {
            const reply = await owner.send("GET", url(list.path, query));
            assertHandled(reply, url(list.path, query));
            assert.ok(!reply.success || !rowsOf(reply.result).length, `${query} still returned rows`);
          }
        });
      }

      it("shows another company none of these rows", async () => {
        const mine = new Set((await fetchList(list.path, "limit=100")).rows.filter((r) => r.id || r._id).map(key));
        const theirs = await stranger.send("GET", url(list.path, "limit=100"));
        const leaked = theirs.success ? rowsOf(theirs.result).filter((r) => mine.has(key(r))) : [];
        assert.equal(leaked.length, 0);
      });
    });
  }
});
