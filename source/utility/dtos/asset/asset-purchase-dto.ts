export interface assetPurchaseLineDto {
  name?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  qty?: number | null;
  price?: number | null;
  taxPercent?: number | null;
  taxAmount?: number | null;
  unitCost?: number | null;
  serialNumber?: string | null;
  location?: string | null;
  usefulLifeYears?: number | null;
}

export interface assetPurchasePaymentDto {
  id?: string;
  journalEntryId?: string | null;
  reversedAt?: Date | null;
  reverseReason?: string | null;
  reverseJournalEntryId?: string | null;
  date?: string | null;
  amount?: number | null;
  method?: string | null;
  reference?: string | null;
  bankAccountId?: string | null;
  bankAccountName?: string | null;
}

export interface assetPurchaseDto {
  id: string;
  purchaseNumber?: string | null;
  supplierId?: string | null;
  supplierName?: string | null;
  date?: string | null;
  lines: assetPurchaseLineDto[];
  subtotal?: number | null;
  taxPercent?: number | null;
  taxAmount?: number | null;
  taxRecoverable?: boolean | null;
  total?: number | null;
  status?: string | null;
  posted?: boolean | null;
  paymentStatus?: string | null;
  paymentHistory?: assetPurchasePaymentDto[];
  paidAmount?: number | null;
  balanceDue?: number | null;
  initialPaidAmount?: number | null;
  initialBankAccountId?: string | null;
  initialPaymentMethod?: string | null;
  initialPaymentDate?: string | null;
  initialPaymentReference?: string | null;
  notes?: string | null;
  currency?: string | null;
  journalEntryId?: string | null;
  voidedAt?: Date | null;
  voidReason?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
