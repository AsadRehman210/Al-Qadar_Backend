import { todayCalendarDate } from "../../utility/helper/date-only";
import { invalid, positiveMoney, cleanText } from "../../utility/helper/input-guard";
import { inTransaction, transactional } from "../../utility/helper/transaction";
import { nextCode } from "../../utility/helper/sequence";
import mongoose from "mongoose";
import moment from "moment";
import { PFAccountModel, IPFAccountModel } from "../../model/provident-fund/pf-account-model";
import { PFContributionModel } from "../../model/provident-fund/pf-contribution-model";
import { PFWithdrawalModel, IPFWithdrawalModel } from "../../model/provident-fund/pf-withdrawal-model";
import { PFPolicyModel } from "../../model/provident-fund/pf-policy-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { pfAccountDto } from "../../utility/dtos/provident-fund/pf-account-dto";
import { pfContributionDto } from "../../utility/dtos/provident-fund/pf-contribution-dto";
import { pfWithdrawalDto } from "../../utility/dtos/provident-fund/pf-withdrawal-dto";
import { mapDbToDto as mapAccountToDto, mapDbListToDtoList as mapAccountListToDtoList } from "../../utility/mapper/provident-fund/pf-account-mapper";
import { mapDbToDto as mapContributionToDto, mapDbListToDtoList as mapContributionListToDtoList } from "../../utility/mapper/provident-fund/pf-contribution-mapper";
import { mapDbToDto as mapWithdrawalToDto, mapDbListToDtoList as mapWithdrawalListToDtoList } from "../../utility/mapper/provident-fund/pf-withdrawal-mapper";
import { buildEmployeeOwnedSearch, buildExactFilters } from "../../utility/helper/list-query";
import { TenantScope, toAggregateFilter } from "../../utility/helper/tenant-scope";
import { postAutoJournal, postMultiLineJournal } from "../finance/journal-service";
import { claimTransition, releaseTransition } from "../../utility/helper/state-transition";
import { getSalaryForMonth } from "../salary/salary-service";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { PFInterestCreditModel } from "../../model/provident-fund/pf-interest-credit-model";

interface PostContributionInput {
  employeeId: string;
  month: string;
  basic?: number;
}

interface ApplyWithdrawalInput {
  employeeId: string;
  amount: number;
  reason?: string;
  type: "Partial" | "Full";
}

type PFErrorCode =
  | "success"
  | "not_found"
  | "invalid_employee"
  | "policy_not_found"
  | "duplicate_contribution"
  | "no_current_salary"
  | "account_not_found"
  | "insufficient_balance"
  | "invalid_status"
  | "covered_by_payroll"
  | "zero_contribution"
  | "min_service_not_met"
  | "nothing_to_credit";

interface PFResult<T> {
  errorCode: PFErrorCode;
  result: T | null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

const inTenant = (scope: TenantScope) => ({ adminId: scope.adminId, merchantId: scope.merchantId });

const employeeExists = async (employeeId: string, scope: TenantScope): Promise<boolean> => {
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope), isDeleted: { $ne: true } }).select("_id").lean();
  return Boolean(employee);
};

const tenantOfDoc = (doc: { adminId?: mongoose.Types.ObjectId | null; merchantId?: mongoose.Types.ObjectId | null }): TenantScope => ({
  adminId: doc.adminId ? String(doc.adminId) : null,
  merchantId: doc.merchantId ? String(doc.merchantId) : null,
});

const generatePfAccountNo = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: PFAccountModel, field: "pfAccountNo", prefix: "PF-", pad: 4, scope });

