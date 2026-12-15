export interface specialPaymentLineDto {
  employeeId?: string | null;
  amount?: number | null;
  taxAmount?: number | null;
  netAmount?: number | null;
  paymentStatus?: string | null;
}

export interface specialPaymentDto {
  id: string;
  title?: string | null;
  typeId?: string | null;
  typeName?: string | null;
  target?: string | null;
  departmentId?: string | null;
  departmentName?: string | null;
  employeeId?: string | null;
  customEmployeeIds?: string[];
  employees?: specialPaymentLineDto[];
  totalAmount?: number | null;
  totalTax?: number | null;
  totalNet?: number | null;
  period?: string | null;
  taxMode?: string | null;
  taxPercent?: number | null;
  status?: string | null;
  notes?: string | null;
  approvedBy?: string | null;
  approvedOn?: Date | null;
  paidOn?: Date | null;
  reversedOn?: Date | null;
  reversalReason?: string | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
