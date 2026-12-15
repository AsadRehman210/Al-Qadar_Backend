import { stockIssueDto } from "../../dtos/warehouse/stock-issue-dto";
import { IStockIssueModel } from "../../../model/warehouse/stock-issue-model";
import { mapAudit } from "../../helper/audit";

const populated = (
  value: unknown,
  nameField: string
): { id: string | null; name: string | null; doc: Record<string, unknown> | null } => {
  const doc = value as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return { id: value ? String(value) : null, name: null, doc: null };
  if (!(nameField in doc) && !("_id" in doc)) return { id: String(value), name: null, doc: null };
  return {
    id: doc._id ? String(doc._id) : value ? String(value) : null,
    name: (doc[nameField] as string) || null,
    doc,
  };
};

const mapDbToDto = (dbModel: IStockIssueModel): stockIssueDto => {
  const warehouse = populated(dbModel.warehouseId, "name");
  return {
    id: dbModel._id ? String(dbModel._id) : "",
    issueNo: dbModel.issueNo || null,
    warehouseId: warehouse.id,
    warehouseName: warehouse.name,
    date: dbModel.date || null,
    issueType: dbModel.issueType || null,
    status: dbModel.status || "Issued",
    issuedTo: dbModel.issuedTo || null,
    reference: dbModel.reference || null,
    notes: dbModel.notes || null,
    issuedBy: dbModel.issuedBy ? String(dbModel.issuedBy) : null,
    reversedAt: dbModel.reversedAt || null,
    reversalReason: dbModel.reversalReason || null,
    reversedBy: dbModel.reversedBy ? String(dbModel.reversedBy) : null,
    items: (dbModel.items || []).map((item: any) => {
      const v = populated(item.variantId, "variantName");
      const b = populated(item.batchId, "batchNo");
      return {
        variantId: v.id || "",
        variantName: v.name,
        sku: (v.doc?.sku as string) || null,
        batchId: b.id,
        batchNo: b.name || (b.doc?.batchNo as string) || null,
        expiryDate: (b.doc?.expiryDate as Date) || null,
        qty: item.qty,
      };
    }),
    ...mapAudit(dbModel),
    createdAt: dbModel.createdAt || null,
  };
};

const mapDbListToDtoList = (dbModels: IStockIssueModel[]): stockIssueDto[] => {
  return dbModels.map(mapDbToDto);
};

export { mapDbToDto, mapDbListToDtoList };
