import { log } from "../../utility/helper/logger";
import mongoose from "mongoose";
import nodemailer from "nodemailer";
import { AccountModel } from "../../model/account/account-model";
import { NotificationModel, NotificationType } from "../../model/notification/notification-model";
import { StockLevelModel } from "../../model/warehouse/stock-level-model";
import { VariantModel } from "../../model/inventory/variant-model";
import { WarehouseModel } from "../../model/warehouse/warehouse-model";
import { CustomerModel } from "../../model/sales/customer-model";
import * as saleInvoiceService from "../sales/sale-invoice-service";
import * as purchaseInvoiceService from "../purchase/purchase-invoice-service";
import { LeaveModel } from "../../model/leave/leave-model";
import { PayrollRunModel } from "../../model/payroll/payroll-run-model";
import { AssetModel } from "../../model/asset/asset-model";
import { EmployeeModel } from "../../model/employee/employee-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { fiscalYearFor, resolveNotificationSettings } from "../setup/tenant-settings-service";
import { getBudgetVsActual } from "../finance/budget-service";
import { EMAIL_TEXT, EmailLang, mailBody, translateNotification } from "../../utility/i18n/alerts";

// Daily tenant alerts (Settings → Notifications). For every tenant whose
// setup is complete, each enabled alert type that currently has something to
// report becomes ONE in-app notification for the day (refKey type:date), and
// all of the day's new ones go out together in one digest email when email
// alerts are on.

const DAY = 24 * 60 * 60 * 1000;
const PAYMENT_DUE_DAYS = 3;
// Sale/purchase invoices carry no due date. A customer invoice is due
// creditDays after its date (customer setting, default 30); suppliers have no
// terms field, so their invoices use the same 30-day default.
const DEFAULT_CREDIT_DAYS = 30;
const EXPIRY_DAYS = 30;
const PAYROLL_REMINDER_FROM_DAY = 25;
const MAX_LINES = 10;

const oid = (v: unknown) => (v ? new mongoose.Types.ObjectId(String(v)) : null);
// Read filter: a merchant's rows by merchantId alone (their adminId is the
// parent admin), an admin's own rows by adminId with merchantId null.
const tenantMatch = (scope: TenantScope): Record<string, unknown> =>
  scope.merchantId ? { merchantId: oid(scope.merchantId) } : { adminId: oid(scope.adminId), merchantId: null };
