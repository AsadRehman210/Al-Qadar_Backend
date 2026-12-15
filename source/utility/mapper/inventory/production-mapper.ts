import { productionOrderDto } from "../../dtos/inventory/production-dto";
import { IProductionOrderModel } from "../../../model/inventory/production-model";
import { formatDateOnly } from "../../helper/date-only";
import { mapAudit } from "../../helper/audit";

const populated = (value: unknown, nameField: string): { id: string | null; name: string | null } => {
  const doc = value as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return { id: value ? String(value) : null, name: null };
  if (!(nameField in doc)) return { id: String(value), name: null };
  return { id: doc._id ? String(doc._id) : null, name: (doc[nameField] as string) || null };
};

const mapDbToDto = (dbModel: IProductionOrderModel): productionOrderDto => {
  const output = populated(dbModel.outputVariantId, "variantName");
  const warehouse = populated(dbModel.warehouseId, "name");
  const outputWarehouse = populated(dbModel.outputWarehouseId || dbModel.warehouseId, "name");
  const lot = populated(dbModel.quarantineLotId, "lotNumber");
  const fallbackRawWh = warehouse.id;
  const fallbackOutWh = outputWarehouse.id;

  const rawLines = (dbModel.rawLines || []).map((line: any) => {
    const v = populated(line.variantId, "variantName");
    const wh = populated(line.warehouseId || fallbackRawWh, "name");
    return {
      variantId: v.id || "",
      variantName: v.name,
      sku: line.variantId?.sku || null,
      warehouseId: wh.id || fallbackRawWh || "",
      warehouseName: wh.name || warehouse.name,
      quantity: line.quantity,
      costPrice: line.costPrice ?? line.variantId?.costPrice ?? null,
    };
  });

  let outputLines = (dbModel.outputLines || []).map((line: any) => {
    const wh = populated(line.warehouseId, "name");
    return {
      warehouseId: wh.id || "",
      warehouseName: wh.name,
      quantity: line.quantity,
      expiryDate: formatDateOnly(line.expiryDate),
      batchId: line.batchId ? String(line.batchId) : null,
    };
  });

  // Legacy orders stored a single header output warehouse — surface as one line.
  if (!outputLines.length && (fallbackOutWh || dbModel.outputQuantity)) {
    outputLines = [
      {
        warehouseId: fallbackOutWh || "",
        warehouseName: outputWarehouse.name,
        quantity: Number(dbModel.actualOutputQuantity ?? dbModel.outputQuantity) || 0,
        expiryDate: formatDateOnly(dbModel.outputExpiryDate),
        batchId: dbModel.outputBatchId ? String(dbModel.outputBatchId) : null,
      },
    ];
  }

  return {
    id: dbModel._id ? String(dbModel._id) : "",
    orderNumber: dbModel.orderNumber || null,
    status: dbModel.status || null,
    reversalReason: dbModel.reversalReason || null,
    // User date: new docs use completedDate; legacy used scheduledDate.
    // finishedAt: new docs; legacy stamped the finish time into completedDate while scheduledDate held the form date.
    completedDate: formatDateOnly((dbModel as any).scheduledDate ?? dbModel.completedDate),
    finishedAt: formatDateOnly(
      (dbModel as any).finishedAt ??
        ((dbModel as any).scheduledDate && dbModel.completedDate ? dbModel.completedDate : null)
    ),
    outputVariantId: output.id,
    outputVariantName: output.name,
    outputQuantity: dbModel.outputQuantity ?? 0,
    actualOutputQuantity: dbModel.actualOutputQuantity ?? null,
    warehouseId: warehouse.id,
    warehouseName: warehouse.name,
    outputWarehouseId: outputWarehouse.id,
    outputWarehouseName: outputWarehouse.name,
    outputExpiryDate: formatDateOnly(dbModel.outputExpiryDate),
    outputBatchNo: dbModel.outputBatchNo || null,
    outputBatchId: dbModel.outputBatchId ? String(dbModel.outputBatchId) : null,
    notes: dbModel.notes || null,
    rawLines,
    outputLines,
    otherCostLines: (dbModel.otherCostLines || []).map((l) => ({ label: l.label, amount: l.amount })),
    consumedBatches: (dbModel.consumedBatches || []).map((line: any) => {
      const v = populated(line.variantId, "variantName");
      const wh = populated(line.warehouseId || fallbackRawWh, "name");
      return {
        variantId: v.id || "",
        variantName: v.name,
        sku: line.variantId?.sku || null,
        warehouseId: wh.id,
        warehouseName: wh.name,
        batchId: line.batchId ? String(line.batchId) : "",
        qty: line.qty,
        unitCost: line.unitCost ?? null,
        expiryDate: formatDateOnly(line.expiryDate),
      };
    }),
    quarantineLotId: lot.id,
    quarantineLotNumber: lot.name,
    quarantineQty: dbModel.quarantineQty ?? null,
    quarantineCostPrice: dbModel.quarantineCostPrice ?? null,
    totalRawCost: dbModel.totalRawCost ?? null,
    totalOtherCost: dbModel.totalOtherCost ?? null,
    totalCost: dbModel.totalCost ?? null,
    unitCost: dbModel.unitCost ?? null,
    adminId: dbModel.adminId ? String(dbModel.adminId) : null,
    merchantId: dbModel.merchantId ? String(dbModel.merchantId) : null,
    ...mapAudit(dbModel),
    createdAt: dbModel.createdAt || null,
    updatedAt: dbModel.updatedAt || null,
  };
};

const mapDbListToDtoList = (dbModels: IProductionOrderModel[]): productionOrderDto[] => {
  return dbModels.map(mapDbToDto);
};

export { mapDbToDto, mapDbListToDtoList };
