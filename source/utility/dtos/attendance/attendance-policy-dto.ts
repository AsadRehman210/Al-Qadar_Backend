import { IAttendancePolicyRules, IPolicyChange } from "../../../model/attendance/attendance-policy-model";

export interface attendancePolicyDto {
  id: string;
  name?: string | null;
  implementedDate?: Date | null;
  endDate?: Date | null;
  salaryCalculationDays?: number | null;
  notes?: string | null;
  rules?: IAttendancePolicyRules | null;
  changeLog?: IPolicyChange[];
  groupId?: string | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
