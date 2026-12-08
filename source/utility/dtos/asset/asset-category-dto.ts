export interface assetCategoryDto {
  id: string;
  code?: string | null;
  name?: string | null;
  description?: string | null;
  status?: string | null;
  defaultDepreciationMethod?: string | null;
  defaultUsefulLifeYears?: number | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
