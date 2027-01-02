import { Request, Response } from "express";
import * as purchaseInvoiceService from "../../service/purchase/purchase-invoice-service";
import { success, error, pagination, missingError } from "../../utility/helper/common";
import { validateDateRange } from "../../utility/helper/input-guard";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { resolveTenantScope, buildScopeFilter, RequestUser, resolveActorId } from "../../utility/helper/tenant-scope";
import { errorText } from "../../utility/helper/error-text";

const create = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.supplierId || !req.body.warehouseId || !req.body.products?.length) {
      return res.json(missingError([["supplierId", !req.body.supplierId], ["warehouseId", !req.body.warehouseId], ["products", !req.body.products?.length]]));
    }
    const user = req.user as RequestUser;
    const scope = resolveTenantScope(user, req.body);
    const result = await purchaseInvoiceService.create(req.body, scope, resolveActorId(user));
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
      supplierId?: string;
      status?: string;
      paymentStatus?: string;
      fromDate?: string;
      toDate?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await purchaseInvoiceService.getAll(filter, page, limit, {
      search: query.search,
      supplierId: query.supplierId,
      status: query.status,
      paymentStatus: typeof query.paymentStatus === "string" ? query.paymentStatus : undefined,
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

// Accounts Payable — every Purchase Invoice still owed to the supplier or
// owing a refund back, sourced live from real invoices (see getPayables'
// own comment).
const getPayables = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as { page?: string; limit?: string; adminId?: string; merchantId?: string; search?: string; supplierId?: string; asOf?: string };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    // limit=all: every open row in one response (the Aging report buckets
    // all of them; a fixed page size silently dropped the rest).
    const limit = query.limit === "all"
      ? Number.MAX_SAFE_INTEGER
      : !query.limit || isNaN(Number(query.limit)) ? 20 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await purchaseInvoiceService.getPayables(filter, page, limit, {
      search: query.search,
      supplierId: query.supplierId,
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

// "Recoverable Tax" module — every Received invoice whose tax is a real
// input-VAT credit, plus the true total across every matching invoice.
const getRecoverableTaxReport = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    const query = req.query as {
      page?: string;
      limit?: string;
      adminId?: string;
      merchantId?: string;
      search?: string;
      supplierId?: string;
      fromDate?: string;
      toDate?: string;
    };
    const page = !query.page || isNaN(Number(query.page)) ? 1 : Number(query.page);
    const limit = !query.limit || isNaN(Number(query.limit)) ? 10 : Number(query.limit);

    const filter = buildScopeFilter(user, query);
    const result = await purchaseInvoiceService.getRecoverableTaxReport(filter, page, limit, {
      search: query.search,
      supplierId: query.supplierId,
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
    const result = await purchaseInvoiceService.get(req.params.id, filter);

    if (!result) {
      return res.json(error(Messages.MSG_PURCHASE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await purchaseInvoiceService.update(req.params.id, req.body, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PURCHASE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_PURCHASE_STATUS, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.updated, result.result));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

const updateStatus = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.body.status) {
      return res.json(missingError([["status", !req.body.status]]));
    }
    const user = req.user as RequestUser;
    const filter = buildScopeFilter(user, req.query as { adminId?: string; merchantId?: string });
    const result = await purchaseInvoiceService.updateStatus(req.params.id, req.body.status, filter, resolveActorId(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PURCHASE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error("This status change is not allowed: a received or cancelled purchase invoice is final.", Enums.ErrorCode.failed));
    }
    if (result.errorCode === "missing_coa") {
      return res.json(error(Messages.MSG_REQUIRED_COA_MISSING, Enums.ErrorCode.failed));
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
    const result = await purchaseInvoiceService.addPayment(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PURCHASE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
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
    const result = await purchaseInvoiceService.addRefund(req.params.id, req.body, filter, resolveActorId(user));

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PURCHASE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "exceeds_refund") {
      return res.json(error(Messages.MSG_SUPPLIER_REFUND_EXCEEDS_DUE, Enums.ErrorCode.failed));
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
    const result = await purchaseInvoiceService.deleteByID(req.params.id, filter);

    if (result.errorCode === "not_found") {
      return res.json(error(Messages.MSG_PURCHASE_INVOICE_NOT_EXIST, Enums.ErrorCode.not_exist));
    }
    if (result.errorCode === "invalid_status") {
      return res.json(error(Messages.MSG_INVALID_PURCHASE_STATUS, Enums.ErrorCode.failed));
    }
    return res.json(success(Messages.MSG_UPDATED, Enums.ErrorCode.success));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { create, getAll, get, getPayables, getRecoverableTaxReport, update, updateStatus, addPayment, addRefund, deleteByID };
