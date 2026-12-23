import { transactional } from "../../utility/helper/transaction";
import mongoose from "mongoose";
import { ChartOfAccountModel, ChartOfAccountType } from "../../model/finance/chart-of-account-model";
import { DEFAULT_CHART_OF_ACCOUNTS } from "../../utility/helper/default-chart-of-accounts";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { chartOfAccountDto } from "../../utility/dtos/finance/chart-of-account-dto";
import { mapDbToDto, mapDbListToDtoList } from "../../utility/mapper/finance/chart-of-account-mapper";
import { buildSearchCondition, buildExactFilters } from "../../utility/helper/list-query";
import { invalid, accountBalance } from "../../utility/helper/input-guard";
import { BankAccountModel } from "../../model/finance/bank-account-model";

import { AccountModel } from "../../model/account/account-model";
import { AccountRole } from "../../utility/helper/constants/enum";
import { ensureDefaultBankAccounts } from "./bank-account-service";

const SYSTEM_CODES = new Set(DEFAULT_CHART_OF_ACCOUNTS.map((a) => a.code));

// Called once, right after an Admin or Merchant account is created, so Loan/
// Expense/Provident Fund postings always have a valid target account.
const seedDefaultChartOfAccounts = async (tenant: TenantScope, createdBy: string): Promise<void> => {
  const docs = DEFAULT_CHART_OF_ACCOUNTS.map((account) => ({
    code: account.code,
    name: account.name,
    type: account.type,
    subType: account.subType,
    parentId: null,
    status: "Active",
    adminId: tenant.adminId,
    merchantId: tenant.merchantId,
    createdBy,
  }));

  await ChartOfAccountModel.insertMany(docs);
};

/**
 * The Super Admin's own platform books live under adminId null / merchantId
 * null. Idempotent: seeds the default chart and the Cash / Bank money accounts
 * the first time, and does nothing afterwards. Runs at start-up and on every
 * Super Admin login (the account can be created after the server started).
 */
const ensurePlatformBooks = async (): Promise<void> => {
  const owner = await AccountModel.findOne({ role: AccountRole.super_admin }).select("_id").lean();
  if (!owner) return;
  const tenant = { adminId: null, merchantId: null };
  const seeded = await ChartOfAccountModel.exists({ adminId: null, merchantId: null });
  if (!seeded) {
    try {
      await seedDefaultChartOfAccounts(tenant, String(owner._id));
    } catch (err) {
      // Lost a race with a concurrent first login (unique tenant+code index).
      if (!(await ChartOfAccountModel.exists({ adminId: null, merchantId: null }))) throw err;
    }
  }
  await ensureDefaultBankAccounts(tenant, String(owner._id));
};

export interface ChartOfAccountListOptions {
  search?: string;
  /** One type, or a comma-separated list (e.g. "Revenue,Expense"). */
  type?: string;
  status?: string;
  /** Only top-level accounts (no parent) — parent-account picker. */
  rootOnly?: boolean;
  /** Leave this account out (an account can't be its own parent / contra). */
  excludeId?: string;
}

interface CreateChartOfAccountInput {
  code: string;
  name: string;
  type: ChartOfAccountType;
  subType?: string;
  parentId?: string;
  status?: string;
}

interface ChartOfAccountResult {
  errorCode: "success" | "duplicate_entry" | "not_found";
  result: chartOfAccountDto | null;
}

// Sub-types a user may pick when creating an account, per account type —
// mirrors the dropdown in the portals so the API can't be used to bypass it.
const SUB_TYPES_BY_TYPE: Record<string, string[]> = {
  Asset: ["current_asset", "fixed_asset", "vat_receivable", "contra_asset"],
  Liability: ["current_liability", "long_term_liability", "vat_payable"],
  Equity: ["retained_earnings", "equity", "other_equity"],
  Revenue: ["operating_revenue", "other_revenue", "other_income"],
  Expense: ["cogs", "operating_expense", "tax_expense"],
};