// Never created directly by the client — found or lazily created the first
// time a contribution is posted for that employee.
const findOrCreateAccount = async (
  employeeId: string,
  scope: TenantScope,
  createdBy: string
): Promise<IPFAccountModel> => {
  const existing = await PFAccountModel.findOne({ employeeId, ...inTenant(scope) });
  if (existing) {
    // Closed at a previous exit; a new contribution (rehire) reopens it.
    if (existing.status === "Inactive") {
      existing.status = "Active";
      await existing.save();
    }
    return existing;
  }

  const pfAccountNo = await generatePfAccountNo(scope);
  return PFAccountModel.create({
    employeeId,
    pfAccountNo,
    currentBalance: 0,
    totalEmployeeContrib: 0,
    totalEmployerContrib: 0,
    totalWithdrawn: 0,
    status: "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });
};

// Credits a contribution with a single $inc (never read-modify-write
// save()), so it can't overwrite a concurrent withdrawal's debit.
const creditAccount = async (
  accountId: unknown,
  employeeContribution: number,
  employerContribution: number
): Promise<IPFAccountModel | null> =>
  PFAccountModel.findOneAndUpdate(
    { _id: accountId } as any,
    {
      $inc: {
        currentBalance: round2(employeeContribution + employerContribution),
        totalEmployeeContrib: employeeContribution,
        totalEmployerContrib: employerContribution,
      },
    },
    { returnDocument: "after" }
  );

const postContribution = async (
  data: PostContributionInput,
  scope: TenantScope,
  actorId: string
): Promise<PFResult<pfContributionDto>> => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(data.month))) invalid("Month is not valid.");
  if (data.month > todayCalendarDate().toISOString().slice(0, 7)) invalid("A contribution cannot be posted for a future month.");
  if (!(await employeeExists(data.employeeId, scope))) {
    return { errorCode: "invalid_employee", result: null };
  }

  const policy = await PFPolicyModel.findOne(inTenant(scope)).lean();
  if (!policy) {
    return { errorCode: "policy_not_found", result: null };
  }

  const existingContribution = await PFContributionModel.findOne({
    employeeId: data.employeeId,
    month: data.month,
    ...inTenant(scope),
  }).lean();
  if (existingContribution) {
    return { errorCode: "duplicate_contribution", result: null };
  }

  // A payroll run for this month already withholds (or will withhold) PF
  // for this employee — a manual post as well would count the month twice.
  const coveredByPayroll = await PayrollRunModel.exists({
    month: data.month,
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    isDeleted: { $ne: true },
    status: { $nin: ["Cancelled", "Reversed"] },
    payType: { $ne: "half" },
    "employees.employeeId": data.employeeId,
  });
  if (coveredByPayroll) {
    return { errorCode: "covered_by_payroll", result: null };
  }

  // ONE formula for PF, the same one payroll uses (HR audit A5): the
  // employee share is the employee's own Salary PF (pf_percentage of basic,
  // defaulted from the policy's employee rate on the Salary form), and the
  // employer share is that amount x the policy's employer multiplier.
  // Previously this path used employeeRate/employerRate % of basic, so the
  // same employee-month showed a different PF here than in payroll.
  const salary = await getSalaryForMonth(data.employeeId, data.month, inTenant(scope));
  if (!salary.found || !salary.basic) {
    return { errorCode: "no_current_salary", result: null };
  }
  const pfPercentage = salary.pf_percentage || policy.employeeRate || 0;
  const hasBasicOverride = data.basic !== undefined && data.basic !== null;
  const basic = hasBasicOverride ? Number(data.basic) || 0 : salary.basic;
  // Same rule as payroll's computeLine: a PF % on the Salary is applied to
  // basic; only a Salary with no % uses its fixed PF amount.
  const employeeContribution =
    hasBasicOverride || (salary.pf_percentage || 0) > 0
      ? round2((basic * pfPercentage) / 100)
      : round2(salary.deductions.provident_fund || 0);
  const employerContribution = round2(employeeContribution * (policy.employerContributionMultiplier ?? 1));
  const totalContribution = round2(employeeContribution + employerContribution);
  if (!(totalContribution > 0)) {
    return { errorCode: "zero_contribution", result: null };
  }

  const created = await findOrCreateAccount(data.employeeId, scope, actorId);
  const account = (await creditAccount(created._id, employeeContribution, employerContribution)) || created;
  const newBalance = round2(account.currentBalance || 0);

  const contribution = await PFContributionModel.create({
    employeeId: data.employeeId,
    month: data.month,
    basic,
    employeeContribution,
    employerContribution,
    totalContribution,
    balanceAfter: newBalance,
    status: "Credited",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy: actorId,
  });

  // A manual post is outside payroll, so the employee's share was NOT
  // withheld from any salary: it is received from the employee (bank). The
  // whole contribution lands in 2100, keeping PF Payable equal to the PF
  // sub-ledger — previously only the employer share reached 2100, so later
  // withdrawals of the full balance drove 2100 negative.
  await postMultiLineJournal({
    tenant: scope,
    createdBy: actorId,
    date: new Date(),
    memo: `Provident Fund Contribution ${account.pfAccountNo}-${data.month}`,
    lines: [
      { code: "5100", debit: employerContribution },
      { code: "1010", debit: employeeContribution },
      { code: "2100", credit: totalContribution },
    ],
  });

  return { errorCode: "success", result: mapContributionToDto(contribution) };
};

