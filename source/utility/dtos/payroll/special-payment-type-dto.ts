export interface specialPaymentTypeDto {
  id: string;
  name?: string | null;
  description?: string | null;
  icon?: string | null;
  amountMode?: string | null;
  amountValue?: number | null;
  taxMode?: string | null;
  taxPercent?: number | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