const create = async (  data: CreateChartOfAccountInput,
  scope: TenantScope,
  createdBy: string
): Promise<ChartOfAccountResult> => {
  data.code = String(data.code ?? "").trim();
  data.name = String(data.name ?? "").trim();
  if (!/^[A-Za-z0-9\-_/]{2,50}$/.test(data.code)) {
    invalid("Account code must be 2-50 characters: letters, numbers, - _ / only.");
  }
  if (data.name.length < 2 || data.name.length > 100) invalid("Account name must be 2-100 characters.");
  const allowedSubTypes = SUB_TYPES_BY_TYPE[data.type];
  if (!allowedSubTypes) invalid("Account type is invalid.");
  if (!data.subType || !allowedSubTypes.includes(data.subType)) {
    invalid(`Sub-type is required and must belong to the ${data.type} type.`);
  }
  const existing = await ChartOfAccountModel.findOne({
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    code: data.code,
  }).select("_id").lean();
  if (existing) {
    return { errorCode: "duplicate_entry", result: null };
  }
  // A parent must be this tenant's own top-level account of the same type
  // (Expense under Expense…), so reports never roll an account up into the
  // wrong section and no account can end up as its own ancestor.
  if (data.parentId) {
    const parent = await ChartOfAccountModel.findOne({
      _id: data.parentId,
      adminId: scope.adminId,
      merchantId: scope.merchantId,
    })
      .select("type parentId")
      .lean();
    if (!parent) invalid("Parent account not found.");
    if (parent!.type !== data.type) invalid("The parent account must be of the same type.");
    if (parent!.parentId) invalid("Choose a top-level account as the parent.");
  }

  const account = await ChartOfAccountModel.create({
    code: data.code,
    name: data.name,
    type: data.type,
    subType: data.subType || null,
    parentId: data.parentId || null,
    status: data.status || "Active",
    adminId: scope.adminId,
    merchantId: scope.merchantId,
    createdBy,
  });

  return { errorCode: "success", result: mapDbToDto(account) };
};

const getAll = async (
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  options: ChartOfAccountListOptions = {}
): Promise<{ totalCount: number; result: chartOfAccountDto[] }> => {
  const startIndex = (page - 1) * limit;
  const query = {
    ...filter,
    ...buildSearchCondition(options.search, ["code", "name"]),
    ...buildExactFilters({ status: typeof options.status === "string" ? options.status : undefined }, { status: "status" }),
    ...(() => {
      const types = typeof options.type === "string" ? options.type.split(",").map((x) => x.trim()).filter(Boolean) : [];
      if (!types.length) return {};
      return { type: types.length === 1 ? types[0] : { $in: types } };
    })(),
    ...(options.rootOnly ? { parentId: null } : {}),
    ...(typeof options.excludeId === "string" && mongoose.Types.ObjectId.isValid(options.excludeId)
      ? { _id: { $ne: new mongoose.Types.ObjectId(options.excludeId) } }
      : {}),
  };

  const data = await ChartOfAccountModel.find(query as any)
    .skip(startIndex)
    .limit(limit)
    .sort({ code: 1 })
    .lean();
  const count = await ChartOfAccountModel.countDocuments(query as any);

  return { totalCount: count, result: mapDbListToDtoList(data) };
};

const get = async (id: string, filter: Record<string, unknown>): Promise<chartOfAccountDto | null> => {
  const data = await ChartOfAccountModel.findOne({ _id: id, ...filter }).lean();
  return data ? mapDbToDto(data) : null;
};

// Code/type are permanently fixed once an account exists — every ledger
// posting references accounts by code (see postAutoJournal), so only the
// display name and active/inactive status are ever safe to edit.
const update = async (
  id: string,
  data: { name?: string; status?: string },
  filter: Record<string, unknown>
): Promise<ChartOfAccountResult> => {
  const updatePayload: Record<string, unknown> = {};
  if (data.name) updatePayload.name = data.name;
  if (data.status) updatePayload.status = data.status;

  if (data.status && data.status !== "Active") {
    const account = await ChartOfAccountModel.findOne({ _id: id, ...filter }).lean();
    if (!account) return { errorCode: "not_found", result: null };
    // System accounts are posted to automatically (sales, payroll, loans…);
    // an account still holding a balance or backing a bank account would
    // leave money nobody can see or move.
    if (SYSTEM_CODES.has(String(account.code))) {
      invalid(`${account.code} ${account.name} is a system account and can't be deactivated.`);
    }
    const scope = { adminId: account.adminId ? String(account.adminId) : null, merchantId: account.merchantId ? String(account.merchantId) : null };
    if (Math.abs(await accountBalance(account._id, scope)) > 0.005) {
      invalid(`${account.code} ${account.name} still has a balance. Move it to another account before deactivating.`);
    }
    if (await BankAccountModel.exists({ chartAccountId: account._id, status: "Active" })) {
      invalid(`${account.code} ${account.name} belongs to an active bank/cash account. Deactivate that account instead.`);
    }
  }

  const updated = await ChartOfAccountModel.findOneAndUpdate(
    { _id: id, ...filter },
    { $set: updatePayload },
    { returnDocument: "after" }
  ).lean();

  if (!updated) {
    return { errorCode: "not_found", result: null };
  }
  return { errorCode: "success", result: mapDbToDto(updated) };
};

// Every write path is one all-or-nothing transaction (document + journal +
// related records commit together or not at all); a non-"success" result rolls back.
const createTx = transactional(create);
const updateTx = transactional(update);

export {
  seedDefaultChartOfAccounts,
  ensurePlatformBooks,
  createTx as create,
  getAll,
  get,
  updateTx as update,
};
