export interface businessExpenseDto {
  id: string;
  date?: Date | null;
  category?: string | null;
  description?: string | null;
  amount: number;
  taxAmount: number;
  currency?: string | null;
  bankAccountId?: string | null;
  bankAccountName?: string | null;
  expenseAccountId?: string | null;
  expenseAccountCode?: string | null;
  expenseAccountName?: string | null;
  journalEntryId?: string | null;
  status?: string | null;
  voidedAt?: Date | null;
  voidReason?: string | null;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
