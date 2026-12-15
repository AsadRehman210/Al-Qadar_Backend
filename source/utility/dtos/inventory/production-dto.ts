export interface productionRawLineDto {
  variantId: string;
  variantName?: string | null;
  sku?: string | null;
  warehouseId: string;
  warehouseName?: string | null;
  quantity: number;
  costPrice?: number | null;
}

export interface productionOutputLineDto {
  warehouseId: string;
  warehouseName?: string | null;
  quantity: number;
  expiryDate?: string | null;
  batchId?: string | null;
}

export interface productionOtherCostLineDto {
  label: string;
  amount: number;
}

export interface productionConsumedBatchDto {
  variantId: string;
  variantName?: string | null;
  sku?: string | null;
  warehouseId?: string | null;
  warehouseName?: string | null;
  batchId: string;
  qty: number;
  unitCost?: number | null;
  expiryDate?: string | null;
}

export interface productionOrderDto {
  id: string;
  orderNumber?: string | null;
  status?: string | null;
  reversalReason?: string | null;
  completedDate?: string | null;
  finishedAt?: string | null;
  outputVariantId?: string | null;
  outputVariantName?: string | null;
  outputQuantity?: number | null;
  actualOutputQuantity?: number | null;
  warehouseId?: string | null;
  warehouseName?: string | null;
  outputWarehouseId?: string | null;
  outputWarehouseName?: string | null;
  outputExpiryDate?: string | null;
  outputBatchNo?: string | null;
  outputBatchId?: string | null;
  notes?: string | null;
  rawLines?: productionRawLineDto[];
  outputLines?: productionOutputLineDto[];
  otherCostLines?: productionOtherCostLineDto[];
  consumedBatches?: productionConsumedBatchDto[];
  quarantineLotId?: string | null;
  quarantineLotNumber?: string | null;
  quarantineQty?: number | null;
  quarantineCostPrice?: number | null;
  totalRawCost?: number | null;
  totalOtherCost?: number | null;
  totalCost?: number | null;
  unitCost?: number | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
