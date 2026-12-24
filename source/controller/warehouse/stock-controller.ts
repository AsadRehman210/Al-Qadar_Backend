import { Request, Response } from "express";
import * as stockLevelService from "../../service/warehouse/stock-level-service";
import { StockStatus } from "../../service/warehouse/stock-level-service";
import { success, error, pagination } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { buildScopeFilter, resolveTenantScope, RequestUser } from "../../utility/helper/tenant-scope";
import * as stockCountService from "../../service/warehouse/stock-count-service";
import * as stockReportService from "../../service/warehouse/stock-report-service";
import { validateDateRange } from "../../utility/helper/input-guard";
import { errorText } from "../../utility/helper/error-text";

const pageOf = (q: { page?: string }) => (!q.page || isNaN(Number(q.page)) ? 1 : Math.max(1, Number(q.page)));
// limit=0 means every row (exports); anything else is a page size.
const limitOf = (q: { limit?: string }) =>
  q.limit === "all" ? 0 : q.limit === undefined || q.limit === "" || isNaN(Number(q.limit)) ? 10 : Math.max(0, Number(q.limit));

// error() turns input-guard messages into a plain "failed" answer.
const failure = (res: Response, err: any): Response =>
  res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, err?.message));

// GET /inventory/stock — variant x total qty x per-warehouse breakdown.
const getAll = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      merchantId?: string;
      search?: string;
      warehouseId?: string;
      variantId?: string;
      status?: StockStatus | string;
      includeInactive?: string;
    };
    const page = pageOf(query);
    const limit = limitOf(query);
    const filter = buildScopeFilter(user, query);

    const result = await stockLevelService.getStockView(filter, {
      search: query.search,
      warehouseId: query.warehouseId,
      variantId: query.variantId,
      status: query.status,
      includeInactive: query.includeInactive === "true",
      page,
      limit,
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit, result.summary));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// GET /inventory/stock/adjustment-history
const adjustmentHistory = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      merchantId?: string;
      variantId?: string;
      warehouseId?: string;
      fromDate?: string;
      toDate?: string;
      direction?: string;
    };
    const page = pageOf(query);
    const limit = limitOf(query);
    const filter = buildScopeFilter(user, query);
    const range = validateDateRange(query.fromDate, query.toDate);
    // Dates are the company's calendar days; the log is kept in real time.
    const { timezone } = await stockReportService.tenantTodayDate(filter);
    const nextDay = (ymd: string) => new Date(new Date(`${ymd}T00:00:00.000Z`).getTime() + 86400000).toISOString().slice(0, 10);

    const result = await stockLevelService.getAdjustmentHistory(filter, page, limit, {
      variantId: query.variantId,
      warehouseId: query.warehouseId,
      from: range.fromDate ? stockReportService.dayStartInTz(range.fromDate, timezone) : undefined,
      to: range.toDate ? stockReportService.dayStartInTz(nextDay(range.toDate), timezone) : undefined,
      direction: query.direction === "in" || query.direction === "out" ? query.direction : undefined,
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return failure(res, err);
  }
};

// GET /inventory/stock/summary — total SKUs/units/low-stock/out-of-stock cards.
const summary = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { adminId?: string; merchantId?: string; warehouseId?: string };
    const filter = buildScopeFilter(user, query);
    const result = await stockLevelService.getStockSummary(filter, query.warehouseId || undefined);
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// Physical count for one warehouse — books the differences (stock + journal).
const count = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await stockCountService.postCount(req.body, scope, user.id);
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

type ReportQuery = {
  page?: string;
  limit?: string;
  adminId?: string;
  merchantId?: string;
  warehouseId?: string;
  search?: string;
  fromDate?: string;
  toDate?: string;
  idleDays?: string;
};

// The three report endpoints answer with the usual pagination shape; the
// totals go in misc_data. An empty page is still a success — the totals
// (and the book balance) matter even when nothing matches.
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
      return failure(res, err);
    }
  };

// GET /inventory/stock/reports/valuation
const valuation = reportHandler((filter, q, page, limit) =>
  stockReportService.getValuation(filter, { warehouseId: q.warehouseId || undefined, search: q.search, page, limit })
);

// GET /inventory/stock/reports/movement
const movement = reportHandler((filter, q, page, limit) =>
  stockReportService.getMovementReport(filter, {
    warehouseId: q.warehouseId || undefined,
    search: q.search,
    fromDate: q.fromDate,
    toDate: q.toDate,
    page,
    limit,
  })
);

// GET /inventory/stock/reports/aging
const aging = reportHandler((filter, q, page, limit) =>
  stockReportService.getAgingReport(filter, {
    warehouseId: q.warehouseId || undefined,
    search: q.search,
    idleDays: q.idleDays === undefined || q.idleDays === "" ? undefined : Number(q.idleDays),
    page,
    limit,
  })
);

export { getAll, adjustmentHistory, summary, count, valuation, movement, aging };
