export interface journalLineDto {
  accountId: string;
  accountCode?: string | null;
  accountName?: string | null;
  debit: number;
  credit: number;
}

export interface journalEntryDto {
  id: string;
  journalNo?: string | null;
  date?: Date | null;
  memo?: string | null;
  isManual?: boolean;
  reversalOfId?: string | null;
  reversedById?: string | null;
  reversalReason?: string | null;
  status?: string | null;
  lines: journalLineDto[];
  totalDebit: number;
  totalCredit: number;
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
