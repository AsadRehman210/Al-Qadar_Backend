export interface pfAccountDto {
  id: string;
  employeeId?: string | null;
  employeeName?: string | null;
  employeeCode?: string | null;
  pfAccountNo?: string | null;
  currentBalance?: number | null;
  // What can be withdrawn today: the balance less any unvested employer share.
  withdrawableBalance?: number | null;
  totalEmployeeContrib?: number | null;
  totalEmployerContrib?: number | null;
  totalWithdrawn?: number | null;
  totalInterest?: number | null;
  status?: string | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
