import { splitOpenInvoices,registerOpenKind } from "../../utility/helper/open-balances";
import { BusinessExpenseModel } from "../../model/finance/business-expense-model";
import { getTenantCurrency } from "../account/account-service";
import { validateReportDate } from "../../utility/helper/input-guard";
import { PurchaseInvoiceModel } from "../../model/purchase/purchase-invoice-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { AssetPurchaseModel } from "../../model/asset/asset-purchase-model";
import { JournalEntryModel } from "../../model/finance/journal-entry-model";
import { SupplierModel } from "../../model/purchase/supplier-model";
import { purchaseInvoiceDto } from "../../utility/dtos/purchase/purchase-invoice-dto";
import { mapDbToDto,mapDbListToDtoList } from "../../utility/mapper/purchase/purchase-invoice-mapper";
import { buildSearchCondition,buildExactFilters,buildRefSearch } from "../../utility/helper/list-query";
import { sumOpeningPayments } from "../../utility/helper/supplier-balance";
import { toDateOnly,formatDateOnly } from "../../utility/helper/date-only";
import { asOfEnd,upTo } from "../../utility/helper/as-of";
import { listOpenPayables as listAssetPurchasePayables } from "../asset/asset-purchase-service";
import { POPULATE,applyReturnFigures,getDebitedAmounts,round2 } from "./purchase-invoice-shared";

// most open invoices ever loaded for one request
const OPEN_ROWS_CAP = 50000;

// Input VAT by period, the way the ledger books it: a purchase invoice counts
// on the day it was received (when VAT Receivable is debited), a debit note
// counts as a minus on its own date, business expenses on their date and
// asset purchases on their posting date. A later return never rewrites an
// earlier period, and the total matches VAT Receivable in the VAT Summary.
export const getRecoverableTaxReport = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; supplierId?: string; fromDate?: string; toDate?: string } = {}
): Promise<{ totalCount: number; totalTaxAmount: number; result: purchaseInvoiceDto[] }> => {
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
  const supplierFilter = buildExactFilters(options as Record<string, unknown>, { supplierId: "supplierId" });
  const supplierRef = [{ model: "SupplierModel", path: "../../model/purchase/supplier-model", fields: ["name", "phone"], on: ["supplierId"], kind: "supplier" as const }];

  const invoiceSearch = await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, supplierRef, "purchase_invoice");
  const invoices = await PurchaseInvoiceModel.find({
    ...filter,
    ...supplierFilter,
    status: "Received",
    taxRecoverable: { $ne: false },
    taxAmount: { $gt: 0 },
    $and: [
      hasRange ? { $or: [{ receivedDate: range }, { receivedDate: null, date: range }] } : {},
      invoiceSearch,
    ],
  })
    .populate("supplierId", "name")
    .lean();

  const noteSearch = await buildRefSearch(options.search, ["dnNumber"], filter, supplierRef);
  const notes = await DebitNoteModel.find({
    ...filter,
    ...supplierFilter,
    ...noteSearch,
    status: "Applied",
    taxAmount: { $gt: 0 },
    ...(hasRange ? { date: range } : {}),
  })
    .populate("supplierId", "name")
    .populate("originalInvoiceId", "invoiceNumber taxRecoverable")
    .lean();

  const partyName = (p: any) => (p && typeof p === "object" ? p.name || null : null);
  const partyId = (p: any) => (p && typeof p === "object" ? String(p._id) : p ? String(p) : null);

  const rows: purchaseInvoiceDto[] = [
    ...invoices.map((inv) => {
      const dto = mapDbToDto(inv);
      dto.date = formatDateOnly(inv.receivedDate || inv.date);
      dto.source = "invoice";
      return dto;
    }),
    // Only returns of recoverable-tax purchases credited VAT Receivable.
    ...notes
      .filter((n: any) => n.originalInvoiceId?.taxRecoverable !== false)
      .map(
        (n: any) =>
          ({
            id: `dn-${n._id}`,
            invoiceNumber: n.dnNumber || null,
            originalInvoiceNumber: n.originalInvoiceId?.invoiceNumber || null,
            supplierId: partyId(n.supplierId),
            supplierName: partyName(n.supplierId),
            date: formatDateOnly(n.date),
            subtotal: -round2(n.subtotal || 0),
            taxAmount: -round2(n.taxAmount || 0),
            total: -round2(n.total || 0),
            currency: n.currency || null,
            source: "debit_note",
          }) as purchaseInvoiceDto
      ),
  ];

  // Input VAT on business expenses and asset purchases goes to the same VAT
  // Receivable account, so it belongs here too. An expense has no supplier, so
  // one supplier's view leaves expenses out; asset purchases have one.
  if (!options.supplierId) {
    const expenseQuery: Record<string, unknown> = {
      ...filter,
      taxAmount: { $gt: 0 },
      status: { $ne: "Voided" },
      ...(hasRange ? { date: range } : {}),
      ...buildSearchCondition(options.search, ["category", "description"]),
    };
    for (const e of await BusinessExpenseModel.find(expenseQuery).lean()) {
      rows.push({
        id: `expense-${e._id}`,
        invoiceNumber: e.category || "Business expense",
        supplierName: e.description || null,
        date: formatDateOnly(e.date),
        subtotal: round2((e.amount || 0) - (e.taxAmount || 0)),
        taxAmount: round2(e.taxAmount || 0),
        total: round2(e.amount || 0),
        currency: e.currency || null,
        source: "expense",
      } as purchaseInvoiceDto);
    }
  }

  {
    const assetSearch = await buildRefSearch(options.search, ["purchaseNumber"], filter, supplierRef);
    const assets = await AssetPurchaseModel.find({
      ...filter,
      ...supplierFilter,
      ...assetSearch,
      posted: true,
      taxRecoverable: { $ne: false },
      taxAmount: { $gt: 0 },
      journalEntryId: { $ne: null },
    })
      .populate("supplierId", "name")
      .lean();
    if (assets.length) {
      // Dated by their posting journal — that is when VAT Receivable moved.
      const journals = await JournalEntryModel.find({ _id: { $in: assets.map((a) => a.journalEntryId) } } as any)
        .select("date")
        .lean();
      const journalDate = new Map(journals.map((j) => [String(j._id), j.date]));
      for (const a of assets as any[]) {
        const posted = journalDate.get(String(a.journalEntryId)) || a.date;
        if (start && posted < start) continue;
        if (end && posted > end) continue;
        rows.push({
          id: `asset-${a._id}`,
          invoiceNumber: a.purchaseNumber || "Asset purchase",
          supplierId: partyId(a.supplierId),
          supplierName: partyName(a.supplierId),
          date: formatDateOnly(posted),
          subtotal: round2(a.subtotal || 0),
          taxAmount: round2(a.taxAmount || 0),
          total: round2(a.total || 0),
          currency: a.currency || null,
          source: "asset_purchase",
        } as purchaseInvoiceDto);
      }
    }
  }

  rows.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  const startIndex = (page - 1) * limit;
  return {
    totalCount: rows.length,
    totalTaxAmount: round2(rows.reduce((sum, r) => sum + (Number(r.taxAmount) || 0), 0)),
    result: rows.slice(startIndex, startIndex + limit),
  };
};