// Called once per employee when a Payroll Run is marked Paid — posts the
// contribution using the amounts the run itself already computed (basic,
// pfEmployee, pfEmployer — see payroll-run-service.computeLine), never a
// fresh policy-rate calculation, so this always matches what payroll
// actually paid out that month. Silently skips an employee/month that
// already has a contribution (e.g. the run is re-marked paid, or someone
// already posted it manually) rather than erroring the whole run.
const postContributionFromPayroll = async (
  employeeId: string,
  month: string,
  basic: number,
  employeeContribution: number,
  employerContribution: number,
  employeePfPercentage: number,
  employerMultiplier: number,
  scope: TenantScope,
  actorId: string
): Promise<void> => {
  // Nothing withheld, nothing to record — a zero row used to block that
  // month's manual adjustment as a "duplicate".
  if (!(employeeContribution > 0) && !(employerContribution > 0)) return;
  const existingContribution = await PFContributionModel.findOne({ employeeId, month, ...inTenant(scope) }).lean();
  if (existingContribution) return;

  const totalContribution = round2(employeeContribution + employerContribution);
  const created = await findOrCreateAccount(employeeId, scope, actorId);
  const account = (await creditAccount(created._id, employeeContribution, employerContribution)) || created;
  const newBalance = round2(account.currentBalance || 0);

  await PFContributionModel.create({
    employeeId,
    month,
    basic,
    employeeContribution,
    employerContribution,
    employeePfPercentage,
    employerMultiplier,
    totalContribution,
    balanceAfter: newBalance,
    status: "Payroll",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy: actorId,
  });
};

export interface PfExitPreview {
  /** PF balance on the account right now (before any exit interest). */
  balance: number;
  /** Pro-rata interest for this year, paid on exit when the policy says so (0 otherwise). */
  exitInterest: number;
  /** Year the exit interest is for (the interest-credit period), or null. */
  exitInterestPeriod: string | null;
  exitInterestRate: number;
  vested: boolean;
  vestedPayout: number;
  forfeited: number;
}

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

/**
 * What an exiting employee is owed from PF (HR audit A9). The employer's
 * share is only paid out once the policy's vestingYears of service are
 * complete; before that it is forfeited back to the company. The balance
 * isn't tagged by source after withdrawals, so the employer part of what is
 * left is taken pro-rata to lifetime employer vs employee contributions.
 * An employee with no joining date on file is treated as vested rather than
 * forfeiting money on a guess.
 */
