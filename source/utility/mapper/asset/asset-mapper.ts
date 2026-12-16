import {
  assetDto,
  assignmentHistoryDto,
  maintenanceRecordDto,
  insuranceDto,
  disposalDto,
  locationHistoryDto,
  assetDocumentDto,
  valuationHistoryDto,
  assetPaymentDto,
} from "../../dtos/asset/asset-dto";
import { IAssetModel } from "../../../model/asset/asset-model";
import { mapAudit } from "../../helper/audit";
import { formatDateOnly } from "../../helper/date-only";

const populatedField = <T extends Record<string, unknown>>(value: unknown): T | null => {
  return value && typeof value === "object" && "_id" in (value as Record<string, unknown>) ? (value as T) : null;
};

const employeeFullName = (emp: { first_name?: string; last_name?: string } | null): string | null => {
  if (!emp) return null;
  return [emp.first_name, emp.last_name].filter(Boolean).join(" ") || null;
};

const mapDbToDto = (dbModel: IAssetModel): assetDto => {
  const category = populatedField<{ _id: unknown; code?: string; name?: string }>(dbModel.categoryId);
  const assignedTo = populatedField<{ _id: unknown; first_name?: string; last_name?: string }>(dbModel.assignedToId);

  const assignmentHistory: assignmentHistoryDto[] = (dbModel.assignmentHistory || []).map((h: any) => {
    const emp = populatedField<{ _id: unknown; first_name?: string; last_name?: string }>(h.employeeId);
    return {
      id: h._id ? String(h._id) : "",
      employeeId: emp ? String(emp._id) : h.employeeId ? String(h.employeeId) : null,
      employeeName: employeeFullName(emp),
      assignedDate: h.assignedDate || null,
      returnDate: h.returnDate || null,
      notes: h.notes || null,
      assignedBy: h.assignedBy ? String(h.assignedBy) : null,
    };
  });

  const maintenanceHistory: maintenanceRecordDto[] = (dbModel.maintenanceHistory || []).map((m: any) => ({
    id: m._id ? String(m._id) : "",
    date: m.date || null,
    type: m.type || null,
    description: m.description || null,
    cost: m.cost || 0,
    vendor: m.vendor || null,
    status: m.status || null,
    nextMaintenanceDate: m.nextMaintenanceDate || null,
    bankAccountId: m.bankAccountId ? String(m.bankAccountId) : null,
    journalEntryId: m.journalEntryId ? String(m.journalEntryId) : null,
  }));

  const insurance: insuranceDto | null = dbModel.insurance
    ? {
        policyNo: dbModel.insurance.policyNo || null,
        provider: dbModel.insurance.provider || null,
        startDate: dbModel.insurance.startDate || null,
        expiryDate: dbModel.insurance.expiryDate || null,
        premiumAmount: dbModel.insurance.premiumAmount || 0,
        coverageAmount: dbModel.insurance.coverageAmount || 0,
        notes: dbModel.insurance.notes || null,
      }
    : null;

  const disposal: disposalDto | null = dbModel.disposal
    ? {
        date: dbModel.disposal.date || null,
        method: dbModel.disposal.method || null,
        salePrice: dbModel.disposal.salePrice || 0,
        taxPercent: dbModel.disposal.taxPercent ?? null,
        taxAmount: dbModel.disposal.taxAmount ?? null,
        reason: dbModel.disposal.reason || null,
        approvedBy: dbModel.disposal.approvedBy ? String(dbModel.disposal.approvedBy) : null,
        journalEntryId: dbModel.disposal.journalEntryId ? String(dbModel.disposal.journalEntryId) : null,
        customerId: (dbModel.disposal as any).customerId ? String((dbModel.disposal as any).customerId) : null,
        receivable: Number((dbModel.disposal as any).receivable) || 0,
        receivedAmount: ((dbModel.disposal as any).receipts || []).reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0),
        balanceDue:
          Math.round(
            ((Number((dbModel.disposal as any).receivable) || 0) -
              ((dbModel.disposal as any).receipts || []).reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0)) *
              100
          ) / 100,
        receipts: ((dbModel.disposal as any).receipts || []).map((r: any) => ({
          id: r._id ? String(r._id) : undefined,
          date: r.date ? new Date(r.date).toISOString().slice(0, 10) : null,
          amount: Number(r.amount) || 0,
          method: r.method || null,
          reference: r.reference || null,
          bankAccountId: r.bankAccountId ? String(r.bankAccountId) : null,
        })),
      }
    : null;

  const locationHistory: locationHistoryDto[] = (dbModel.locationHistory || []).map((l: any) => ({
    id: l._id ? String(l._id) : "",
    location: l.location || null,
    date: l.date || null,
    notes: l.notes || null,
    movedBy: l.movedBy ? String(l.movedBy) : null,
  }));

  const valuationHistory: valuationHistoryDto[] = (dbModel.valuationHistory || []).map((v: any) => ({
    id: v._id ? String(v._id) : "",
    type: v.type || null,
    amount: v.amount || 0,
    date: v.date || null,
    bookValueBefore: v.bookValueBefore ?? null,
    bookValueAfter: v.bookValueAfter ?? null,
    notes: v.notes || null,
    journalEntryId: v.journalEntryId ? String(v.journalEntryId) : null,
    createdBy: v.createdBy ? String(v.createdBy) : null,
  }));

  const documents: assetDocumentDto[] = (dbModel.documents || []).map((d: any) => ({
    id: d._id ? String(d._id) : "",
    name: d.name || null,
    docType: d.docType || null,
    uploadedAt: d.uploadedAt || null,
    uploadedBy: d.uploadedBy ? String(d.uploadedBy) : null,
    url: d.url || null,
  }));

  return {
    id: dbModel._id ? String(dbModel._id) : "",
    assetTag: dbModel.assetTag || null,
    name: dbModel.name || null,
    categoryId: category ? String(category._id) : dbModel.categoryId ? String(dbModel.categoryId) : null,
    categoryName: category?.name || null,
    serialNumber: dbModel.serialNumber || null,
    location: dbModel.location || null,
    purchaseDate: dbModel.purchaseDate || null,
    purchaseCost: dbModel.purchaseCost || 0,
    warrantyUntil: dbModel.warrantyUntil || null,
    currentValue: dbModel.currentValue || 0,
    currency: dbModel.currency || null,
    status: dbModel.status || null,
    notes: dbModel.notes || null,
    depreciationMethod: dbModel.depreciationMethod || null,
    usefulLifeYears: dbModel.usefulLifeYears || 0,
    salvageValue: dbModel.salvageValue || 0,
    assignedToId: assignedTo ? String(assignedTo._id) : dbModel.assignedToId ? String(dbModel.assignedToId) : null,
    assignedToName: employeeFullName(assignedTo),
    assignedDate: dbModel.assignedDate || null,
    assignmentHistory,
    maintenanceHistory,
    voidedAt: dbModel.voidedAt || null,
    voidReason: dbModel.voidReason || null,
    insurance,
    disposal,
    locationHistory,
    documents,
    acquisitionType: dbModel.acquisitionType || null,
    acquisitionJournalEntryId: dbModel.acquisitionJournalEntryId ? String(dbModel.acquisitionJournalEntryId) : null,
    purchaseInvoiceId: dbModel.purchaseInvoiceId ? String(dbModel.purchaseInvoiceId) : null,
    assetPurchaseId: dbModel.assetPurchaseId ? String(dbModel.assetPurchaseId) : null,
    capitalizedAmount: dbModel.capitalizedAmount ?? dbModel.purchaseCost ?? 0,
    postedDepreciationAmount: dbModel.postedDepreciationAmount || 0,
    valuationHistory,
    lastDepreciationMonth: dbModel.lastDepreciationMonth || null,
    lastDepreciationThrough: formatDateOnly(dbModel.lastDepreciationThrough),
    ...mapPaymentFields(dbModel),
    adminId: dbModel.adminId ? String(dbModel.adminId) : null,
    merchantId: dbModel.merchantId ? String(dbModel.merchantId) : null,
    ...mapAudit(dbModel),
    createdAt: dbModel.createdAt || null,
    updatedAt: dbModel.updatedAt || null,
  };
};

