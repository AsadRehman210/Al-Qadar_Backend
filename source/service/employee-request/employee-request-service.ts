import { invalid, cleanText, nonNegative } from "../../utility/helper/input-guard";
import { blockedByMakerChecker } from "../account/account-service";
import { attachApproverNames } from "../../utility/helper/approver-names";
import { nextCode } from "../../utility/helper/sequence";
import mongoose from "mongoose";
import { EmployeeRequestModel, IEmployeeRequestModel } from "../../model/employee-request/employee-request-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { employeeRequestDto } from "../../utility/dtos/employee-request/employee-request-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/employee-request/employee-request-mapper";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { buildExactFilters, buildEmployeeOwnedSearch } from "../../utility/helper/list-query";

export interface EmployeeRequestListOptions {
  search?: string;
  status?: string;
  type?: string;
  employeeId?: string;
}

interface CreateRequestInput {
  type: string;
  employeeId: string;
  details?: Record<string, unknown>;
  summary?: string;
  appliedVia: "employee" | "hr";
}

type RequestErrorCode = "success" | "not_found" | "invalid_employee" | "invalid_status" | "maker_checker";

interface RequestResult {
  errorCode: RequestErrorCode;
  result: employeeRequestDto | null;
}

const inTenant = (scope: TenantScope) => ({
  adminId: scope.adminId,
  merchantId: scope.merchantId,
  isDeleted: { $ne: true },
});

const generateRequestNumber = async (scope: TenantScope): Promise<string> =>
  nextCode({ model: EmployeeRequestModel, field: "requestNumber", prefix: "REQ-", pad: 4, scope });

const findRequest = async (id: string, filter: Record<string, unknown>): Promise<IEmployeeRequestModel | null> => {
  return EmployeeRequestModel.findOne({ _id: id, ...filter, isDeleted: { $ne: true } });
};

// The ids the portals offer (admin/merchant Requests/requestsCatalog).
const REQUEST_TYPES = [
  "regularization", "overtime", "document", "resignation", "probation", "promotion", "short_leave", "shift_change",
  "travel", "asset_request", "profile_update", "training", "grievance", "disciplinary", "helpdesk",
];
const NUMBER_FIELDS = ["hours", "noticePeriodDays", "advanceAmount", "quantity", "cost"];
const DATE_FIELDS = ["date", "lastWorkingDate", "effectiveDate", "travelFrom", "travelTo"];

const validateRequest = (data: CreateRequestInput): void => {
  if (!REQUEST_TYPES.includes(String(data.type))) invalid("This request type is not available.");
  cleanText(data.summary, "Summary", { max: 500 });
  if (data.details === undefined || data.details === null) return;
  if (typeof data.details !== "object" || Array.isArray(data.details)) invalid("Request details are not valid.");
  for (const [key, value] of Object.entries(data.details)) {
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "string" && value.length > 2000) invalid("Each detail can be at most 2000 characters.");
    if (NUMBER_FIELDS.includes(key)) nonNegative(value, key.replace(/([A-Z])/g, " $1").toLowerCase().replace(/^./, (c) => c.toUpperCase()));
    if (DATE_FIELDS.includes(key) && Number.isNaN(new Date(value as string).getTime())) invalid("Please enter a valid date.");
  }
  const { travelFrom, travelTo } = data.details as { travelFrom?: string; travelTo?: string };
  if (travelFrom && travelTo && new Date(travelTo) < new Date(travelFrom)) invalid("Travel end date cannot be before the start date.");
};