const previewExitPayout = async (employeeId: string, lastWorkingDay: Date, scope: TenantScope): Promise<PfExitPreview> => {
  const account = await PFAccountModel.findOne({ employeeId, ...inTenant(scope) }).lean();
  const balance = round2(account?.currentBalance || 0);
  const none = { exitInterest: 0, exitInterestPeriod: null, exitInterestRate: 0 };
  if (!account || balance <= 0) return { balance: Math.max(0, balance), ...none, vested: true, vestedPayout: Math.max(0, balance), forfeited: 0 };

  const policy = await PFPolicyModel.findOne(inTenant(scope)).lean();

  // Exit interest (company policy). With yearly crediting, interest for the
  // current year is only credited by the December payroll; someone leaving
  // earlier gets the months of this year up to their last working month
  // pro-rata when the policy is "prorata", nothing when it is "none".
  // Skipped if this year's interest was already credited.
  let interest = { ...none } as { exitInterest: number; exitInterestPeriod: string | null; exitInterestRate: number };
  const annualRate = policy?.interestRate || 0;
  if (policy && policy.exitInterest === "prorata" && policy.interestCreditFrequency !== "monthly" && annualRate > 0) {
    const lwd = moment(lastWorkingDay);
    const period = lwd.format("YYYY");
    const alreadyCredited = await PFInterestCreditModel.exists({ ...inTenant(scope), pfAccountId: account._id, period });
    if (!alreadyCredited) {
      const months = lwd.month() + 1;
      const rate = Math.round(((annualRate * months) / 12) * 10000) / 10000;
      interest = { exitInterest: round2((balance * annualRate * months) / 12 / 100), exitInterestPeriod: period, exitInterestRate: rate };
    }
  }
  const total = round2(balance + interest.exitInterest);

  const vestingYears = policy?.vestingYears || 0;
  const employee = await EmployeeModel.findOne({ _id: employeeId, ...inTenant(scope) }).select("joining_date").lean();
  const joined = employee?.joining_date ? new Date(employee.joining_date) : null;
  const vested = vestingYears <= 0 || !joined || (lastWorkingDay.getTime() - joined.getTime()) / YEAR_MS >= vestingYears;

  const employeeTotal = account.totalEmployeeContrib || 0;
  const employerTotal = account.totalEmployerContrib || 0;
  const lifetime = employeeTotal + employerTotal;
  const employerPart = lifetime > 0 ? round2((total * employerTotal) / lifetime) : 0;
  const forfeited = vested ? 0 : employerPart;
  return { balance, ...interest, vested, vestedPayout: round2(total - forfeited), forfeited };
};

/**
 * Applies a previewed exit payout to the PF sub-ledger only (the caller
 * posts the journal): zeroes the account atomically — only if the balance is
 * still the previewed one — records the payout as a Paid "Full" withdrawal,
 * and rejects withdrawals still pending (there is nothing left to pay them
 * from). Returns an undo for the caller to run if its journal fails.
 */
const applyExitPayout = async (
  employeeId: string,
  preview: PfExitPreview,
  reason: string,
  scope: TenantScope,
  actorId: string
): Promise<{ ok: boolean; revert: () => Promise<void> }> => {
  const noop = async () => undefined;
  if (preview.balance <= 0) return { ok: true, revert: noop };
  const interest = preview.exitInterest || 0;

  const account = await PFAccountModel.findOneAndUpdate(
    { employeeId, ...inTenant(scope), currentBalance: preview.balance },
    // Fully settled on exit — the account is closed, not left "Active" at 0.
    // Exit interest is credited and paid out in the same step, so the
    // balance still ends at 0.
    {
      $inc: { currentBalance: -preview.balance, totalWithdrawn: preview.vestedPayout, totalInterest: interest },
      $set: { status: "Inactive" },
    },
    { returnDocument: "after" }
  );
  if (!account) return { ok: false, revert: noop };

  // Record the exit interest as this year's credit, so a later December
  // payroll can never credit the same year again.
  const interestCredit =
    interest > 0 && preview.exitInterestPeriod
      ? await PFInterestCreditModel.create({
          employeeId,
          pfAccountId: account._id,
          period: preview.exitInterestPeriod,
          frequency: "yearly",
          rate: preview.exitInterestRate,
          openingBalance: preview.balance,
          amount: interest,
          balanceAfter: round2(preview.balance + interest),
          payrollRunId: null,
          adminId: scope.adminId,
          merchantId: scope.merchantId,
          createdBy: actorId,
        })
      : null;

  const pending = await PFWithdrawalModel.find({ employeeId, ...inTenant(scope), status: { $in: ["Pending", "Approved"] } })
    .select("_id status")
    .lean();
  if (pending.length) {
    await PFWithdrawalModel.updateMany(
      { _id: { $in: pending.map((w) => w._id) } },
      { $set: { status: "Rejected", remarks: "Employee exited — PF settled in the final settlement." } }
    );
  }

  const now = new Date();
  const withdrawal =
    preview.vestedPayout > 0
      ? await PFWithdrawalModel.create({
          employeeId,
          amount: preview.vestedPayout,
          reason,
          type: "Full",
          status: "Paid",
          approvedBy: actorId,
          approvedOn: now,
          paidOn: now,
          remarks: preview.forfeited > 0 ? `PF forfeited (vesting / notice period): ${preview.forfeited}` : null,
          adminId: scope.adminId,
          merchantId: scope.merchantId,
          createdBy: actorId,
        })
      : null;

  const revert = async () => {
    await PFAccountModel.updateOne(
      { _id: account._id },
      { $inc: { currentBalance: preview.balance, totalWithdrawn: -preview.vestedPayout, totalInterest: -interest }, $set: { status: "Active" } }
    );
    if (interestCredit) await PFInterestCreditModel.deleteOne({ _id: interestCredit._id });
    if (withdrawal) await PFWithdrawalModel.deleteOne({ _id: withdrawal._id });
    for (const w of pending) {
      await PFWithdrawalModel.updateOne({ _id: w._id }, { $set: { status: w.status, remarks: null } });
    }
  };
  return { ok: true, revert };
};

