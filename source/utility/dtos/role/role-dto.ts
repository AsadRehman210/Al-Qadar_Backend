export interface roleDto {
  id: string;
  role_name?: string | null;
  permissions: string[];
  ownDataOnly: boolean;
  status?: string | null;
  userCount?: number | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
