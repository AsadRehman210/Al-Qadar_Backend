import { adminPaymentDto } from "../../dtos/admin/admin-payment-dto";
import { IAdminPaymentModel } from "../../../model/admin/admin-payment-model";
import { mapAudit } from "../../helper/audit";

const mapDbToDto = (dbModel: IAdminPaymentModel): adminPaymentDto => {
  return {
    id: dbModel._id ? String(dbModel._id) : "",
    adminId: dbModel.adminId ? String(dbModel.adminId) : null,
    amount: dbModel.amount ?? null,
    currency: dbModel.currency || null,
    method: dbModel.method || null,
    periodStart: dbModel.periodStart || null,
    periodEnd: dbModel.periodEnd || null,
    reference: dbModel.reference || null,
    notes: dbModel.notes || null,
    recordedBy: dbModel.recordedBy ? String(dbModel.recordedBy) : null,
    ...mapAudit(dbModel),
    createdAt: dbModel.createdAt || null,
    updatedAt: dbModel.updatedAt || null,
  };
};

const mapDbListToDtoList = (dbModels: IAdminPaymentModel[]): adminPaymentDto[] => {
  return dbModels.map(mapDbToDto);
};

export { mapDbToDto, mapDbListToDtoList };
