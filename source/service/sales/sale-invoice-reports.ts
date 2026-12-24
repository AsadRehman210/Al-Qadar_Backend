import { splitOpenInvoices,registerOpenKind } from "../../utility/helper/open-balances";
import { getTenantCurrency } from "../account/account-service";
import { validateReportDate } from "../../utility/helper/input-guard";
import { SaleInvoiceModel,saleDateMatch } from "../../model/sales/sale-invoice-model";
import { listOpenAssetSaleReceivables } from "../asset/asset-sale-receivable";
import { asOfEnd,upTo } from "../../utility/helper/as-of";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { CustomerModel } from "../../model/sales/customer-model";
import { saleInvoiceDto } from "../../utility/dtos/sales/sale-invoice-dto";
import { mapDbToDto,mapDbListToDtoList } from "../../utility/mapper/sales/sale-invoice-mapper";
import { buildSearchCondition,buildExactFilters,buildRefSearch } from "../../utility/helper/list-query";
import { sumOpeningPayments } from "../../utility/helper/customer-balance";
import { toDateOnly,formatDateOnly } from "../../utility/helper/date-only";
import { POPULATE,applyReturnFigures,getCreditedAmounts,round2 } from "./sale-invoice-shared";

// most open invoices ever loaded for one request
const OPEN_ROWS_CAP = 50000;

