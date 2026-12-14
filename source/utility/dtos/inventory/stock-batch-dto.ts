export interface stockBatchDto {
  id: string;
  variantId?: string | null;
  variantName?: string | null;
  sku?: string | null;
  warehouseId?: string | null;
  warehouseName?: string | null;
  batchNo?: string | null;
  qty?: number | null;
  remainingQty?: number | null;
  // Held by open (Pending / In Transit) sale invoices, and what's left free.
  reservedQty?: number | null;
  availableQty?: number | null;
  unitCost?: number | null;
  expiryDate?: string | null;
  receivedDate?: string | null;
  sourceType?: string | null;
  sourceRef?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
