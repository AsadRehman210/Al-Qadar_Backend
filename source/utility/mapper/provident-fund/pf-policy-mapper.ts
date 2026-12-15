import { pfPolicyDto } from "../../dtos/provident-fund/pf-policy-dto";
import { IPFPolicyModel } from "../../../model/provident-fund/pf-policy-model";
import { mapAudit } from "../../helper/audit";

const mapDbToDto = (dbModel: IPFPolicyModel): pfPolicyDto => ({
  id: dbModel._id ? String(dbModel._id) : "",
  employeeRate: dbModel.employeeRate ?? null,
  employerRate: dbModel.employerRate ?? null,
  employerContributionMultiplier: dbModel.employerContributionMultiplier ?? 1,
  minServiceMonths: dbModel.minServiceMonths ?? null,
  vestingYears: dbModel.vestingYears ?? null,
  interestRate: dbModel.interestRate ?? null,
  interestCreditFrequency: dbModel.interestCreditFrequency === "monthly" ? "monthly" : "yearly",
  exitInterest: dbModel.exitInterest === "prorata" ? "prorata" : "none",
  policyHistory: (dbModel.policyHistory || []).map((h) => ({
    employeeRate: h.employeeRate ?? null,
    employerRate: h.employerRate ?? null,
    employerContributionMultiplier: h.employerContributionMultiplier ?? null,
    minServiceMonths: h.minServiceMonths ?? null,
    vestingYears: h.vestingYears ?? null,
    interestRate: h.interestRate ?? null,
    interestCreditFrequency: h.interestCreditFrequency ?? null,
    exitInterest: h.exitInterest ?? null,
    effectiveFrom: h.effectiveFrom,
  })),
  adminId: dbModel.adminId ? String(dbModel.adminId) : null,
  merchantId: dbModel.merchantId ? String(dbModel.merchantId) : null,
  ...mapAudit(dbModel),
  createdAt: dbModel.createdAt || null,
  updatedAt: dbModel.updatedAt || null,
});

export { mapDbToDto };