// The "Collected Tax" module's own view — every Sale Invoice's output VAT
// (tax is recognized at creation, not a later status — see create() above),
// with the total across every matching invoice, not just the current page.
export const getCollectedTaxReport = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; customerId?: string; fromDate?: string; toDate?: string } = {}
): Promise<{ totalCount: number; totalTaxAmount: number; result: saleInvoiceDto[] }> => {
  // Output VAT by period, the same way the ledger books it: an invoice counts
  // on its invoice date; a cancellation and a credit note each count (as a
  // minus) on their own date — a later return never rewrites an earlier,
  // possibly already filed, period. The total therefore matches VAT Payable
  // movements in the VAT Summary for the same range.
  const start = options.fromDate ? toDateOnly(options.fromDate) : null;
  let end: Date | null = null;
  if (options.toDate) {
    end = toDateOnly(options.toDate);
    end.setUTCHours(23, 59, 59, 999);
  }
  const range: Record<string, unknown> = {};
  if (start) range.$gte = start;
  if (end) range.$lte = end;
  const hasRange = Object.keys(range).length > 0;

  const invoiceSearch = await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"], kind: "customer" }], "sale_invoice");
  const customerFilter = buildExactFilters(options as Record<string, unknown>, { customerId: "customerId" });

  // Invoices billed in the period. Old invoices cancelled before cancelledAt
  // existed never had a dated reversal row, so they stay out (as before).
  const billed = await SaleInvoiceModel.find({
    ...filter,
    ...customerFilter,
    taxAmount: { $gt: 0 },
    $and: [
      saleDateMatch(start, end),
      { $or: [{ deliveryStatus: { $ne: "Cancelled" } }, { cancelledAt: { $ne: null } }] },
      invoiceSearch,
    ].filter((c) => Object.keys(c).length),
  })
    .populate("customerId", "name")
    .lean();

  const cancelled = await SaleInvoiceModel.find({
    ...filter,
    ...customerFilter,
    ...invoiceSearch,
    taxAmount: { $gt: 0 },
    deliveryStatus: "Cancelled",
    cancelledAt: hasRange ? range : { $ne: null },
  })
    .populate("customerId", "name")
    .lean();

  const noteSearch = await buildRefSearch(options.search, ["cnNumber"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"] }]);
  const notes = await CreditNoteModel.find({
    ...filter,
    ...customerFilter,
    ...noteSearch,
    status: "Applied",
    taxAmount: { $gt: 0 },
    ...(hasRange ? { date: range } : {}),
  })
    .populate("customerId", "name")
    .populate("originalInvoiceId", "invoiceNumber")
    .lean();

  const customerName = (c: any) => (c && typeof c === "object" ? c.name || null : null);
  const customerIdOf = (c: any) => (c && typeof c === "object" ? String(c._id) : c ? String(c) : null);
  const rows: saleInvoiceDto[] = [
    ...billed.map((inv) => {
      const dto = mapDbToDto(inv);
      dto.source = "invoice";
      return dto;
    }),
    ...cancelled.map(
      (inv) =>
        ({
          id: `cancel-${inv._id}`,
          invoiceNumber: inv.invoiceNumber || null,
          customerId: customerIdOf(inv.customerId),
          customerName: customerName(inv.customerId),
          date: formatDateOnly(inv.cancelledAt),
          subtotal: -round2(inv.subtotal || 0),
          taxAmount: -round2(inv.taxAmount || 0),
          total: -round2(inv.total || 0),
          currency: inv.currency || null,
          source: "cancellation",
        }) as saleInvoiceDto
    ),
    ...notes.map(
      (n: any) =>
        ({
          id: `cn-${n._id}`,
          invoiceNumber: n.cnNumber || null,
          originalInvoiceNumber: n.originalInvoiceId?.invoiceNumber || null,
          customerId: customerIdOf(n.customerId),
          customerName: customerName(n.customerId),
          date: formatDateOnly(n.date),
          subtotal: -round2(n.subtotal || 0),
          taxAmount: -round2(n.taxAmount || 0),
          total: -round2(n.total || 0),
          currency: n.currency || null,
          source: "credit_note",
        }) as saleInvoiceDto
    ),
  ].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  const startIndex = (page - 1) * limit;
  return {
    totalCount: rows.length,
    totalTaxAmount: round2(rows.reduce((sum, r) => sum + (Number(r.taxAmount) || 0), 0)),
    result: rows.slice(startIndex, startIndex + limit),
  };
};

// The real Accounts Receivable view — every Sale Invoice actually still
// owed on (balanceDue > 0) or owing a refund back (refundDue > 0), plus any
// uncollected customer opening balance — not a separate manually-entered
// "Customer Invoice" record type. Filtering happens after the return-figures
// pass since balanceDue/refundDue only exist once credits are factored in.
export const getReceivables = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; customerId?: string; asOf?: string } = {}
): Promise<{ totalCount: number; totalBalanceDue: number; totalRefundDue: number; result: saleInvoiceDto[] }> => {
  // "As of": what was owed at the end of that day — invoices dated later are
  // left out, and payments, refunds and credit notes dated later are not yet
  // counted. (A cancelled invoice stays out: its cancellation date is not kept.)
  const cutoff = asOfEnd(validateReportDate(options.asOf, "As of date"));
  const asOfView = (dto: saleInvoiceDto) => {
    if (!cutoff) return dto;
    dto.paymentHistory = upTo(dto.paymentHistory, cutoff);
    dto.refundHistory = upTo(dto.refundHistory, cutoff);
    return dto;
  };
  const query = {
    ...filter,
    deliveryStatus: { $ne: "Cancelled" },
    ...(cutoff ? { $and: [saleDateMatch(null, cutoff)] } : {}),
    ...(await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "CustomerModel", path: "../../model/sales/customer-model", fields: ["name", "phone"], on: ["customerId"], kind: "customer" }], "sale_invoice")),
    ...buildExactFilters(options as Record<string, unknown>, { customerId: "customerId" }),
  };

  // No populate here: only the rows of the requested page are populated
  // (below) — populating every invoice of the tenant made this slow.
  // Line items aren't needed to work out what's owed — leaving them out
  // keeps this all-invoices read light.
  // Without an "as of" date the database does the heavy lifting (see
  // open-balances.ts): only credited invoices + the newest open page rows are
  // loaded, the rest is totalled in the database.
  const startIndexForSplit = (page - 1) * limit;
  const SALE_OPEN_SUMMARY = { kind: "sale" as const, baseMatch: { deliveryStatus: { $ne: "Cancelled" } } };
  registerOpenKind(
    { invoiceModel: SaleInvoiceModel, noteModel: CreditNoteModel, sortDate: { $ifNull: ["$invoiceDate", "$createdAt"] } },
    SALE_OPEN_SUMMARY
  );
  const split = cutoff
    ? null
    : await splitOpenInvoices({
        invoiceModel: SaleInvoiceModel,
        noteModel: CreditNoteModel,
        scope: filter,
        query,
        sortDate: { $ifNull: ["$invoiceDate", "$createdAt"] },
        topN: Math.min(OPEN_ROWS_CAP, startIndexForSplit + limit),
        summary: options.search || options.customerId ? undefined : SALE_OPEN_SUMMARY,
      });
  const data = split
    ? await SaleInvoiceModel.find({
        $or: [
          { ...query, _id: { $in: split.creditedIds } },
          { _id: { $in: split.aTopIds } },
        ],
      } as any)
        .select("-products")
        .sort({ createdAt: -1 })
        .lean()
    : await SaleInvoiceModel.find(query as any).select("-products").sort({ createdAt: -1 }).lean();
  const aIds = new Set(split ? split.aTopIds : []);

  const mapped = mapDbListToDtoList(data);
  const creditedByInvoice = await getCreditedAmounts(mapped.map((r) => r.id), cutoff);
  for (const dto of mapped) {
    applyReturnFigures(asOfView(dto), creditedByInvoice.get(dto.id) || 0);
    dto.source = "invoice";
  }

  const open = mapped.filter((d) => (d.balanceDue || 0) > 0 || (d.refundDue || 0) > 0);

  const customerQuery: Record<string, unknown> = {
    ...filter,
    openingBalance: { $gt: 0 },
    ...buildExactFilters(options as Record<string, unknown>, { customerId: "_id" }),
  };
  if (options.search) {
    Object.assign(customerQuery, buildSearchCondition(options.search, ["name", "phone"]));
  }
  const customers = await CustomerModel.find(customerQuery)
    .select("name openingBalance openingBalanceDate openingPaymentHistory createdAt adminId merchantId")
    .lean();

  // One lookup per tenant, not one per opening-balance row.
  const currencyCache = new Map<string, string>();
  const currencyFor = async (adminId: unknown, merchantId: unknown): Promise<string> => {
    const key = `${adminId || ""}|${merchantId || ""}`;
    if (!currencyCache.has(key)) {
      currencyCache.set(key, await getTenantCurrency({ adminId: adminId ? String(adminId) : null, merchantId: merchantId ? String(merchantId) : null }));
    }
    return currencyCache.get(key) as string;
  };

  const openingRows: saleInvoiceDto[] = [];
  for (const c of customers) {
    const openedOn = (c).openingBalanceDate || c.createdAt;
    if (cutoff && openedOn && new Date(openedOn).getTime() > cutoff.getTime()) continue;
    const remaining = round2((Number(c.openingBalance) || 0) - sumOpeningPayments(upTo(c.openingPaymentHistory, cutoff)));
    if (remaining <= 0) continue;
    if (options.customerId && String(c._id) !== String(options.customerId)) continue;
    openingRows.push({
      id: `opening-${c._id}`,
      invoiceNumber: "Opening balance",
      customerId: String(c._id),
      customerName: c.name || null,
      date: formatDateOnly((c).openingBalanceDate || c.createdAt),
      balanceDue: remaining,
      refundDue: 0,
      currency: await currencyFor(c.adminId, c.merchantId),
      source: "opening",
      total: remaining,
      paymentStatus: "Pending",
    });
  }

  // Assets sold on credit are receivables too (cleared from the asset's page).
  const assetSaleRows = (await listOpenAssetSaleReceivables(filter, options, cutoff)) as saleInvoiceDto[];

  // Newest first — latest receivable (invoice, asset sale or opening balance) on top.
  const merged = [...openingRows, ...open, ...assetSaleRows].sort((a, b) => {
    const ad = a.date || "";
    const bd = b.date || "";
    return String(bd).localeCompare(String(ad));
  });

  // Rows the database already totalled (aIds) are not summed twice.
  const counted = merged.filter((d) => !aIds.has(d.id as string));
  const totalBalanceDue = round2(counted.reduce((sum, d) => sum + (d.balanceDue || 0), 0) + (split?.aBalanceDue || 0));
  const totalRefundDue = round2(counted.reduce((sum, d) => sum + (d.refundDue || 0), 0) + (split?.aRefundDue || 0));
  const totalCountAll = counted.length + (split?.aCount || 0);

  const startIndex = (page - 1) * limit;
  const pageRows = merged.slice(startIndex, startIndex + limit);
  // Populate (party / warehouse names…) just this page's invoices.
  const pageInvoiceIds = pageRows.filter((r) => r.source === "invoice").map((r) => r.id);
  const populatedById = new Map<string, ReturnType<typeof mapDbToDto>>();
  if (pageInvoiceIds.length) {
    let cursor = SaleInvoiceModel.find({ _id: { $in: pageInvoiceIds } });
    for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
    for (const doc of await cursor.lean()) {
      const dto = mapDbToDto(doc);
      applyReturnFigures(asOfView(dto), creditedByInvoice.get(dto.id) || 0);
      dto.source = "invoice";
      populatedById.set(dto.id, dto);
    }
  }
  const result = pageRows.map((r) => (r.source === "invoice" && r.id ? populatedById.get(r.id) || r : r));

  return { totalCount: split ? totalCountAll : merged.length, totalBalanceDue, totalRefundDue, result };
};