const apply = async (data: CreateRequestInput, scope: TenantScope, createdBy: string): Promise<RequestResult> => {
  const employee = await EmployeeModel.findOne({ _id: data.employeeId, ...inTenant(scope) }).lean();
  if (!employee) return { errorCode: "invalid_employee", result: null };
  validateRequest(data);

  const requestNumber = await generateRequestNumber(scope);
  // No manager on file -> the manager step can never be taken by anyone
  // legitimate, so a self-service request goes straight to HR instead of
  // sitting in "Pending Manager" forever.
  // An HR-entered request is approved on entry — unless maker-checker is
  // on, then it waits for another HR user's approval.
  const hrNeedsChecker = data.appliedVia === "hr" && (await blockedByMakerChecker(scope, createdBy, createdBy));
  const isHr = data.appliedVia === "hr" && !hrNeedsChecker;
  const hasManager = Boolean(employee.managerEmployeeId);

  const request = await EmployeeRequestModel.create({
    requestNumber,
    type: data.type,
    employeeId: data.employeeId,
    managerId: employee.managerEmployeeId || null,
    details: data.details || {},
    summary: data.summary || null,
    appliedVia: data.appliedVia,
    status: isHr ? "Approved" : hrNeedsChecker ? "Pending HR" : hasManager ? "Pending Manager" : "Pending HR",
    managerApproval: isHr || hrNeedsChecker
      ? { status: "Skipped", comments: "Created directly by HR — manager approval not required." }
      : hasManager
        ? { status: "Pending" }
        : { status: "Skipped", comments: "Employee has no manager — sent straight to HR." },
    hrApproval: isHr
      ? { status: "Approved", approvedBy: new mongoose.Types.ObjectId(createdBy), approvedOn: new Date(), comments: "Auto-approved (HR entry)." }
      : { status: "Pending" },
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(request) };
};

const managerApprove = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<RequestResult> => {
  const request = await findRequest(id, filter);
  if (!request) return { errorCode: "not_found", result: null };
  if (request.status !== "Pending Manager") return { errorCode: "invalid_status", result: null };
  if (await blockedByMakerChecker(request, request.createdBy, approverId)) return { errorCode: "maker_checker", result: null };

  request.managerApproval = {
    status: "Approved",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  request.status = "Pending HR";
  await request.save();
  return { errorCode: "success", result: mapDbToDto(request) };
};

const managerReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<RequestResult> => {
  const request = await findRequest(id, filter);
  if (!request) return { errorCode: "not_found", result: null };
  if (request.status !== "Pending Manager") return { errorCode: "invalid_status", result: null };

  request.managerApproval = {
    status: "Rejected",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  request.status = "Rejected";
  await request.save();
  return { errorCode: "success", result: mapDbToDto(request) };
};

const hrApprove = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<RequestResult> => {
  const request = await findRequest(id, filter);
  if (!request) return { errorCode: "not_found", result: null };
  if (request.status !== "Pending HR") return { errorCode: "invalid_status", result: null };
  // With maker-checker on, whoever raised the request can't approve it.
  if (await blockedByMakerChecker(request, request.createdBy, approverId)) return { errorCode: "maker_checker", result: null };

  request.hrApproval = {
    status: "Approved",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  request.status = "Approved";
  await request.save();
  return { errorCode: "success", result: mapDbToDto(request) };
};

const hrReject = async (
  id: string,
  filter: Record<string, unknown>,
  approverId: string,
  comments?: string
): Promise<RequestResult> => {
  const request = await findRequest(id, filter);
  if (!request) return { errorCode: "not_found", result: null };
  if (request.status !== "Pending HR") return { errorCode: "invalid_status", result: null };

  request.hrApproval = {
    status: "Rejected",
    approvedBy: new mongoose.Types.ObjectId(approverId),
    approvedOn: new Date(),
    comments: comments || null,
  };
  request.status = "Rejected";
  await request.save();
  return { errorCode: "success", result: mapDbToDto(request) };
};

const cancel = async (id: string, filter: Record<string, unknown>): Promise<RequestResult> => {
  const request = await findRequest(id, filter);
  if (!request) return { errorCode: "not_found", result: null };
  if (request.status === "Rejected" || request.status === "Cancelled") {
    return { errorCode: "invalid_status", result: null };
  }

  request.status = "Cancelled";
  await request.save();
  return { errorCode: "success", result: mapDbToDto(request) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: EmployeeRequestListOptions = {}
): Promise<{ totalCount: number; result: employeeRequestDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    isDeleted: { $ne: true },
    ...(await buildEmployeeOwnedSearch(options.search, ["requestNumber"], filter)),
    ...buildExactFilters(options as Record<string, unknown>, {
      status: "status",
      type: "type",
      employeeId: "employeeId",
    }),
  };

  const data = await EmployeeRequestModel.find(query)
    .populate({
      path: "employeeId",
      select: "first_name last_name employeeCode departmentId",
      populate: { path: "departmentId", select: "name" },
    })
    .populate("managerId", "first_name last_name")
    .skip(startIndex)
    .limit(limit)
    .sort({ _id: -1 })
    .lean();
  const count = await EmployeeRequestModel.countDocuments(query);

  return { totalCount: count, result: await attachApproverNames(mapDbListToDtoList(data)) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<employeeRequestDto | null> => {
  const data = await findRequest(id, filter);
  return data ? attachApproverNames(mapDbToDto(data)) : null;
};

interface EmployeeRequestSummary {
  total: number;
  pendingManager: number;
  pendingHr: number;
  approved: number;
  rejected: number;
}

// Tenant-wide counts by status, independent of pagination/search — used for
// the list page's stat cards and the manager/HR approval shortcut banners.
const getSummary = async (filter: Record<string, unknown>): Promise<EmployeeRequestSummary> => {
  const base = { ...filter, isDeleted: { $ne: true } };
  const [total, pendingManager, pendingHr, approved, rejected] = await Promise.all([
    EmployeeRequestModel.countDocuments(base),
    EmployeeRequestModel.countDocuments({ ...base, status: "Pending Manager" }),
    EmployeeRequestModel.countDocuments({ ...base, status: "Pending HR" }),
    EmployeeRequestModel.countDocuments({ ...base, status: "Approved" }),
    EmployeeRequestModel.countDocuments({ ...base, status: "Rejected" }),
  ]);
  return { total, pendingManager, pendingHr, approved, rejected };
};

const getByEmployee = async (employeeId: string, filter: Record<string, unknown>): Promise<employeeRequestDto[]> => {
  const data = await EmployeeRequestModel.find({ employeeId, ...filter, isDeleted: { $ne: true } }).sort({ _id: -1 }).lean();
  return attachApproverNames(mapDbListToDtoList(data));
};

export {
  apply,
  managerApprove,
  managerReject,
  hrApprove,
  hrReject,
  cancel,
  getAll,
  getSummary,
  get,
  getByEmployee,
};