const mapPaymentFields = (dbModel: IAssetModel) => {
  // Same rule as the service: only an asset that put an amount in Accounts
  // Payable has a balance to pay.
  const tracksPayment =
    dbModel.acquisitionType === "purchased" ||
    (dbModel.acquisitionType === "opening" && Boolean(dbModel.paymentStatus)) ||
    (dbModel.paymentHistory || []).length > 0;
  const payableBase = Math.round(
    ((dbModel.purchaseCost || dbModel.capitalizedAmount || dbModel.currentValue) || 0) * 100
  ) / 100;
  const paymentHistory: assetPaymentDto[] = (dbModel.paymentHistory || []).map((p: any) => ({
    id: p._id ? String(p._id) : undefined,
    date: formatDateOnly(p.date),
    amount: p.amount ?? 0,
    method: p.method || null,
    reference: p.reference || null,
    bankAccountId: p.bankAccountId
      ? String((p.bankAccountId as any)._id || p.bankAccountId)
      : null,
    bankAccountName: (p.bankAccountId as any)?.name || null,
    journalEntryId: p.journalEntryId ? String(p.journalEntryId) : null,
    reversedAt: p.reversedAt || null,
    reverseReason: p.reverseReason || null,
    reverseJournalEntryId: p.reverseJournalEntryId ? String(p.reverseJournalEntryId) : null,
  }));
  // A reversed payment stays listed but no longer counts as paid.
  const paidAmount = Math.round(paymentHistory.filter((p) => !p.reversedAt).reduce((s, p) => s + (p.amount || 0), 0) * 100) / 100;
  let paymentStatus = dbModel.paymentStatus || null;
  if (tracksPayment && !paymentStatus) {
    paymentStatus = paidAmount <= 0 ? "Pending" : paidAmount >= payableBase ? "Cleared" : "Partial";
  }
  return {
    paymentStatus,
    paymentHistory,
    paidAmount: tracksPayment ? paidAmount : null,
    balanceDue: tracksPayment ? Math.round((payableBase - paidAmount) * 100) / 100 : null,
  };
};

const mapDbListToDtoList = (dbModels: IAssetModel[]): assetDto[] => dbModels.map(mapDbToDto);

export { mapDbToDto, mapDbListToDtoList };
