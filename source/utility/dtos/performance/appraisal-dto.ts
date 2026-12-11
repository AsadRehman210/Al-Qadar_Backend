import { AppraisalStatus, IKpiItem } from "../../../model/performance/appraisal-model";

export interface appraisalDto {
  id: string;
  appraisalNo?: string | null;
  employeeId?: string | null;
  employeeName?: string | null;
  reviewerId?: string | null;
  reviewerName?: string | null;
  department?: string | null;
  cycle?: string | null;
  year?: number | null;
  period?: string | null;
  selfComment?: string | null;
  managerComment?: string | null;
  hrComment?: string | null;
  status?: AppraisalStatus | null;
  kpis?: IKpiItem[] | null;
  overallRating?: number | null;
  salaryRevision?: { percent: number | null; oldBasic: number | null; newBasic: number | null; effectiveFrom: Date | null } | null;
  submittedAt?: Date | null;
  reviewStartedAt?: Date | null;
  finalizedAt?: Date | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