export interface PayrollInterestCredit {
  creditId: string;
  accountId: string;
  employeeId: string;
  amount: number;
}

/**
 * PF interest, credited as part of a payroll payment (tenant decision): only
 * employees paid in that run get it, on their PF balance as it stood before
 * this run's contribution. The policy's interestCreditFrequency decides:
 *   monthly -> every run, period = run month, interestRate / 12;
 *   yearly  -> only the December run, period = the year, full interestRate.
 * One credit per account+period (unique index), so a second run for the
 * same month never pays interest twice. The caller (payroll markAsPaid)
 * puts the total into the run's journal as Dr 5100 / Cr 2100, so a run
 * reversal mirrors it automatically; revertPayrollInterest undoes the
 * sub-ledger side.
 */
const creditInterestForPayroll = async (
  employeeIds: string[],
  month: string,
  scope: TenantScope,
  actorId: string,
  payrollRunId: string
): Promise<{ credits: PayrollInterestCredit[]; total: number }> => {
  const credits: PayrollInterestCredit[] = [];
  const policy = await PFPolicyModel.findOne(inTenant(scope)).lean();
  const rate = policy?.interestRate || 0;
  if (!policy || !(rate > 0) || !employeeIds.length) return { credits, total: 0 };
  const frequency = policy.interestCreditFrequency === "monthly" ? "monthly" : "yearly";
  if (frequency === "yearly" && !month.endsWith("-12")) return { credits, total: 0 };
  const period = frequency === "monthly" ? month : month.slice(0, 4);
  const periodRate = frequency === "monthly" ? rate / 12 : rate;

  const accounts = await PFAccountModel.find({
    ...inTenant(scope),
    employeeId: { $in: employeeIds },
    status: "Active",
    currentBalance: { $gt: 0 },
  }).lean();
  try {
    for (const acc of accounts) {
      const amount = round2(((acc.currentBalance || 0) * periodRate) / 100);
      if (!(amount > 0)) continue;
      // Already credited for this period? Checked up front: inside a
      // transaction a duplicate-key error would abort the whole transaction.
      if (await PFInterestCreditModel.exists({ ...inTenant(scope), pfAccountId: acc._id, period })) continue;
      let credit;
      try {
        credit = await PFInterestCreditModel.create({
          employeeId: acc.employeeId,
          pfAccountId: acc._id,
          period,
          frequency,
          rate: periodRate,
          openingBalance: round2(acc.currentBalance || 0),
          amount,
          balanceAfter: round2((acc.currentBalance || 0) + amount),
          payrollRunId,
          adminId: scope.adminId,
          merchantId: scope.merchantId,
          createdBy: actorId,
        });
      } catch (dupErr) {
        if (inTransaction()) throw dupErr; // a concurrent credit: let the transaction retry
        continue; // this period already credited for this account
      }
      await PFAccountModel.updateOne({ _id: acc._id }, { $inc: { currentBalance: amount, totalInterest: amount } });
      credits.push({ creditId: String(credit._id), accountId: String(acc._id), employeeId: String(acc.employeeId), amount });
    }
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) await revertPayrollInterest(credits);
    throw err;
  }
  return { credits, total: round2(credits.reduce((s, c) => s + c.amount, 0)) };
};

