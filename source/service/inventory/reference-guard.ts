import { Model } from "mongoose";
import { SaleInvoiceModel } from "../../model/sales/sale-invoice-model";
import { QuotationModel } from "../../model/sales/quotation-model";
import { CreditNoteModel } from "../../model/sales/credit-note-model";
import { PurchaseInvoiceModel } from "../../model/purchase/purchase-invoice-model";
import { DebitNoteModel } from "../../model/purchase/debit-note-model";
import { ProductionOrderModel } from "../../model/inventory/production-model";
import { QuarantineLotModel } from "../../model/inventory/quarantine-lot-model";
import { StockBatchModel } from "../../model/inventory/stock-batch-model";
import { StockTransferModel } from "../../model/warehouse/stock-transfer-model";
import { StockIssueModel } from "../../model/warehouse/stock-issue-model";
import { StockAdjustmentModel } from "../../model/warehouse/stock-adjustment-model";
import { StockLevelModel } from "../../model/warehouse/stock-level-model";

type Check = { model: Model<any>; fields: string[]; label: string };

const firstUse = async (
  checks: Check[],
  id: string,
  filter: Record<string, unknown>
): Promise<string | null> => {
  // Sequential: may run inside a transaction, which cannot run parallel operations.
  for (const { model, fields, label } of checks) {
    const query = { ...filter, $or: fields.map((f) => ({ [f]: id })) };
    if (await model.exists(query)) return label;
  }
  return null;
};

/**
 * A variant named on any document (even a draft or a cancelled one) must stay,
 * or that document's lines lose their product. Returns the first document
 * type found, or null when the variant is free to delete.
 */
export const variantInUse = (id: string, filter: Record<string, unknown> = {}) =>
  firstUse(
    [
      { model: SaleInvoiceModel, fields: ["products.variantId"], label: "Sale Invoice" },
      { model: QuotationModel, fields: ["lines.variantId"], label: "Quotation" },
      { model: CreditNoteModel, fields: ["products.variantId"], label: "Credit Note" },
      { model: PurchaseInvoiceModel, fields: ["products.variantId"], label: "Purchase Invoice" },
      { model: DebitNoteModel, fields: ["products.variantId"], label: "Debit Note" },
      { model: ProductionOrderModel, fields: ["outputVariantId", "rawLines.variantId"], label: "Production Order" },
      { model: StockTransferModel, fields: ["items.variantId"], label: "Stock Transfer" },
      { model: StockIssueModel, fields: ["items.variantId"], label: "Stock Issue" },
      { model: StockAdjustmentModel, fields: ["variantId"], label: "Stock Adjustment" },
    ],
    id,
    filter
  );

/** Same for a warehouse: any stock, batch or document that names it keeps it. */
export const warehouseInUse = (id: string, filter: Record<string, unknown> = {}) =>
  firstUse(
    [
      { model: StockLevelModel, fields: ["warehouseId"], label: "Stock" },
      { model: StockBatchModel, fields: ["warehouseId"], label: "Stock Batch" },
      { model: QuarantineLotModel, fields: ["warehouseId"], label: "Quarantine Lot" },
      { model: SaleInvoiceModel, fields: ["warehouseId"], label: "Sale Invoice" },
      { model: QuotationModel, fields: ["warehouseId"], label: "Quotation" },
      { model: CreditNoteModel, fields: ["warehouseId"], label: "Credit Note" },
      { model: PurchaseInvoiceModel, fields: ["warehouseId"], label: "Purchase Invoice" },
      { model: DebitNoteModel, fields: ["warehouseId"], label: "Debit Note" },
      {
        model: ProductionOrderModel,
        fields: ["warehouseId", "outputWarehouseId", "rawLines.warehouseId", "outputLines.warehouseId"],
        label: "Production Order",
      },
      { model: StockTransferModel, fields: ["fromWarehouseId", "toWarehouseId"], label: "Stock Transfer" },
      { model: StockIssueModel, fields: ["warehouseId"], label: "Stock Issue" },
      { model: StockAdjustmentModel, fields: ["warehouseId"], label: "Stock Adjustment" },
    ],
    id,
    filter
  );
