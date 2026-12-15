export interface stockIssueItemDto {
  variantId: string;
  variantName?: string | null;
  sku?: string | null;
  batchId?: string | null;
  batchNo?: string | null;
  expiryDate?: Date | string | null;
  qty: number;
}

export interface stockIssueDto {
  id: string;
  issueNo?: string | null;
  warehouseId?: string | null;
  warehouseName?: string | null;
  date?: Date | null;
  issueType?: string | null;
  status?: string | null;
  issuedTo?: string | null;
  reference?: string | null;
  notes?: string | null;
  issuedBy?: string | null;
  reversedAt?: Date | null;
  reversalReason?: string | null;
  reversedBy?: string | null;
  items?: stockIssueItemDto[];
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
}
