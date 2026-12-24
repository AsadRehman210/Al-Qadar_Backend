// Demo HR data for UI stress-testing (long names, many rows).
// Usage: yarn seed:hr-demo
// Optional: HR_SEED_ADMIN_ID=<mongoId>  HR_SEED_RESET=1 (delete prior HRSEED-* rows first)
import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import { AccountModel } from "../../model/account/account-model";
import { AccountRole, AccountStatus } from "../helper/constants/enum";
import { DepartmentModel } from "../../model/department/department-model";
import { DesignationModel } from "../../model/designation/designation-model";
import { EmployeeModel, DEFAULT_WEEKLY_SCHEDULE } from "../../model/employee/employee-model";
import { LeaveTypeModel } from "../../model/leave/leave-type-model";
import { LeaveModel } from "../../model/leave/leave-model";
import { AttendancePolicyModel } from "../../model/attendance/attendance-policy-model";
import { AttendanceModel } from "../../model/attendance/attendance-model";
import { HolidayModel } from "../../model/holiday/holiday-model";
import { SalaryModel } from "../../model/salary/salary-model";
import { LoanModel } from "../../model/loan/loan-model";
import { EmployeeRequestModel } from "../../model/employee-request/employee-request-model";
import { ExpenseModel } from "../../model/expense/expense-model";
import { SpecialPaymentTypeModel } from "../../model/payroll/special-payment-type-model";
import { SpecialPaymentModel } from "../../model/payroll/special-payment-model";
import { PFPolicyModel } from "../../model/provident-fund/pf-policy-model";
import { JobModel } from "../../model/recruitment/job-model";
import { CandidateModel } from "../../model/recruitment/candidate-model";
import { OnboardingTemplateModel } from "../../model/onboarding/onboarding-template-model";
import { OnboardingModel } from "../../model/onboarding/onboarding-model";

const PREFIX = "HRSEED-";

const pad = (n: number, w = 3) => String(n).padStart(w, "0");
const daysAgo = (n: number) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - n);
  return d;
};

const DEPT_NAMES = [
  "Human Resources Operations Excellence Division",
  "Finance Accounting Treasury Control Unit",
  "Information Technology Infrastructure Services",
  "Sales Business Development Middle East Region",
  "Warehouse Logistics Supply Chain Operations",
  "Customer Success Support Experience Center",
];

const DESIG_TITLES = [
  "Senior Operations Manager Regional Lead",
  "Associate Director People Experience",
  "Principal Software Engineer Platform",
  "Senior Accountant Financial Reporting",
  "Warehouse Supervisor Shift Operations",
  "Sales Executive Enterprise Accounts",
  "HR Business Partner Talent Acquisition",
  "Payroll Specialist Compensation Benefits",
  "Logistics Coordinator Fleet Management",
  "Customer Success Manager Key Accounts",
  "IT Support Engineer Desktop Services",
  "Junior Analyst Business Intelligence",
];

const LEAVE_TYPES = [
  { name: `${PREFIX}Annual Leave Entitlement Full Year`, daysPerYear: 21 },
  { name: `${PREFIX}Sick Leave Medical Absence`, daysPerYear: 15 },
  { name: `${PREFIX}Emergency Personal Leave Short Notice`, daysPerYear: 5 },
  { name: `${PREFIX}Maternity Leave Extended Benefit`, daysPerYear: 70, gender: "female" },
  { name: `${PREFIX}Paternity Leave Family Support`, daysPerYear: 3, gender: "male" },
  { name: `${PREFIX}Unpaid Leave Temporary Absence`, daysPerYear: 30, paid: false },
  { name: `${PREFIX}Study Examination Leave`, daysPerYear: 10 },
  { name: `${PREFIX}Hajj Pilgrimage Leave Religious`, daysPerYear: 15 },
];

const FIRST = [
  "Abdullah", "Mohammed", "Fatima", "Aisha", "Omar", "Sara", "Khalid", "Noura",
  "Hassan", "Layla", "Yousef", "Huda", "Ibrahim", "Maryam", "Faisal", "Reem",
];
const LAST = [
  "Al-Harbi International Operations",
  "Al-Qahtani Business Solutions Group",
  "Al-Mutairi Enterprise Services",
  "Al-Dosari Regional Leadership",
  "Al-Otaibi Strategic Partnerships",
  "Al-Zahrani Corporate Affairs",
];

