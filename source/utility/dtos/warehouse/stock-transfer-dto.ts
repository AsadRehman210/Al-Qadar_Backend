export interface stockTransferItemDto {
  variantId: string;
  variantName?: string | null;
  sku?: string | null;
  batchId?: string | null;
  batchNo?: string | null;
  expiryDate?: Date | string | null;
  qty: number;
}

export interface stockTransferDto {
  id: string;
  transferNo?: string | null;
  fromWarehouseId?: string | null;
  fromWarehouseName?: string | null;
  toWarehouseId?: string | null;
  toWarehouseName?: string | null;
  date?: Date | null;
  status?: string | null;
  approvedBy?: string | null;
  notes?: string | null;
  items?: stockTransferItemDto[];
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
