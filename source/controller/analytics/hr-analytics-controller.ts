import { Request, Response } from "express";
import * as hrAnalyticsService from "../../service/analytics/hr-analytics-service";
import * as hrReportService from "../../service/analytics/hr-report-service";

const pageOf = (q: { page?: string }) => (!q.page || isNaN(Number(q.page)) ? 1 : Math.max(1, Number(q.page)));
// limit=0 means every row (exports).
const limitOf = (q: { limit?: string }) =>
  q.limit === "all" ? 0 : q.limit === undefined || q.limit === "" || isNaN(Number(q.limit)) ? 10 : Math.max(0, Number(q.limit));
import { success, error, pagination } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { buildScopeFilter, RequestUser } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const getOverview = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; date?: string; departmentId?: string };
    const filter = buildScopeFilter(user, query);
    const result = await hrAnalyticsService.getOverview(filter, { date: query.date, departmentId: query.departmentId || undefined });
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getAttendanceTrend = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; days?: string };
    const filter = buildScopeFilter(user, query);
    const days = !query.days || isNaN(Number(query.days)) ? 14 : Math.min(366, Math.max(1, Math.round(Number(query.days))));
    const result = await hrAnalyticsService.getAttendanceTrend(filter, days);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getUnmarkedToday = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; date?: string; page?: string; limit?: string; departmentId?: string };
    const filter = buildScopeFilter(user, query);
    const page = pageOf(query);
    const limit = limitOf(query);
    const result = await hrAnalyticsService.getUnmarkedToday(filter, query.date, page, limit, query.departmentId || undefined);
    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getEmployeeSummary = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string };
    const filter = buildScopeFilter(user, query);
    const result = await hrAnalyticsService.getEmployeeSummary(filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const getOrgChart = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string };
    const filter = buildScopeFilter(user, query);
    const result = await hrAnalyticsService.getOrgChart(filter);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

type ReportQuery = {
  adminId?: string;
  merchantId?: string;
  fromDate?: string;
  toDate?: string;
  departmentId?: string;
  search?: string;
  page?: string;
  limit?: string;
};

// Report answers keep the usual pagination shape with totals in misc_data;
// an empty period is still a success (the totals are what matter).
const reportHandler =
  (run: (filter: Record<string, unknown>, q: ReportQuery, page: number, limit: number) => Promise<{ totalCount: number; result: unknown[]; summary: unknown }>) =>
  async (req: Request, res: Response): Promise<Response> => {
    try {
      const user = req.user as RequestUser;
      const query = req.query as ReportQuery;
      const page = pageOf(query);
      const limit = limitOf(query);
      const filter = buildScopeFilter(user, query);
      const result = await run(filter, query, page, limit);
      return res.json(pagination(result.result, result.totalCount, page, limit, result.summary));
    } catch (err) {
      return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
    }
  };

// GET /analytics/hr/reports/attendance-register
const attendanceRegister = reportHandler((filter, q, page, limit) =>
  hrReportService.getAttendanceRegister(filter, {
    fromDate: q.fromDate,
    toDate: q.toDate,
    departmentId: q.departmentId || undefined,
    search: q.search,
    page,
    limit,
  })
);

// GET /analytics/hr/reports/leave
const leaveReport = reportHandler((filter, q, page, limit) =>
  hrReportService.getLeaveReport(filter, { fromDate: q.fromDate, toDate: q.toDate, departmentId: q.departmentId || undefined, page, limit })
);

// GET /analytics/hr/reports/turnover
const turnover = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as ReportQuery;
    const filter = buildScopeFilter(user, query);
    const result = await hrReportService.getTurnover(filter, {
      fromDate: query.fromDate,
      toDate: query.toDate,
      departmentId: query.departmentId || undefined,
    });
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { getOverview, getAttendanceTrend, getUnmarkedToday, getEmployeeSummary, getOrgChart, attendanceRegister, leaveReport, turnover };
