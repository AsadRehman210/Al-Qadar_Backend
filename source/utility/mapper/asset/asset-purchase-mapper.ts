import { assetPurchaseDto } from "../../dtos/asset/asset-purchase-dto";
import { IAssetPurchaseModel } from "../../../model/asset/asset-purchase-model";
import { formatDateOnly } from "../../helper/date-only";
import { mapAudit } from "../../helper/audit";

const paidOf = (dbModel: IAssetPurchaseModel): number =>
  (dbModel.paymentHistory || []).filter((p: any) => !p.reversedAt).reduce((sum, p) => sum + (p.amount || 0), 0);

const mapDbToDto = (dbModel: IAssetPurchaseModel): assetPurchaseDto => {
  const paidAmount = Math.round(paidOf(dbModel) * 100) / 100;
  const total = dbModel.total || 0;
  return {
    id: String(dbModel._id),
    purchaseNumber: dbModel.purchaseNumber || null,
    supplierId: dbModel.supplierId ? String((dbModel.supplierId as any)._id || dbModel.supplierId) : null,
    supplierName: (dbModel.supplierId as any)?.name || null,
    date: formatDateOnly(dbModel.date),
    lines: (dbModel.lines || []).map((line) => ({
      name: line.name || null,
      categoryId: line.categoryId ? String((line.categoryId as any)._id || line.categoryId) : null,
      categoryName: (line.categoryId as any)?.name || null,
      qty: line.qty ?? 0,
      price: line.price ?? 0,
      taxPercent: line.taxPercent ?? null,
      taxAmount: line.taxAmount ?? 0,
      unitCost: line.unitCost ?? 0,
      serialNumber: line.serialNumber || null,
      location: line.location || null,
      usefulLifeYears: line.usefulLifeYears ?? null,
    })),
    subtotal: dbModel.subtotal ?? 0,
    taxPercent: dbModel.taxPercent ?? 0,
    taxAmount: dbModel.taxAmount ?? 0,
    taxRecoverable: dbModel.taxRecoverable ?? true,
    total,
    status: dbModel.status || null,
    posted: dbModel.posted === true,
    paymentStatus: dbModel.paymentStatus || null,
    paymentHistory: (dbModel.paymentHistory || []).map((p: any) => ({
      id: p._id ? String(p._id) : undefined,
      journalEntryId: p.journalEntryId ? String(p.journalEntryId) : null,
      reversedAt: p.reversedAt || null,
      reverseReason: p.reverseReason || null,
      reverseJournalEntryId: p.reverseJournalEntryId ? String(p.reverseJournalEntryId) : null,
      date: formatDateOnly(p.date),
      amount: p.amount ?? 0,
      method: p.method || null,
      reference: p.reference || null,
      bankAccountId: p.bankAccountId
        ? String((p.bankAccountId as any)._id || p.bankAccountId)
        : null,
      bankAccountName: (p.bankAccountId as any)?.name || null,
    })),
    paidAmount,
    balanceDue: dbModel.status === "Voided" ? 0 : Math.round((total - paidAmount) * 100) / 100,
    voidedAt: (dbModel as any).voidedAt || null,
    voidReason: (dbModel as any).voidReason || null,
    initialPaidAmount: dbModel.initialPaidAmount ?? null,
    initialBankAccountId: dbModel.initialBankAccountId
      ? String((dbModel.initialBankAccountId as any)._id || dbModel.initialBankAccountId)
      : null,
    initialPaymentMethod: dbModel.initialPaymentMethod || null,
    initialPaymentDate: formatDateOnly(dbModel.initialPaymentDate),
    initialPaymentReference: dbModel.initialPaymentReference || null,
    notes: dbModel.notes || null,
    currency: dbModel.currency || "SAR",
    journalEntryId: dbModel.journalEntryId ? String(dbModel.journalEntryId) : null,
    ...mapAudit(dbModel),
    createdAt: dbModel.createdAt || null,
    updatedAt: dbModel.updatedAt || null,
  };
};

const mapDbListToDtoList = (dbModels: IAssetPurchaseModel[]): assetPurchaseDto[] =>
  dbModels.map(mapDbToDto);

export { mapDbToDto, mapDbListToDtoList };
