export interface bankAccountDto {
  id: string;
  name?: string | null;
  bankName?: string | null;
  accountNumber?: string | null;
  type?: string | null;
  currency?: string | null;
  chartAccountId?: string | null;
  chartAccountCode?: string | null;
  openingBalance: number;
  openingBalanceDate?: Date | null;
  isSystem: boolean;
  currentBalance: number;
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
