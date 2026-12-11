import { appraisalDto } from "../../dtos/performance/appraisal-dto";
import { IAppraisalModel } from "../../../model/performance/appraisal-model";
import { mapAudit } from "../../helper/audit";

const resolveId = (value: unknown): string | null => {
  if (value == null) return null;
  if (typeof value === "object" && value !== null && "_id" in value) {
    return String((value as { _id: unknown })._id);
  }
  return String(value);
};

const mapDbToDto = (dbModel: IAppraisalModel): appraisalDto => ({
  id: dbModel._id ? String(dbModel._id) : "",
  appraisalNo: dbModel.appraisalNo || null,
  employeeId: resolveId(dbModel.employeeId),
  employeeName: dbModel.employeeName || null,
  reviewerId: resolveId(dbModel.reviewerId),
  reviewerName: dbModel.reviewerName || null,
  department: dbModel.department || null,
  cycle: dbModel.cycle || null,
  year: dbModel.year ?? null,
  period: dbModel.period || null,
  selfComment: dbModel.selfComment || null,
  managerComment: dbModel.managerComment || null,
  hrComment: dbModel.hrComment || null,
  status: dbModel.status || null,
  kpis: dbModel.kpis || [],
  overallRating: dbModel.overallRating ?? null,
  salaryRevision: dbModel.salaryRevision
    ? {
        percent: dbModel.salaryRevision.percent ?? null,
        oldBasic: dbModel.salaryRevision.oldBasic ?? null,
        newBasic: dbModel.salaryRevision.newBasic ?? null,
        effectiveFrom: dbModel.salaryRevision.effectiveFrom ?? null,
      }
    : null,
  submittedAt: dbModel.submittedAt || null,
  reviewStartedAt: dbModel.reviewStartedAt || null,
  finalizedAt: dbModel.finalizedAt || null,
  adminId: dbModel.adminId ? String(dbModel.adminId) : null,
  merchantId: dbModel.merchantId ? String(dbModel.merchantId) : null,
  ...mapAudit(dbModel),
  createdAt: dbModel.createdAt || null,
  updatedAt: dbModel.updatedAt || null,
});

const mapDbListToDtoList = (dbModels: IAppraisalModel[]): appraisalDto[] =>
  dbModels.map(mapDbToDto);

export { mapDbToDto, mapDbListToDtoList };
