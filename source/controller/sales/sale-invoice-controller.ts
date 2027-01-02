import { Request, Response } from "express";
import * as saleInvoiceService from "../../service/sales/sale-invoice-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { validateDateRange } from "../../utility/helper/input-guard";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

// Every existing frontend thunk in this codebase surfaces `response.message`
// (never `error_message`) as the toast text — so the actual per-variant
// shortfall has to be the primary message itself, not a detail field nothing
// reads.
const describeShortages = (shortages: saleInvoiceService.StockShortage[] | undefined): string => {
  const detail = (shortages || [])
    .map((s) => {
      const name = s.variantName || s.sku || s.variantId || "item";
      const batch = s.batchId ? " (this batch)" : "";
      return `${name}${batch}: ${s.available} available, requested ${s.requested}`;
    })
    .join("; ");
  return detail ? `${Messages.MSG_INSUFFICIENT_STOCK} ${detail}` : Messages.MSG_INSUFFICIENT_STOCK;
};

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.customerId || !req.body.warehouseId || !req.body.products?.length || !req.body.deliveryDate) {
      return res.json(missingError([["customerId", !req.body.customerId], ["warehouseId", !req.body.warehouseId], ["products", !req.body.products?.length], ["deliveryDate", !req.body.deliveryDate]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await saleInvoiceService.create(req.body, scope, resolveActorId(user));
    if (result.errorCode === "insufficient_stock") {
      return res.json(error(describeShortages(result.shortages), Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, result.result));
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
      search?: string;
      customerId?: string;
      deliveryStatus?: string;
      paymentStatus?: string;
      fromDate?: string;
      toDate?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await saleInvoiceService.getAll(filter, page, limit, {
      search: query.search,
      customerId: query.customerId,
      deliveryStatus: query.deliveryStatus,
      paymentStatus: query.paymentStatus,
      ...validateDateRange(query.fromDate, query.toDate),
    });

    if (!result.result.length) {
      return res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
    }
    return res.json(pagination(result.result, result.totalCount, page, limit));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// Accounts Receivable — every Sale Invoice still owed on or owing a refund
// back, sourced live from real invoices (see getReceivables' own comment).
const getReceivables = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; adminId?: string; merchantId?: string; search?: string; customerId?: string; asOf?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    // limit=all: every open row in one response (the Aging report buckets
    // all of them; a fixed page size silently dropped the rest).
    const limit = query.limit === "all"
      ? Number.MAX_SAFE_INTEGER
      : !query.limit || isNaN(Number(query.limit)) ? 20 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await saleInvoiceService.getReceivables(filter, page, limit, {
      search: query.search,
      customerId: query.customerId,
      asOf: query.asOf,
    });

    return res.json(
      success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, {
        result: result.result,
        total_records: result.totalCount,
        total_pages: Math.ceil(result.totalCount / limit) || 1,
        page_number: page,
        totalBalanceDue: result.totalBalanceDue,
        totalRefundDue: result.totalRefundDue,
      })
    );
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

// "Collected Tax" module — every Sale Invoice's output VAT, plus the true
// total across every matching invoice.
const getCollectedTaxReport = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      merchantId?: string;
      search?: string;
      customerId?: string;
      fromDate?: string;
      toDate?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await saleInvoiceService.getCollectedTaxReport(filter, page, limit, {
      search: query.search,
      customerId: query.customerId,
      ...validateDateRange(query.fromDate, query.toDate),
    });

    return res.json(
      success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, {
        result: result.result,
        total_records: result.totalCount,
        total_pages: Math.ceil(result.totalCount / limit) || 1,
        page_number: page,
        totalTaxAmount: result.totalTaxAmount,
      })
    );
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const get = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await saleInvoiceService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_SALE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    return res.json(success(Messages.MSG_DATA_FOUND, Enums.ErrorCode.success, result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const update = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await saleInvoiceService.update(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_SALE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_DELIVERY_STATUS, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "insufficient_stock") {
      return res.json(error(describeShortages(result.shortages), Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const updateDeliveryStatus = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.status) {
      return res.json(missingError([["status", !req.body.status]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await saleInvoiceService.updateDeliveryStatus(req.params.id, req.body.status, filter, resolveActorId(user), req.body.reason);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_SALE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_DELIVERY_STATUS, Enums.ErrorCode.failed));
    }
    if (result.errorCode === "insufficient_stock") {
      return res.json(error(describeShortages(result.shortages), Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const addPayment = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.date || !req.body.amount) {
      return res.json(missingError([["date", !req.body.date], ["amount", !req.body.amount]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await saleInvoiceService.addPayment(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_SALE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "exceeds_balance") {
      return res.json(error(Messages.MSG_PAYMENT_EXCEEDS_BALANCE, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const addRefund = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.date || !req.body.amount) {
      return res.json(missingError([["date", !req.body.date], ["amount", !req.body.amount]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await saleInvoiceService.addRefund(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_SALE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "exceeds_refund") {
      return res.json(error(Messages.MSG_REFUND_EXCEEDS_DUE, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const deleteByID = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await saleInvoiceService.deleteByID(
      req.params.id,
      filter,
      resolveActorId(user),
      (req.body?.reason as string) || (req.query.reason as string) || null
    );

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_SALE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_DELIVERY_STATUS, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, getReceivables, getCollectedTaxReport, update, updateDeliveryStatus, addPayment, addRefund, deleteByID };
