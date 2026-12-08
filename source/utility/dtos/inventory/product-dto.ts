export interface productDto {
  id: string;
  productName?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  productType?: string | null;
  status?: string | null;
  totalStock?: number | null;
  variantCount?: number | null;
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