async function resetSeed(adminId: mongoose.Types.ObjectId) {
  const tenant = { adminId, merchantId: null as null };
  const empIds = await EmployeeModel.find({ ...tenant, employeeCode: new RegExp(`^${PREFIX}`) }).distinct("_id");
  await Promise.all([
    LeaveModel.deleteMany({ ...tenant, leaveNumber: new RegExp(`^${PREFIX}`) }),
    AttendanceModel.deleteMany({ ...tenant, employeeId: { $in: empIds } }),
    SalaryModel.deleteMany({ ...tenant, employeeId: { $in: empIds } }),
    LoanModel.deleteMany({ ...tenant, loanNumber: new RegExp(`^${PREFIX}`) }),
    EmployeeRequestModel.deleteMany({ ...tenant, requestNumber: new RegExp(`^${PREFIX}`) }),
    ExpenseModel.deleteMany({ ...tenant, expenseNumber: new RegExp(`^${PREFIX}`) }),
    SpecialPaymentModel.deleteMany({ ...tenant, notes: new RegExp(`^${PREFIX}`) }),
    SpecialPaymentTypeModel.deleteMany({ ...tenant, name: new RegExp(`^${PREFIX}`) }),
    CandidateModel.deleteMany({ ...tenant, email: new RegExp(`@hrseed\\.demo$`) }),
    JobModel.deleteMany({ ...tenant, title: new RegExp(`^${PREFIX}`) }),
    OnboardingModel.deleteMany({ ...tenant, employeeId: { $in: empIds } }),
    OnboardingTemplateModel.deleteMany({ ...tenant, label: new RegExp(`^${PREFIX}`) }),
    HolidayModel.deleteMany({ ...tenant, name: new RegExp(`^${PREFIX}`) }),
    LeaveTypeModel.deleteMany({ ...tenant, name: new RegExp(`^${PREFIX}`) }),
    AttendancePolicyModel.deleteMany({ ...tenant, name: new RegExp(`^${PREFIX}`) }),
    PFPolicyModel.deleteMany({ ...tenant }),
    EmployeeModel.deleteMany({ ...tenant, employeeCode: new RegExp(`^${PREFIX}`) }),
    DesignationModel.deleteMany({ ...tenant, code: new RegExp(`^${PREFIX}`) }),
    DepartmentModel.deleteMany({ ...tenant, departmentCode: new RegExp(`^${PREFIX}`) }),
  ]);
  console.log("HR_SEED_RESET: cleared previous HRSEED-* data");
}