/** Undo interest credits (failed payment, or a payroll run reversal). */
const revertPayrollInterest = async (credits: PayrollInterestCredit[]): Promise<void> => {
  for (const c of credits) {
    const removed = await PFInterestCreditModel.deleteOne({ _id: c.creditId });
    if (removed.deletedCount) {
      await PFAccountModel.updateOne({ _id: c.accountId }, { $inc: { currentBalance: -c.amount, totalInterest: -c.amount } });
    }
  }
};

const interestCreditsOfRun = async (payrollRunId: string): Promise<PayrollInterestCredit[]> => {
  const rows = await PFInterestCreditModel.find({ payrollRunId }).lean();
  return rows.map((r) => ({
    creditId: String(r._id),
    accountId: String(r.pfAccountId),
    employeeId: String(r.employeeId),
    amount: r.amount || 0,
  }));
};

const getInterestCredits = async (filter: Record<string, unknown>, employeeId?: string) =>
  PFInterestCreditModel.find({ ...filter, ...(employeeId ? { employeeId } : {}) })
    .sort({ period: -1, _id: -1 })
    .lean();

const applyWithdrawal = async (
  data: ApplyWithdrawalInput,
  scope: TenantScope,
  createdBy: string
): Promise<PFResult<pfWithdrawalDto>> => {
  positiveMoney(data.amount, "Withdrawal amount");
  if (!["Partial", "Full"].includes(String(data.type))) invalid("Withdrawal type must be Partial or Full.");
  cleanText((data as { reason?: unknown }).reason, "Reason", { max: 1000 });
  if (!(await employeeExists(data.employeeId, scope))) {
    return { errorCode: "invalid_employee", result: null };
  }

  const account = await PFAccountModel.findOne({ employeeId: data.employeeId, ...inTenant(scope) }).lean();
  if (!account) {
    return { errorCode: "account_not_found", result: null };
  }

  // The policy's minimum service before any withdrawal (stored, never
  // checked before). Exits are settled through the final settlement, not here.
  const policy = await PFPolicyModel.findOne(inTenant(scope)).select("minServiceMonths").lean();
  const minMonths = policy?.minServiceMonths || 0;
  if (minMonths > 0) {
    const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).select("joining_date").lean();
    if (employee?.joining_date) {
      const joined = new Date(employee.joining_date);
      const now = new Date();
      const months = (now.getUTCFullYear() - joined.getUTCFullYear()) * 12 + (now.getUTCMonth() - joined.getUTCMonth()) - (now.getUTCDate() < joined.getUTCDate() ? 1 : 0);
      if (months < minMonths) return { errorCode: "min_service_not_met", result: null };
    }
  }

  // While still employed, only the VESTED part can be withdrawn — the same
  // figure the exit settlement would pay today. Before, the whole balance
  // (unvested employer share included) could be taken out ahead of a
  // resignation, leaving nothing to forfeit.
  const withdrawable = (await previewExitPayout(data.employeeId, new Date(), scope)).vestedPayout;
  if (data.amount <= 0 || data.amount > withdrawable + 0.005) {
    return { errorCode: "insufficient_balance", result: null };
  }
  if (data.type === "Full" && Math.abs(data.amount - withdrawable) > 0.005) {
    return { errorCode: "insufficient_balance", result: null };
  }

  const withdrawal = await PFWithdrawalModel.create({
    employeeId: data.employeeId,
    amount: data.amount,
    reason: data.reason || null,
    type: data.type,
    status: "Pending",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapWithdrawalToDto(withdrawal) };
};

const findWithdrawal = async (id: string, filter: Record<string, unknown>): Promise<IPFWithdrawalModel | null> => {
  return PFWithdrawalModel.findOne({ _id: id, ...filter });
};

const approveWithdrawal = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string
): Promise<PFResult<pfWithdrawalDto>> => {
  const withdrawal = await findWithdrawal(id, filter);
  if (!withdrawal) return { errorCode: "not_found", result: null };
  if (withdrawal.status !== "Pending") return { errorCode: "invalid_status", result: null };

  withdrawal.status = "Approved";
  withdrawal.approvedBy = new mongoose.Types.ObjectId(approverId);
  withdrawal.approvedOn = new Date();
  await withdrawal.save();
  return { errorCode: "success", result: mapWithdrawalToDto(withdrawal) };
};

