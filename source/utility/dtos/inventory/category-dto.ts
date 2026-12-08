export interface categoryDto {
  id: string;
  name?: string | null;
  description?: string | null;
  status?: string | null;
  productCount?: number | null;
  canDelete?: boolean;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