const run = async (): Promise<void> => {
  const dbAddress = process.env.DB_ADDRESS || "mongodb://localhost:27017/genaric_code_auth";
  await mongoose.connect(dbAddress);

  const admin =
    (process.env.HR_SEED_ADMIN_ID
      ? await AccountModel.findById(process.env.HR_SEED_ADMIN_ID)
      : null) ||
    (await AccountModel.findOne({ role: AccountRole.admin, status: AccountStatus.active }).sort({ _id: 1 }));

  if (!admin) {
    console.error("No active admin account found. Set HR_SEED_ADMIN_ID or create an admin first.");
    await mongoose.disconnect();
    process.exitCode = 1;
    return;
  }

  const adminId = admin._id as mongoose.Types.ObjectId;
  const scope = { adminId, merchantId: null as null };
  console.log(`Seeding HR demo for admin ${admin.email || adminId}`);

  if (process.env.HR_SEED_RESET === "1") await resetSeed(adminId);

  const existingEmp = await EmployeeModel.countDocuments({
    ...scope,
    employeeCode: new RegExp(`^${PREFIX}`),
  });
  if (existingEmp > 0 && process.env.HR_SEED_RESET !== "1") {
    console.log(`Already have ${existingEmp} HRSEED employees. Re-run with HR_SEED_RESET=1 to recreate.`);
    await mongoose.disconnect();
    return;
  }

  const counts: Record<string, number> = {};

  // Departments
  const depts = [];
  for (let i = 0; i < DEPT_NAMES.length; i++) {
    const d = await DepartmentModel.create({
      name: `${PREFIX}${DEPT_NAMES[i]}`,
      departmentCode: `${PREFIX}D${pad(i + 1, 2)}`,
      description: `Seeded department for overflow UI testing — ${DEPT_NAMES[i]}`,
      location: `Building ${i + 1} Floor ${i + 2} Wing North`,
      status: "Active",
      ...scope,
      createdBy: adminId,
    });
    depts.push(d);
  }
  counts.departments = depts.length;

  // Designations (2 per dept)
  const desigs = [];
  for (let i = 0; i < DESIG_TITLES.length; i++) {
    const dept = depts[i % depts.length];
    const levels = ["C-Level", "Director", "Manager", "Supervisor", "Staff", "Intern"] as const;
    const d = await DesignationModel.create({
      title: `${PREFIX}${DESIG_TITLES[i]}`,
      code: `${PREFIX}JG${pad(i + 1, 2)}`,
      shortName: `JG${pad(i + 1, 2)}`,
      departmentId: dept._id,
      level: levels[i % levels.length],
      grade: `G${(i % 8) + 1}`,
      minSalary: 4000 + i * 500,
      maxSalary: 12000 + i * 800,
      currency: "SAR",
      status: "Active",
      ...scope,
      createdBy: adminId,
    });
    desigs.push(d);
  }
  counts.designations = desigs.length;

  // Leave types
  const leaveTypes = [];
  for (const lt of LEAVE_TYPES) {
    leaveTypes.push(
      await LeaveTypeModel.create({
        name: lt.name,
        daysPerYear: lt.daysPerYear,
        carryForward: 5,
        paid: lt.paid !== false,
        requiresDocument: false,
        minNoticeDays: 1,
        maxDaysAtOnce: 15,
        applicableGender: (lt as { gender?: string }).gender || "all",
        status: "Active",
        ...scope,
        createdBy: adminId,
      } as any),
    );
  }
  counts.leaveTypes = leaveTypes.length;

  // Attendance policy
  await AttendancePolicyModel.create({
    name: `${PREFIX}Standard Attendance Policy Regional Offices`,
    implementedDate: daysAgo(120),
    endDate: null,
    salaryCalculationDays: 30,
    notes: "Seeded policy for HR demo — late grace and manager approvals disabled",
    rules: {
      alwaysPresent: false,
      lateGraceMinutes: 15,
      earlyGraceMinutes: 10,
      deductionPerMinute: 0,
      managerApprovalEnabled: false,
    },
    ...scope,
    createdBy: adminId,
  });
  counts.attendancePolicies = 1;

  // PF policy (upsert-like: one per tenant)
  await PFPolicyModel.findOneAndUpdate(
    { ...scope },
    {
      $set: {
        employeeRate: 5,
        employerRate: 5,
        employerContributionMultiplier: 1,
        minServiceMonths: 12,
        vestingYears: 5,
        interestRate: 0,
        createdBy: adminId,
      },
    },
    { upsert: true, returnDocument: "after" },
  );
  counts.pfPolicies = 1;

  // Special payment types
  const spTypes = [];
  for (const name of [
    `${PREFIX}Ramadan Bonus Discretionary Award`,
    `${PREFIX}Performance Incentive Quarterly`,
    `${PREFIX}Housing Allowance Adjustment`,
    `${PREFIX}Relocation Support Package`,
  ]) {
    spTypes.push(
      await SpecialPaymentTypeModel.create({
        name,
        description: `${name} description for overflow UI testing`,
        amountMode: "fixed",
        amountValue: 1500,
        ...scope,
        createdBy: adminId,
      }),
    );
  }
  counts.specialPaymentTypes = spTypes.length;

  // Holidays
  const year = new Date().getFullYear();
  for (let i = 0; i < 12; i++) {
    await HolidayModel.create({
      name: `${PREFIX}Company Holiday Observance Number ${i + 1}`,
      date: new Date(Date.UTC(year, i, 10 + (i % 5))),
      type: i % 3 === 0 ? "Public" : i % 3 === 1 ? "Company" : "Optional",
      recurring: false,
      ...scope,
      createdBy: adminId,
    });
  }
  counts.holidays = 12;

  // Onboarding templates (task checklist items)
  const templates = [];
  const cats = ["documentation", "it_access", "workplace", "payroll"] as const;
  for (let i = 0; i < 4; i++) {
    templates.push(
      await OnboardingTemplateModel.create({
        label: `${PREFIX}Onboarding Checklist Template Phase ${i + 1}`,
        category: cats[i],
        required: i < 2,
        active: true,
        order: i + 1,
        ...scope,
        createdBy: adminId,
      }),
    );
  }
  counts.onboardingTemplates = templates.length;

  // Employees + salary
  const employees = [];
  for (let i = 0; i < 50; i++) {
    const dept = depts[i % depts.length];
    const desig = desigs[i % desigs.length];
    const first = FIRST[i % FIRST.length];
    const last = LAST[i % LAST.length];
    const emp = await EmployeeModel.create({
      employeeCode: `${PREFIX}E${pad(i + 1)}`,
      first_name: `${first} ${PREFIX}Seed`,
      last_name: last,
      email: `hrseed.emp${pad(i + 1)}@hrseed.demo`,
      phone: `+9665${String(10000000 + i).slice(0, 8)}`,
      gender: i % 2 === 0 ? "male" : "female",
      departmentId: dept._id,
      designationId: desig._id,
      joining_date: daysAgo(200 - (i % 150)),
      work_location: `Riyadh HQ Tower Floor ${(i % 12) + 1}`,
      employment_type: i % 5 === 0 ? "contract" : "permanent",
      status: i % 17 === 0 ? "probation" : "active",
      weekly_schedule: DEFAULT_WEEKLY_SCHEDULE,
      ...scope,
      createdBy: adminId,
    });
    employees.push(emp);

    const basic = 5000 + (i % 20) * 750;
    const allowances = { hra: 1000, transport_allowance: 500, medical_allowance: 300 };
    const deductions = { provident_fund: Math.round(basic * 0.05), tax: 200 };
    const gross = basic + 1000 + 500 + 300;
    const net = gross - deductions.provident_fund - deductions.tax;
    await SalaryModel.create({
      employeeId: emp._id,
      basic_salary: basic,
      allowances,
      deductions,
      tax_percentage: 0,
      pf_percentage: 5,
      gross_salary: gross,
      net_salary: net,
      bank_name: "Al Rajhi Bank Corporate Payroll Account",
      branch_name: "King Fahd Road Main Branch Riyadh",
      account_no: `SA${pad(i + 1, 10)}`,
      pf_number: `${PREFIX}PF${pad(i + 1)}`,
      payment_status: "pending",
      effective_from: daysAgo(180),
      effective_to: null,
      salary_notes: `${PREFIX}Salary package for overflow UI testing employee ${i + 1}`,
      ...scope,
      createdBy: adminId,
    });
  }
  counts.employees = employees.length;
  counts.salaries = employees.length;

  // Attendance — 14 weekdays × first 20 employees
  let attCount = 0;
  const attSample = employees.slice(0, 20);
  for (let day = 1; day <= 20; day++) {
    const date = daysAgo(day);
    const wd = date.getUTCDay(); // 0 Sun … 5 Fri 6 Sat — Fri/Sat off in DEFAULT schedule
    if (wd === 5 || wd === 6) continue;
    for (const emp of attSample) {
      try {
        await AttendanceModel.create({
          employeeId: emp._id,
          date,
          status: day % 9 === 0 ? "Absent" : day % 7 === 0 ? "Half-day" : "Present",
          checkIn: "09:0" + String(day % 5),
          checkOut: "18:0" + String(day % 4),
          shiftType: "Day",
          overtimeHours: day % 6 === 0 ? 1.5 : 0,
          lateMinutes: day % 5 === 0 ? 12 : 0,
          notes: day % 8 === 0 ? `${PREFIX}Late arrival due to traffic congestion downtown` : null,
          ...scope,
          createdBy: adminId,
        });
        attCount += 1;
      } catch {
        /* unique index skip */
      }
    }
  }
  counts.attendance = attCount;

  // Leaves
  let leaveCount = 0;
  for (let i = 0; i < 25; i++) {
    const emp = employees[i % employees.length];
    const lt = leaveTypes[i % leaveTypes.length];
    const from = daysAgo(40 + i * 2);
    const to = new Date(from);
    to.setUTCDate(to.getUTCDate() + (i % 3));
    await LeaveModel.create({
      leaveNumber: `${PREFIX}LV${pad(i + 1)}`,
      employeeId: emp._id,
      leaveTypeId: lt._id,
      fromDate: from,
      toDate: to,
      days: (i % 3) + 1,
      halfDay: "full",
      reason: `${PREFIX}Personal travel and family obligations requiring extended absence from office duties`,
      appliedVia: i % 2 === 0 ? "hr" : "employee",
      status: i % 4 === 0 ? "Pending HR" : i % 4 === 1 ? "Pending Manager" : "Approved",
      appliedAt: daysAgo(42 + i),
      managerApproval: { status: i % 4 === 1 ? "Pending" : "Approved" },
      hrApproval: { status: i % 4 === 0 ? "Pending" : "Approved" },
      ...scope,
      createdBy: adminId,
    });
    leaveCount += 1;
  }
  counts.leaves = leaveCount;

  // Employee requests
  for (let i = 0; i < 15; i++) {
    const emp = employees[i + 5];
    await EmployeeRequestModel.create({
      requestNumber: `${PREFIX}REQ${pad(i + 1)}`,
      type: i % 3 === 0 ? "Letter" : i % 3 === 1 ? "Asset" : "Other",
      employeeId: emp._id,
      summary: `${PREFIX}Request for salary certificate and employment verification letter for bank mortgage application`,
      details: { note: "Seeded request for UI overflow testing with long summary text" },
      appliedVia: "hr",
      status: i % 3 === 0 ? "Pending Manager" : "Approved",
      ...scope,
      createdBy: adminId,
    });
  }
  counts.requests = 15;

  // Expenses
  for (let i = 0; i < 10; i++) {
    const emp = employees[i + 2];
    await ExpenseModel.create({
      expenseNumber: `${PREFIX}EXP${pad(i + 1)}`,
      employeeId: emp._id,
      expenseType: "Travel",
      expenseDate: daysAgo(15 + i),
      amount: 250 + i * 75,
      currency: "SAR",
      paymentMethod: "Cash",
      description: `${PREFIX}Client visit travel reimbursement including taxi hotel and meals for extended business trip`,
      appliedVia: "hr",
      approvalStatus: i % 2 === 0 ? "Approved" : "Pending HR",
      paymentStatus: "Pending",
      ...scope,
      createdBy: adminId,
    });
  }
  counts.expenses = 10;

  // Loans
  for (let i = 0; i < 10; i++) {
    const emp = employees[i + 8];
    const amount = 5000 + i * 1000;
    await LoanModel.create({
      loanNumber: `${PREFIX}LN${pad(i + 1)}`,
      employeeId: emp._id,
      loanType: i % 2 === 0 ? "EMI Loan" : "Advance Salary",
      loanPurpose: "Personal",
      loanAmount: amount,
      interestPercent: 0,
      numberOfInstallments: 6,
      monthlyDeduction: Math.round(amount / 6),
      appliedVia: "hr",
      status: i % 3 === 0 ? "Pending HR" : "Approved",
      ...scope,
      createdBy: adminId,
    });
  }
  counts.loans = 10;

  // Special payments
  for (let i = 0; i < 2; i++) {
    const slice = employees.slice(i * 10, i * 10 + 8);
    const targets = slice.map((e) => ({
      employeeId: e._id,
      amount: 1000 + i * 250,
      paymentStatus: "Pending" as const,
    }));
    await SpecialPaymentModel.create({
      title: `${PREFIX}Bulk Discretionary Payment Batch ${i + 1}`,
      typeId: spTypes[i % spTypes.length]._id,
      target: "custom",
      customEmployeeIds: slice.map((e) => e._id),
      notes: `${PREFIX}Bulk discretionary payment batch ${i + 1} for overflow UI testing`,
      employees: targets,
      totalAmount: targets.reduce((s, t) => s + t.amount, 0),
      status: "Draft",
      ...scope,
      createdBy: adminId,
    });
  }
  counts.specialPayments = 2;

  // Recruitment jobs + candidates
  const jobs = [];
  for (let i = 0; i < 3; i++) {
    const job = await JobModel.create({
      jobCode: `${PREFIX}JOB${pad(i + 1, 2)}`,
      title: `${PREFIX}Open Role Senior Specialist Position ${i + 1}`,
      departmentId: depts[i]._id,
      designationId: desigs[i]._id,
      openings: 2,
      status: "Open",
      description: `${PREFIX}Long job description for UI testing including responsibilities collaboration and regional travel requirements across KSA offices`,
      ...scope,
      createdBy: adminId,
    });
    jobs.push(job);
  }
  counts.jobs = jobs.length;

  for (let i = 0; i < 8; i++) {
    await CandidateModel.create({
      jobId: jobs[i % jobs.length]._id,
      name: `${FIRST[i]} ${LAST[i % LAST.length]} Candidate`,
      email: `candidate${pad(i + 1)}@hrseed.demo`,
      phone: `+9665${String(20000000 + i).slice(0, 8)}`,
      currentCompany: `Previous Employer International Holdings Group ${i + 1}`,
      stage: i % 3 === 0 ? "Interview" : "Applied",
      ...scope,
      createdBy: adminId,
    });
  }
  counts.candidates = 8;

  // Onboarding for newest 5 employees
  for (let i = 0; i < 5; i++) {
    const emp = employees[employees.length - 1 - i];
    await OnboardingModel.create({
      employeeId: emp._id,
      joiningDate: emp.joining_date || daysAgo(10),
      status: "In Progress",
      tasks: templates.map((tpl) => ({
        templateId: tpl._id,
        label: tpl.label,
        category: tpl.category,
        required: tpl.required,
        done: false,
      })),
      ...scope,
      createdBy: adminId,
    });
  }
  counts.onboardings = 5;

  console.log("HR seed complete:", counts);
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error("Failed to seed HR demo:", err?.message || err);
  await mongoose.disconnect();
  process.exitCode = 1;
});