// The real Accounts Payable view — every Purchase Invoice actually still
// owed to the supplier (balanceDue > 0) or owing a refund back from them
// (refundDue > 0), plus any unpaid supplier opening balance, computed fresh
// — not a separate manually-entered "Vendor Bill" record type. Mirrors Sale
// Invoice's own getReceivables exactly.
export const getPayables = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; supplierId?: string; asOf?: string } = {}
): Promise<{ totalCount: number; totalBalanceDue: number; totalRefundDue: number; result: purchaseInvoiceDto[] }> => {
  // "As of": what was owed at the end of that day — goods received later are
  // left out, and payments, refunds and debit notes dated later are not yet
  // counted. (Cancelled orders stay out: their cancellation date is not kept.)
  const cutoff = asOfEnd(validateReportDate(options.asOf, "As of date"));
  const asOfView = (dto: purchaseInvoiceDto) => {
    if (!cutoff) return dto;
    dto.paymentHistory = upTo(dto.paymentHistory, cutoff);
    dto.refundHistory = upTo(dto.refundHistory, cutoff);
    return dto;
  };
  const query = {
    ...filter,
    // A payable exists once goods are received. Unreceived orders owe nothing
    // yet; a cancelled one only shows while the supplier owes a refund.
    // ($and, so a search's own $or doesn't overwrite it)
    $and: [
      cutoff
        ? { stockApplied: true, status: { $ne: "Cancelled" } }
        : { $or: [{ stockApplied: true }, { status: "Cancelled" }] },
    ],
    ...(await buildRefSearch(options.search, ["invoiceNumber", "receiverName"], filter, [{ model: "SupplierModel", path: "../../model/purchase/supplier-model", fields: ["name", "phone"], on: ["supplierId"], kind: "supplier" }], "purchase_invoice")),
    ...buildExactFilters(options as Record<string, unknown>, { supplierId: "supplierId" }),
  };

  // No populate here: only the rows of the requested page are populated
  // (below) — populating every invoice of the tenant made this slow.
  // Line items aren't needed to work out what's owed — leaving them out
  // keeps this all-invoices read light.
  const startIndexForSplit = (page - 1) * limit;
  const PURCHASE_OPEN_SUMMARY = {
    kind: "purchase" as const,
    baseMatch: { $or: [{ stockApplied: true }, { status: "Cancelled" }] },
  };
  registerOpenKind(
    { invoiceModel: PurchaseInvoiceModel, noteModel: DebitNoteModel, sortDate: "$date", cancelledOwesNothing: true },
    PURCHASE_OPEN_SUMMARY
  );
  const split = cutoff
    ? null
    : await splitOpenInvoices({
        invoiceModel: PurchaseInvoiceModel,
        noteModel: DebitNoteModel,
        scope: filter,
        query,
        sortDate: "$date",
        cancelledOwesNothing: true,
        topN: Math.min(OPEN_ROWS_CAP, startIndexForSplit + limit),
        summary: options.search || options.supplierId ? undefined : PURCHASE_OPEN_SUMMARY,
      });
  const data = split
    ? await PurchaseInvoiceModel.find({
        $or: [
          { ...query, _id: { $in: split.creditedIds } },
          { _id: { $in: split.aTopIds } },
        ],
      } as any)
        .select("-products")
        .lean()
    : await PurchaseInvoiceModel.find(query as any).select("-products").sort({ date: -1 }).lean();
  const aIds = new Set(split ? split.aTopIds : []);

  const mapped = mapDbListToDtoList(data);
  const debitedByInvoice = await getDebitedAmounts(mapped.map((r) => r.id), cutoff);
  for (const dto of mapped) {
    applyReturnFigures(asOfView(dto), debitedByInvoice.get(dto.id) || 0);
    dto.source = "invoice";
    // The payable starts when the goods are received, not on the order date.
    dto.agingDate = dto.receivedDate || dto.date || null;
  }

  const open = mapped.filter((d) => !cutoff || !d.agingDate || new Date(d.agingDate).getTime() <= cutoff.getTime()).filter((d) => (d.balanceDue || 0) > 0 || (d.refundDue || 0) > 0);

  // Opening-balance AP that has no purchase invoice to hang on.
  const supplierQuery: Record<string, unknown> = {
    ...filter,
    openingBalance: { $gt: 0 },
    ...buildExactFilters(options as Record<string, unknown>, { supplierId: "_id" }),
  };
  if (options.search) {
    Object.assign(supplierQuery, buildSearchCondition(options.search, ["name", "phone"]));
  }
  // When search looks like an invoice number only, skip opening rows unless
  // the term also matches a supplier (handled by name/phone search above).
  // If search was only for invoiceNumber on PIs, still include opening when
  // supplier name matches OR when there is no search / supplierId filter.
  const suppliers = await SupplierModel.find(supplierQuery)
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

  const openingRows: purchaseInvoiceDto[] = [];
  for (const s of suppliers) {
    const openedOn = (s).openingBalanceDate || s.createdAt;
    if (cutoff && openedOn && new Date(openedOn).getTime() > cutoff.getTime()) continue;
    const remaining = round2((Number(s.openingBalance) || 0) - sumOpeningPayments(upTo(s.openingPaymentHistory, cutoff)));
    if (remaining <= 0) continue;
    if (options.supplierId && String(s._id) !== String(options.supplierId)) continue;
    openingRows.push({
      id: `opening-${s._id}`,
      invoiceNumber: "Opening balance",
      supplierId: String(s._id),
      supplierName: s.name || null,
      date: formatDateOnly((s).openingBalanceDate || s.createdAt),
      agingDate: formatDateOnly((s).openingBalanceDate || s.createdAt),
      balanceDue: remaining,
      refundDue: 0,
      currency: await currencyFor(s.adminId, s.merchantId),
      source: "opening",
      total: remaining,
      paymentStatus: "Pending",
    });
  }

  const assetRows = await listAssetPurchasePayables(filter, options);

  // Newest first — latest payable (invoice, asset purchase or opening) on top.
  const merged = [...openingRows, ...open, ...assetRows].sort((a, b) => {
    const ad = a.date || "";
    const bd = b.date || "";
    return String(bd).localeCompare(String(ad));
  });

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
    let cursor = PurchaseInvoiceModel.find({ _id: { $in: pageInvoiceIds } });
    for (const [field, select] of POPULATE) cursor = cursor.populate(field, select);
    for (const doc of await cursor.lean()) {
      const dto = mapDbToDto(doc);
      applyReturnFigures(asOfView(dto), debitedByInvoice.get(dto.id) || 0);
      dto.source = "invoice";
      dto.agingDate = dto.receivedDate || dto.date || null;
      populatedById.set(dto.id, dto);
    }
  }
  const result = pageRows.map((r) => (r.source === "invoice" && r.id ? populatedById.get(r.id) || r : r));

  return { totalCount: split ? totalCountAll : merged.length, totalBalanceDue, totalRefundDue, result };
};