const rejectWithdrawal = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  remarks?: string
): Promise<PFResult<pfWithdrawalDto>> => {
  const withdrawal = await findWithdrawal(id, filter);
  if (!withdrawal) return { errorCode: "not_found", result: null };
  if (withdrawal.status !== "Pending") return { errorCode: "invalid_status", result: null };

  withdrawal.status = "Rejected";
  withdrawal.approvedBy = new mongoose.Types.ObjectId(approverId);
  withdrawal.approvedOn = new Date();
  withdrawal.remarks = remarks || null;
  await withdrawal.save();
  return { errorCode: "success", result: mapWithdrawalToDto(withdrawal) };
};

const markWithdrawalPaid = async (
  id: string,
  filter: Record<string, unknown>,
  actorId: string
): Promise<PFResult<pfWithdrawalDto>> => {
  // 1) Atomic claim of the withdrawal itself (Approved -> Paid).
  const claim = await claimTransition<IPFWithdrawalModel>(
    PFWithdrawalModel,
    { _id: id, ...filter },
    ["Approved"],
    { status: "Paid", paidOn: new Date() }
  );
  if (!claim.ok) return { errorCode: claim.reason, result: null };
  const withdrawal = claim.doc;
  const amount = withdrawal.amount || 0;
  // Re-checked at payout: other withdrawals may have used the vested part since.
  const withdrawableNow = (await previewExitPayout(String(withdrawal.employeeId), new Date(), tenantOfDoc(withdrawal))).vestedPayout;
  if (amount > withdrawableNow + 0.005) {
    await releaseTransition(PFWithdrawalModel, withdrawal._id, { status: "Approved", paidOn: null });
    return { errorCode: "insufficient_balance", result: null };
  }
  const accountQuery = {
    employeeId: withdrawal.employeeId,
    adminId: withdrawal.adminId,
    merchantId: withdrawal.merchantId,
  };

  // 2) Debit the PF balance atomically, and only if it still covers the
  // amount — several approved withdrawals together can no longer drive the
  // balance negative (the check at apply time alone was not enough).
  const account = await PFAccountModel.findOneAndUpdate(
    { ...accountQuery, currentBalance: { $gte: amount } },
    { $inc: { currentBalance: -amount, totalWithdrawn: amount } },
    { returnDocument: "after" }
  );
  if (!account) {
    await releaseTransition(PFWithdrawalModel, withdrawal._id, { status: "Approved", paidOn: null });
    const exists = await PFAccountModel.exists(accountQuery);
    return { errorCode: exists ? "insufficient_balance" : "account_not_found", result: null };
  }

  try {
    await postAutoJournal({
      tenant: tenantOfDoc(withdrawal),
      createdBy: actorId,
      date: new Date(),
      debitAccountCode: "2100",
      creditAccountCode: "1010",
      amount,
      ref: account.pfAccountNo || "",
      source: "Provident Fund Withdrawal",
    });
  } catch (err) {
    // Manual undo only without a transaction (inside one, the rollback undoes it).
    if (!inTransaction()) {
      await PFAccountModel.updateOne({ _id: account._id }, { $inc: { currentBalance: amount, totalWithdrawn: -amount } });
      await releaseTransition(PFWithdrawalModel, withdrawal._id, { status: "Approved", paidOn: null });
    }
    throw err;
  }

  return { errorCode: "success", result: mapWithdrawalToDto(withdrawal) };
};

const getAccountByEmployee = async (
  employeeId: string,
  filter: Record<string, unknown>
): Promise<pfAccountDto | null> => {
  const account = await PFAccountModel.findOne({ employeeId, ...filter }).lean();
  if (!account) return null;
  const dto = mapAccountToDto(account);
  dto.withdrawableBalance = (await previewExitPayout(employeeId, new Date(), tenantOfDoc(account))).vestedPayout;
  return dto;
};

