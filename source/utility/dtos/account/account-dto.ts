import { AccountRole, AccountStatus } from "../../helper/constants/enum";

// Letterhead / branding for the tenant Account (Admin or Merchant), never
// the logged-in sub-user. Set on login and GET /auth/me.
export interface tenantDto {
  id: string;
  companyName?: string | null;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  country?: string | null;
  // ISO 3166 code of `country` (e.g. "SA"), null when unknown — the default
  // country of every phone picker in this tenant.
  countryCode?: string | null;
  taxNumber?: string | null;
  website?: string | null;
  currency?: string | null;
  businessCategory?: string | null;
  themeColor?: string | null;
  logoUrl?: string | null;
  legalName?: string | null;
  crNumber?: string | null;
  fiscalYearStartMonth?: number;
}

// Note: password is intentionally NOT part of this DTO — it must never be
// sent back to the client.
export interface accountDto {
  id: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  role?: AccountRole | null;
  status?: AccountStatus | null;
  code?: string | null;
  companyName?: string | null;
  businessCategory?: string | null;
  country?: string | null;
  city?: string | null;
  address?: string | null;
  taxNumber?: string | null;
  website?: string | null;
  currency?: string | null;
  themeColor?: string | null;
  logoUrl?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  adminId?: string | null;
  isLocked?: boolean;
  last_login?: Date | null;
  portalExpiryDate?: Date | null;
  lastPaymentDate?: Date | null;
  openingStockImported?: boolean;
  openingStockImportedAt?: Date | null;
  // First-login setup done? (false = portal shows only the Setup page)
  setupCompleted?: boolean;
  setupCompletedAt?: Date | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
  // Auth-only fields — set by auth-service.ts on the login response, never by
  // the plain mapper. `is_default_user` true = the Account owner (full access);
  // false = a sub-user session, whose `permissions`/`roleName` come from their
  // assigned Role. `is_super_admin` is what the super_admin portal keys on.
  is_default_user?: boolean;
  is_super_admin?: boolean;
  permissions?: string[];
  roleName?: string | null;
  userId?: string | null;
  // Sub-user session only: the linked Employee (self-service identity).
  employeeId?: string | null;
  ownDataOnly?: boolean;
  tenant?: tenantDto | null;
}
