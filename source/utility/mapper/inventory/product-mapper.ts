import { productDto } from "../../dtos/inventory/product-dto";
import { IProductModel } from "../../../model/inventory/product-model";
import { mapAudit } from "../../helper/audit";

const populatedCategory = (value: unknown): { id: string | null; name: string | null } => {
  const doc = value as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return { id: value ? String(value) : null, name: null };
  if (!("name" in doc)) return { id: String(value), name: null };
  return { id: doc._id ? String(doc._id) : null, name: (doc.name as string) || null };
};

interface StockInfo {
  totalStock: number;
  variantCount: number;
  canDelete?: boolean;
}

const mapDbToDto = (dbModel: IProductModel, stockInfo?: StockInfo): productDto => {
  const category = populatedCategory(dbModel.categoryId);
  const variantCount = stockInfo?.variantCount ?? null;
  return {
    id: dbModel._id ? String(dbModel._id) : "",
    productName: dbModel.productName || null,
    categoryId: category.id,
    categoryName: category.name,
    productType: dbModel.productType || null,
    status: dbModel.status || null,
    totalStock: stockInfo?.totalStock ?? null,
    variantCount,
    canDelete: stockInfo?.canDelete ?? (variantCount === null ? undefined : variantCount === 0),
    adminId: dbModel.adminId ? String(dbModel.adminId) : null,
    merchantId: dbModel.merchantId ? String(dbModel.merchantId) : null,
    ...mapAudit(dbModel),
    createdAt: dbModel.createdAt || null,
    updatedAt: dbModel.updatedAt || null,
  };
};

// stockByProductId: optional Map<productId, StockInfo> — see product-service.getAll.
const mapDbListToDtoList = (
  dbModels: IProductModel[],
  stockByProductId?: Map<string, StockInfo>
): productDto[] => {
  return dbModels.map((m) => mapDbToDto(m, stockByProductId?.get(String(m._id))));
};

export { mapDbToDto, mapDbListToDtoList };
