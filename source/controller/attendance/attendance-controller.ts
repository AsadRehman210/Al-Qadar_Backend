import { Request, Response } from "express";
import * as attendanceService from "../../service/attendance/attendance-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { ownEmployeeId } from "../../utility/helper/own-data";
import { errorText } from "../../utility/helper/error-text";

export const attendanceError = (errorCode: string): { message: string; code: Enums.ErrorCode } | null => {
  switch (errorCode) {
    case "already_marked":
      return { message: Messages.MSG_ATTENDANCE_ALREADY_MARKED, code: Enums.ErrorCode.duplicate_entry };
    case "invalid_employee":
      return { message: Messages.MSG_EMPLOYEE_NOT_EXIST, code: Enums.ErrorCode.invalid_id };
    case "not_found":
      return { message: Messages.MSG_NO_RECORD, code: Enums.ErrorCode.not_exist };
    case "future_date":
      return { message: Messages.MSG_ATTENDANCE_FUTURE_DATE, code: Enums.ErrorCode.failed };
    case "before_joining":
      return { message: Messages.MSG_ATTENDANCE_BEFORE_JOINING, code: Enums.ErrorCode.failed };
    case "after_exit":
      return { message: Messages.MSG_ATTENDANCE_AFTER_EXIT, code: Enums.ErrorCode.failed };
    case "leave_day":
      return { message: Messages.MSG_ATTENDANCE_LEAVE_DAY, code: Enums.ErrorCode.failed };
    case "invalid_time":
      return { message: Messages.MSG_ATTENDANCE_INVALID_TIME, code: Enums.ErrorCode.failed };
    case "payroll_locked":
      return {
        message: "This month's payroll for this employee is already submitted, approved or paid. Reject, cancel or reverse that payroll run first, then change the attendance.",
        code: Enums.ErrorCode.failed,
      };
    default:
      return null;
  }
};

const mark = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.employeeId || !req.body.date) {
      return res.json(missingError([["employeeId", !req.body.employeeId], ["date", !req.body.date]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await attendanceService.markAttendance(req.body, scope, user.id);

    const markErr = attendanceError(result.errorCode);
    if (markErr) return res.json(error(markErr.message, markErr.code));
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const markBulk = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { employeeIds, startDate, endDate } = req.body;
    if (!Array.isArray(employeeIds) || !employeeIds.length || !startDate || !endDate) {
      return res.json(missingError([["employeeIds", !Array.isArray(employeeIds)], ["employeeIds", !employeeIds?.length], ["startDate", !startDate], ["endDate", !endDate]]));
    }

    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const { records, skipped } = await attendanceService.markAttendanceBulk(req.body, scope, user.id);
    const message = `Attendance saved: ${records.length}. Skipped: ${skipped.alreadyMarked} already marked, ${skipped.offDay} weekly off or holiday, ${skipped.other} not allowed.`;

    return res.json(success(message, Enums.ErrorCode.success, records));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      merchantId?: string;
      employeeId?: string;
      startDate?: string;
      endDate?: string;
      month?: string;
      year?: string;
      status?: string;
      search?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const own = ownEmployeeId(user);
    const result = await attendanceService.getAll(filter, own ? { ...query, employeeId: own, search: undefined } : query, page, limit);

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getTodayStats = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendanceService.getTodayStats(filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getSummary = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { month, year } = req.query as { month?: string; year?: string };
    if (!month || !year) {
      return res.json(missingError([["month", !month], ["year", !year]]));
    }

    if (!(Number.isInteger(Number(month)) && Number(month) >= 1 && Number(month) <= 12 && /^(19|20)\d\d$/.test(year))) {
      return res.json(error("Choose a valid month and year.", Enums.ErrorCode.exception));
    }

    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendanceService.getSummary(req.params.employeeId, month, year, filter);

    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendanceService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await attendanceService.update(req.params.id, req.body, filter, scope);

    const updateErr = attendanceError(result.errorCode);
    if (updateErr) return res.json(error(updateErr.message, updateErr.code));
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const deleteByID = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const outcome = await attendanceService.deleteByID(req.params.id, filter);

    if (outcome !== "success") {
      const delErr = attendanceError(outcome);
      return res.json(delErr ? error(delErr.message, delErr.code) : error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DELETE_SUCCESS, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { mark, markBulk, getAll, getSummary, getTodayStats, get, update, deleteByID };
