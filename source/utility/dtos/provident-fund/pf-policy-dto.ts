export interface pfPolicyHistoryEntryDto {
  employeeRate?: number | null;
  employerRate?: number | null;
  employerContributionMultiplier?: number | null;
  minServiceMonths?: number | null;
  vestingYears?: number | null;
  interestRate?: number | null;
  interestCreditFrequency?: string | null;
  exitInterest?: string | null;
  effectiveFrom: Date;
}

export interface pfPolicyDto {
  id: string;
  employeeRate?: number | null;
  employerRate?: number | null;
  employerContributionMultiplier?: number | null;
  minServiceMonths?: number | null;
  vestingYears?: number | null;
  interestRate?: number | null;
  interestCreditFrequency?: "monthly" | "yearly";
  exitInterest?: "none" | "prorata";
  policyHistory?: pfPolicyHistoryEntryDto[];
  adminId?: string | null;
  merchantId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  updatedBy?: string | null;
  updatedByName?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}
