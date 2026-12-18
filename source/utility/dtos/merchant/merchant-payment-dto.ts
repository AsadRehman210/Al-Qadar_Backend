export interface merchantPaymentDto {
  id: string;
  merchantId?: string | null;
  amount?: number | null;
  currency?: string | null;
  method?: string | null;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  reference?: string | null;
  notes?: string | null;
  recordedBy?: string | null;
  adminId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