// Bulk list for the tenant — lets the frontend load every employee's PF
// account in one call instead of one request per employee (the module's
// list page previously had no choice but to N+1 this).
const getAllAccounts = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: { search?: string; status?: string } = {}
): Promise<{ totalCount: number; result: pfAccountDto[] }> => {
  const query = {
    ...filter,
    ...(await buildEmployeeOwnedSearch(options.search, ["pfAccountNo"], filter)),
    ...buildExactFilters(options as Record<string, unknown>, { status: "status" }),
  };
  const startIndex = (page - 1) * limit;
  const data = await PFAccountModel.find(query)
    .populate("employeeId", "first_name last_name employeeCode")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await PFAccountModel.countDocuments(query);
  return { totalCount: count, result: mapAccountListToDtoList(data) };
};

interface PfAccountsSummary {
  totalFund: number;
  totalEmployeeContrib: number;
  totalEmployerContrib: number;
  totalWithdrawn: number;
}

// Tenant-wide totals across every PF account (not just the current page) —
// used for the list page's summary stat cards, which must reflect the
// whole tenant regardless of pagination/search/status filters.
const getAccountsSummary = async (filter: Record<string, unknown>): Promise<PfAccountsSummary> => {
  const [agg] = await PFAccountModel.aggregate([
    { $match: toAggregateFilter(filter) },
    {
      $group: {
        _id: null,
        totalFund: { $sum: "$currentBalance" },
        totalEmployeeContrib: { $sum: "$totalEmployeeContrib" },
        totalEmployerContrib: { $sum: "$totalEmployerContrib" },
        totalWithdrawn: { $sum: "$totalWithdrawn" },
      },
    },
  ]);

  return {
    totalFund: agg?.totalFund || 0,
    totalEmployeeContrib: agg?.totalEmployeeContrib || 0,
    totalEmployerContrib: agg?.totalEmployerContrib || 0,
    totalWithdrawn: agg?.totalWithdrawn || 0,
  };
};

const getContributionHistory = async (
  employeeId: string,
  filter: Record<string, unknown>
): Promise<pfContributionDto[]> => {
  const data = await PFContributionModel.find({ employeeId, ...filter }).sort({ month: -1 }).lean();
  return mapContributionListToDtoList(data);
};

const getWithdrawals = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number
): Promise<{ totalCount: number; result: pfWithdrawalDto[] }> => {
  const startIndex = (page - 1) * limit;
  const data = await PFWithdrawalModel.find(filter).skip(startIndex).limit(limit).sort({ _id: -1 }).lean();
  const count = await PFWithdrawalModel.countDocuments(filter);
  return { totalCount: count, result: mapWithdrawalListToDtoList(data) };
};

const getWithdrawal = async (id: string, filter: Record<string, unknown>): Promise<pfWithdrawalDto | null> => {
  const data = await findWithdrawal(id, filter);
  return data ? mapWithdrawalToDto(data) : null;
};

const getWithdrawalsByEmployee = async (
  employeeId: string,
  filter: Record<string, unknown>
): Promise<pfWithdrawalDto[]> => {
  const data = await PFWithdrawalModel.find({ employeeId, ...filter }).sort({ _id: -1 }).lean();
  return mapWithdrawalListToDtoList(data);
};

// Every write path is one all-or-nothing transaction (document + balances +
// journal commit together or not at all); a non-"success" result rolls back.
const postContributionTx = transactional(postContribution);
const applyWithdrawalTx = transactional(applyWithdrawal);
const approveWithdrawalTx = transactional(approveWithdrawal);
const rejectWithdrawalTx = transactional(rejectWithdrawal);
const markWithdrawalPaidTx = transactional(markWithdrawalPaid);

export {
  postContributionTx as postContribution,
  postContributionFromPayroll,
  applyWithdrawalTx as applyWithdrawal,
  approveWithdrawalTx as approveWithdrawal,
  rejectWithdrawalTx as rejectWithdrawal,
  markWithdrawalPaidTx as markWithdrawalPaid,
  previewExitPayout,
  applyExitPayout,
  creditInterestForPayroll,
  revertPayrollInterest,
  interestCreditsOfRun,
  getInterestCredits,
  getAccountByEmployee,
  getAllAccounts,
  getAccountsSummary,
  getContributionHistory,
  getWithdrawals,
  getWithdrawal,
  getWithdrawalsByEmployee,
};