const tenantFields = (scope: TenantScope) => ({ adminId: oid(scope.adminId), merchantId: oid(scope.merchantId) });
const fmt = (n: number) => (Math.round(n * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ymd = (d: Date) => d.toISOString().slice(0, 10);

interface AlertDraft {
  type: NotificationType;
  title: string;
  message: string;
  lines: string[];
  link: string;
  count: number;
}

// ── Collectors (each returns null when there is nothing to report) ──────────

const lowStock = async (scope: TenantScope): Promise<AlertDraft | null> => {
  const rows = await StockLevelModel.aggregate([
    { $match: tenantMatch(scope) },
    { $lookup: { from: VariantModel.collection.name, localField: "variantId", foreignField: "_id", as: "v" } },
    { $unwind: "$v" },
    { $match: { "v.lowStockQty": { $gt: 0 }, $expr: { $lte: ["$qty", "$v.lowStockQty"] } } },
    { $lookup: { from: WarehouseModel.collection.name, localField: "warehouseId", foreignField: "_id", as: "w" } },
    { $project: { qty: 1, sku: "$v.sku", min: "$v.lowStockQty", wh: { $arrayElemAt: ["$w.name", 0] } } },
    { $sort: { qty: 1 } },
  ]);
  if (!rows.length) return null;
  return {
    type: "low_stock",
    title: "Low stock",
    message: `${rows.length} item(s) are at or below their low-stock level.`,
    lines: rows.slice(0, MAX_LINES).map((r) => `${r.sku} — ${r.wh || "Warehouse"}: ${r.qty} (low at ${r.min})`),
    link: "/inventory/stock",
    count: rows.length,
  };
};

const paymentsDue = async (scope: TenantScope, now: Date): Promise<AlertDraft | null> => {
  const until = new Date(now.getTime() + PAYMENT_DUE_DAYS * DAY);
  const t = tenantMatch(scope);
  // Same open balances the Receivable / Payable pages show (real sale and
  // purchase invoices + opening balances), not the retired customer-invoice /
  // vendor-bill collections, which nothing writes to any more.
  const [rec, pay] = await Promise.all([
    saleInvoiceService.getReceivables(t, 1, Number.MAX_SAFE_INTEGER),
    purchaseInvoiceService.getPayables(t, 1, Number.MAX_SAFE_INTEGER),
  ]);
  const customerIds = [...new Set(rec.result.map((d) => d.customerId).filter(Boolean))].map((id) => oid(id));
  const terms = new Map(
    (await CustomerModel.find({ _id: { $in: customerIds } }).select("creditDays").lean()).map((c) => [String(c._id), c.creditDays]),
  );
  const dueOf = (date: string | null | undefined, days: number) => {
    const d = date ? new Date(String(date).slice(0, 10) + "T00:00:00Z") : null;
    return d && !isNaN(d.getTime()) ? new Date(d.getTime() + days * DAY) : null;
  };
  const daysFor = (v: unknown) => (typeof v === "number" && v >= 0 ? v : DEFAULT_CREDIT_DAYS);
  const pick = <T extends { date?: string | null; balanceDue?: number | null }>(rows: T[], days: (r: T) => number) =>
    rows
      .filter((r) => (r.balanceDue || 0) > 0.005)
      .map((r) => ({ r, due: dueOf(r.date, days(r)) }))
      .filter((x): x is { r: T; due: Date } => !!x.due && x.due.getTime() <= until.getTime())
      .sort((a, b) => a.due.getTime() - b.due.getTime());
  const inv = pick<(typeof rec.result)[number]>(rec.result, (r) => daysFor(terms.get(String(r.customerId))));
  const bil = pick<(typeof pay.result)[number]>(pay.result, () => DEFAULT_CREDIT_DAYS);
  if (!inv.length && !bil.length) return null;
  const when = (d: Date) => (d.getTime() < now.getTime() - DAY ? `overdue since ${ymd(d)}` : `due ${ymd(d)}`);
  const lines = [
    ...inv.map(({ r, due }) => `Receive ${fmt(r.balanceDue || 0)} — ${r.invoiceNumber || "Invoice"} (${r.customerName || "customer"}), ${when(due)}`),
    ...bil.map(({ r, due }) => `Pay ${fmt(r.balanceDue || 0)} — ${r.invoiceNumber || "Invoice"} (${r.supplierName || "supplier"}), ${when(due)}`),
  ];
  return {
    type: "payment_due",
    title: "Payments due",
    message: `${inv.length} customer invoice(s) and ${bil.length} supplier invoice(s) are overdue or due within ${PAYMENT_DUE_DAYS} days.`,
    lines: lines.slice(0, MAX_LINES),
    link: inv.length ? "/finance/receivable" : "/finance/payable",
    count: inv.length + bil.length,
  };
};

const pendingLeaves = async (scope: TenantScope): Promise<AlertDraft | null> => {
  const rows = await LeaveModel.find({ ...tenantMatch(scope), status: { $in: ["Pending Manager", "Pending HR"] } })
    .populate("employeeId", "name first_name employeeCode")
    .select("employeeId fromDate toDate days status")
    .sort({ fromDate: 1 })
    .lean();
  if (!rows.length) return null;
  return {
    type: "leave_approval",
    title: "Leave requests waiting",
    message: `${rows.length} leave request(s) are waiting for approval.`,
    lines: rows.slice(0, MAX_LINES).map((r: any) => {
      const e = r.employeeId || {};
      return `${e.name || e.first_name || "Employee"}${e.employeeCode ? ` (${e.employeeCode})` : ""}: ${ymd(new Date(r.fromDate))} → ${ymd(new Date(r.toDate))}, ${r.status}`;
    }),
    link: "/leave-management",
    count: rows.length,
  };
};

const payrollReminder = async (scope: TenantScope, now: Date): Promise<AlertDraft | null> => {
  if (now.getUTCDate() < PAYROLL_REMINDER_FROM_DAY) return null;
  const month = now.toISOString().slice(0, 7);
  const t = tenantMatch(scope);
  const employees = await EmployeeModel.countDocuments({ ...t, status: { $in: ["active", "probation"] } });
  if (!employees) return null;
  const runs = await PayrollRunModel.find({ ...t, month, payType: { $ne: "half" }, status: { $nin: ["Cancelled", "Reversed"] } }).select("status").lean();
  if (runs.some((r) => r.status === "Paid")) return null;
  const line = runs.length
    ? `Payroll for ${month} is ${runs.map((r) => r.status).join(", ")} — not paid yet.`
    : `No payroll run has been created for ${month} yet (${employees} active employee(s)).`;
  return { type: "payroll_reminder", title: `Payroll ${month}`, message: line, lines: [line], link: "/payroll-batch", count: 1 };
};

const assetExpiry = async (scope: TenantScope, now: Date): Promise<AlertDraft | null> => {
  const until = new Date(now.getTime() + EXPIRY_DAYS * DAY);
  const since = new Date(now.getTime() - 7 * DAY);
  const rows = await AssetModel.find({
    ...tenantMatch(scope),
    status: { $nin: ["Disposed", "Voided"] },
    $or: [{ warrantyUntil: { $gte: since, $lte: until } }, { "insurance.expiryDate": { $gte: since, $lte: until } }],
  })
    .select("assetTag name warrantyUntil insurance")
    .lean();
  if (!rows.length) return null;
  const lines: string[] = [];
  for (const a of rows as any[]) {
    const label = `${a.assetTag || ""} ${a.name || ""}`.trim();
    const inWindow = (d?: Date | null) => d && d >= since && d <= until;
    if (inWindow(a.warrantyUntil)) lines.push(`${label}: warranty ${a.warrantyUntil < now ? "expired" : "ends"} ${ymd(new Date(a.warrantyUntil))}`);
    if (inWindow(a.insurance?.expiryDate)) lines.push(`${label}: insurance ${a.insurance.expiryDate < now ? "expired" : "ends"} ${ymd(new Date(a.insurance.expiryDate))}`);
  }
  return {
    type: "asset_expiry",
    title: "Warranty / insurance expiring",
    message: `${lines.length} asset warranty/insurance date(s) end within ${EXPIRY_DAYS} days.`,
    lines: lines.slice(0, MAX_LINES),
    link: "/assets",
    count: lines.length,
  };
};

const budgetOverrun = async (scope: TenantScope, now: Date, startMonth: number): Promise<AlertDraft | null> => {
  const fy = fiscalYearFor(startMonth, now);
  const period = now.toISOString().slice(0, 7);
  const { rows } = await getBudgetVsActual(tenantMatch(scope), fy.from.slice(0, 4), startMonth);
  const over = rows
    .map((r) => ({ r, m: r.months.find((m) => m.period === period) }))
    .filter(({ r, m }) => m && m.budget > 0 && m.actual > m.budget && r.accountType === "Expense");
  if (!over.length) return null;
  return {
    type: "budget_overrun",
    title: `Budget overrun ${period}`,
    message: `${over.length} expense account(s) are over budget this month.`,
    lines: over.slice(0, MAX_LINES).map(({ r, m }) => `${r.accountCode || ""} ${r.accountName || ""}: ${fmt(m!.actual)} of ${fmt(m!.budget)} (+${fmt(m!.actual - m!.budget)})`),
    link: "/finance/reports",
    count: over.length,
  };
};

// ── Email ───────────────────────────────────────────────────────────────────

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

/** The digest's subject and HTML in the language chosen under Settings → Notifications. */
const buildDigest = (company: string, drafts: AlertDraft[], date: string, lang: EmailLang): { subject: string; html: string } => {
  const text = EMAIL_TEXT[lang];
  const shown = lang === "en" ? drafts : drafts.map((d) => translateNotification(d, lang));
  const html =
    `<h2 style="margin:0 0 4px">${escapeHtml(company)} — ${text.dailyAlerts}</h2><p style="color:#64748b;margin:0 0 16px">${date}</p>` +
    shown
      .map(
        (d) =>
          `<h3 style="margin:16px 0 4px">${escapeHtml(d.title)}</h3><p style="margin:0 0 6px">${escapeHtml(d.message)}</p>` +
          `<ul>${d.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>` +
          (d.count > d.lines.length ? `<p style="color:#64748b">${text.more(d.count - d.lines.length)}</p>` : "")
      )
      .join("") +
    `<p style="color:#94a3b8;font-size:12px;margin-top:24px">${text.footer}</p>`;
  return { subject: text.subject(company, drafts.length, date), html: mailBody(html, lang) };
};

const sendDigest = async (to: string, company: string, drafts: AlertDraft[], date: string, lang: EmailLang): Promise<boolean> => {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return false;
  const { subject, html } = buildDigest(company, drafts, date, lang);
  try {
    const transporter = nodemailer.createTransport({ service: "gmail", auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
    await transporter.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER || "", to, subject, html });
    return true;
  } catch (err) {
    log.error("[alerts] digest email failed:", (err as Error)?.message);
    return false;
  }
};

// ── Runner ──────────────────────────────────────────────────────────────────

export interface TenantAlertsResult {
  created: number;
  types: NotificationType[];
  email: "sent" | "failed" | "skipped";
}

const runAlertsForTenant = async (scope: TenantScope, now: Date = new Date()): Promise<TenantAlertsResult> => {
  const owner = await AccountModel.findById(scope.merchantId || scope.adminId).lean();
  if (!owner || !owner.setupCompletedAt) return { created: 0, types: [], email: "skipped" };
  const s = resolveNotificationSettings(owner.notificationSettings);
  const startMonth = owner.fiscalYearStartMonth || 1;

  const jobs: [boolean, () => Promise<AlertDraft | null>][] = [
    [s.lowStockAlert, () => lowStock(scope)],
    [s.paymentDueAlert, () => paymentsDue(scope, now)],
    [s.leaveApproval, () => pendingLeaves(scope)],
    [s.payrollReminder, () => payrollReminder(scope, now)],
    [s.assetWarranty, () => assetExpiry(scope, now)],
    [s.budgetOverrun, () => budgetOverrun(scope, now, startMonth)],
  ];
  const date = ymd(now);
  const t = tenantMatch(scope);
  const created: { id: unknown; draft: AlertDraft }[] = [];
  for (const [enabled, collect] of jobs) {
    if (!enabled) continue;
    let draft: AlertDraft | null = null;
    try {
      draft = await collect();
    } catch (err) {
      log.error("[alerts] collector failed:", (err as Error)?.message);
    }
    if (!draft) continue;
    // Insert only if today's row for this type doesn't exist yet.
    const res = await NotificationModel.updateOne(
      { ...t, refKey: `${draft.type}:${date}` },
      { $setOnInsert: { ...tenantFields(scope), ...draft, refKey: `${draft.type}:${date}`, readBy: [] } },
      { upsert: true }
    );
    if (res.upsertedId) created.push({ id: res.upsertedId, draft });
  }

  let email: TenantAlertsResult["email"] = "skipped";
  if (created.length && s.emailAlerts && s.alertEmail) {
    email = (await sendDigest(s.alertEmail, owner.companyName || owner.name || "Your company", created.map((c) => c.draft), date, s.emailLanguage)) ? "sent" : "failed";
  }
  if (created.length) {
    await NotificationModel.updateMany({ _id: { $in: created.map((c) => c.id) } } as any, { $set: { emailStatus: email } });
  }
  return { created: created.length, types: created.map((c) => c.draft.type), email };
};

/** Every active tenant with setup done. */
const runAlertsForAllTenants = async (now: Date = new Date()): Promise<void> => {
  const tenants = await AccountModel.find({ role: { $in: ["admin", "merchant"] }, status: "active", setupCompletedAt: { $ne: null } } as any)
    .select("_id role adminId")
    .lean();
  for (const a of tenants) {
    const scope: TenantScope = a.role === "merchant" ? ({ adminId: a.adminId ? String(a.adminId) : null, merchantId: String(a._id) }) : ({ adminId: String(a._id), merchantId: null });
    try {
      await runAlertsForTenant(scope, now);
    } catch (err) {
      log.error(`[alerts] tenant ${a._id} failed:`, (err as Error)?.message);
    }
  }
};

export { runAlertsForTenant, runAlertsForAllTenants, buildDigest };
