import { categoryDto } from "../../dtos/inventory/category-dto";
import { ICategoryModel } from "../../../model/inventory/category-model";
import { mapAudit } from "../../helper/audit";

const mapDbToDto = (
  dbModel: ICategoryModel,
  extras?: { productCount?: number; canDelete?: boolean }
): categoryDto => {
  return {
    id: dbModel._id ? String(dbModel._id) : "",
    name: dbModel.name || null,
    description: dbModel.description || null,
    status: dbModel.status || null,
    productCount: extras?.productCount ?? null,
    canDelete: extras?.canDelete,
    adminId: dbModel.adminId ? String(dbModel.adminId) : null,
    merchantId: dbModel.merchantId ? String(dbModel.merchantId) : null,
    ...mapAudit(dbModel),
    createdAt: dbModel.createdAt || null,
    updatedAt: dbModel.updatedAt || null,
  };
};

const mapDbListToDtoList = (
  dbModels: ICategoryModel[],
  extrasById?: Map<string, { productCount?: number; canDelete?: boolean }>
): categoryDto[] => {
  return dbModels.map((m) => mapDbToDto(m, extrasById?.get(String(m._id))));
};

export { mapDbToDto, mapDbListToDtoList };
