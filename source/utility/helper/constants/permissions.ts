import { AccountRole } from "./enum";

// ─────────────────────────────────────────────────────────────────────────────
// Permission catalog — the single source of truth for what a sub-user's Role
// can grant. Keys are readable dot-strings shared verbatim with every
// frontend's `global/rafeeqiRoles.js`. The Account owner (super_admin / admin
// / merchant) is the "default user" and implicitly holds every permission —
// `requirePermission` (middleware/permission.ts) only ever inspects this list
// for a sub-user token (`isSubUser: true`).
//
// One group per business-route file. `view` gates every GET, `create` every
// POST, `edit` every PUT/PATCH, `delete` every DELETE — deviations (approvals,
// activate/deactivate, imports, dedicated `/status` endpoints) reuse the
// nearest of those four, or a module-specific `.status` key when present.
// ─────────────────────────────────────────────────────────────────────────────

const crud = (base: string) => ({
  view: `${base}.view`,
  create: `${base}.create`,
  edit: `${base}.edit`,
  delete: `${base}.delete`,
});

const viewOnly = (base: string) => ({ view: `${base}.view` });

export const PERMISSIONS = {
  // Access control
  user: crud("user"),
  role: crud("role"),

  // Platform
  dashboard: viewOnly("dashboard"),
  merchantManagement: crud("merchant-management"),
  adminManagement: crud("admin-management"),
  reports: viewOnly("reports"),
  settings: { view: "settings.view", edit: "settings.edit" },

  // HR
  employee: crud("employee"),
  department: crud("department"),
  designation: crud("designation"),
  attendance: crud("attendance"),
  attendancePolicy: crud("attendance-policy"),
  attendanceDevice: crud("attendance-device"),
  attendanceRequest: { ...crud("attendance-request"), approve: "attendance-request.approve" },
  salary: crud("salary"),
  loan: { ...crud("loan"), approve: "loan.approve" },
  expense: { ...crud("expense"), approve: "expense.approve" },
  leave: { ...crud("leave"), approve: "leave.approve" },
  leaveType: crud("leave-type"),
  // Approving a run / special payment is its own permission (it used to be
  // plain Edit, so whoever could edit a run could also approve it).
  payrollRun: { ...crud("payroll-run"), approve: "payroll-run.approve", process: "payroll-run.process" },
  specialPayment: { ...crud("special-payment"), approve: "special-payment.approve", process: "special-payment.process" },
  specialPaymentType: crud("special-payment-type"),
  providentFund: crud("provident-fund"),
  employeeRequest: { ...crud("employee-request"), approve: "employee-request.approve" },
  holiday: crud("holiday"),
  announcement: crud("announcement"),
  recruitment: crud("recruitment"),
  candidate: crud("candidate"),
  onboarding: crud("onboarding"),
  onboardingTemplate: crud("onboarding-template"),
  offboarding: crud("offboarding"),
  performance: crud("performance"),

  // Finance
  chartOfAccount: crud("finance-coa"),
  journal: crud("finance-journal"),
  ledger: viewOnly("finance-ledger"),
  financeReports: viewOnly("finance-reports"),
  bankAccount: crud("finance-bank"),
  vendorBill: crud("finance-payable"),
  customerInvoice: crud("finance-receivable"),
  incomeEntry: crud("finance-income"),
  businessExpense: crud("finance-expense"),
  vatConfig: crud("finance-vat"),
  vatSettlement: crud("finance-vat-settlement"),
  yearEndClose: crud("finance-year-end"),
  bankStatementLine: crud("finance-bank-statement"),
  reconciliationSession: crud("finance-reconciliation"),
  budget: crud("finance-budget"),

  // Inventory
  category: crud("inventory-category"),
  product: { ...crud("inventory-product"), import: "inventory-product.import" },
  variant: crud("inventory-variant"),
  production: crud("inventory-production"),
  openingStockImport: { view: "inventory-opening-stock.view", create: "inventory-opening-stock.create" },
  quarantineLot: crud("inventory-quarantine"),
  stockBatch: viewOnly("inventory-stock-batch"),

  // Warehouse
  warehouse: crud("warehouse"),
  stock: crud("warehouse-stock"),
  // Approving moves the stock — its own permission, not "create" (maker-checker).
  stockTransfer: { ...crud("warehouse-transfer"), approve: "warehouse-transfer.approve" },
  stockIssue: crud("warehouse-issue"),

  // Sales
  customer: crud("sales-customer"),
  saleInvoice: { ...crud("sales-invoice"), status: "sales-invoice.status" },
  quotation: { ...crud("sales-quotation"), status: "sales-quotation.status" },
  creditNote: { ...crud("sales-credit-note"), status: "sales-credit-note.status" },

  // Purchase
  supplier: crud("purchase-supplier"),
  purchaseInvoice: { ...crud("purchase-invoice"), status: "purchase-invoice.status" },
  debitNote: { ...crud("purchase-debit-note"), status: "purchase-debit-note.status" },

  // Assets
  assetCategory: crud("asset-category"),
  asset: { ...crud("asset"), import: "asset.import" },
  assetPurchase: { ...crud("asset-purchase"), status: "asset-purchase.status" },

  // Analytics
  hrAnalytics: viewOnly("analytics-hr"),
  inventoryAnalytics: viewOnly("analytics-inventory"),
  salesAnalytics: viewOnly("analytics-sales"),
} as const;

// Flattened list of every permission string in the catalog.
export const ALL_PERMISSIONS: string[] = Array.from(
  new Set(
    Object.values(PERMISSIONS).flatMap((group) => Object.values(group as Record<string, string>))
  )
);

// Which permission keys each portal exposes in its Role builder. Enforcement
// itself is portal-agnostic (a key either is or isn't in the sub-user's list);
// this only trims what a portal's UI offers when building a Role.
const MERCHANT_EXCLUDES = new Set<string>([
  ...Object.values(PERMISSIONS.merchantManagement),
  ...Object.values(PERMISSIONS.adminManagement),
]);

// The super_admin portal has Dashboard, Admins, Merchants, its own platform
// Finance books (core: bank, chart, income, expenses, journal/ledger/reports,
// year-end, budget) and Access Control.
const SUPER_ADMIN_INCLUDES = new Set<string>([
  ...Object.values(PERMISSIONS.chartOfAccount),
  ...Object.values(PERMISSIONS.journal),
  ...Object.values(PERMISSIONS.ledger),
  ...Object.values(PERMISSIONS.financeReports),
  ...Object.values(PERMISSIONS.bankAccount),
  ...Object.values(PERMISSIONS.incomeEntry),
  ...Object.values(PERMISSIONS.businessExpense),
  ...Object.values(PERMISSIONS.yearEndClose),
  ...Object.values(PERMISSIONS.budget),
  ...Object.values(PERMISSIONS.settings),
  ...Object.values(PERMISSIONS.user),
  ...Object.values(PERMISSIONS.role),
  ...Object.values(PERMISSIONS.dashboard),
  ...Object.values(PERMISSIONS.adminManagement),
  ...Object.values(PERMISSIONS.merchantManagement),
  ...Object.values(PERMISSIONS.attendanceDevice),
]);

export const PORTAL_PERMISSIONS: Record<AccountRole, string[]> = {
  [AccountRole.admin]: ALL_PERMISSIONS.filter(
    (p) => !Object.values(PERMISSIONS.adminManagement).includes(p as never)
  ),
  [AccountRole.merchant]: ALL_PERMISSIONS.filter((p) => !MERCHANT_EXCLUDES.has(p)),
  [AccountRole.super_admin]: ALL_PERMISSIONS.filter((p) => SUPER_ADMIN_INCLUDES.has(p)),
};

export const isValidPermission = (key: string): boolean => ALL_PERMISSIONS.includes(key);

// ─────────────────────────────────────────────────────────────────────────────
// Route → permission map, consumed by middleware/permission.ts's
// enforceModulePermissions (mounted once on the /api router). Keyed by the
// path prefix after `/api`; the LONGEST matching prefix wins. `base` is a
// PERMISSIONS group; the HTTP method picks the action
// (GET→view, POST→create, PUT/PATCH→edit, DELETE→delete). `viewOnly: true`
// forces every method to `.view`. Prefixes not listed here (`/auth`, `/geo`)
// need no permission — any authenticated session may call them.
// ─────────────────────────────────────────────────────────────────────────────

interface ModuleRoutePermission {
  base: keyof typeof PERMISSIONS;
  viewOnly?: boolean;
}

export const MODULE_PERMISSION_MAP: Record<string, ModuleRoutePermission> = {
  "/user": { base: "user" },
  "/role": { base: "role" },
  "/admin": { base: "adminManagement" },
  "/merchant": { base: "merchantManagement" },

  "/department": { base: "department" },
  "/designation": { base: "designation" },
  "/employee-request": { base: "employeeRequest" },
  "/employee": { base: "employee" },
  "/salary": { base: "salary" },
  "/loan": { base: "loan" },
  "/expense": { base: "expense" },
  "/pf-policy": { base: "providentFund" },
  "/pf-account": { base: "providentFund" },
  "/pf-contribution": { base: "providentFund" },
  "/pf-withdrawal": { base: "providentFund" },
  "/attendance-policy": { base: "attendancePolicy" },
  "/attendance-group": { base: "attendancePolicy" },
  "/attendance-request": { base: "attendanceRequest" },
  "/attendance": { base: "attendance" },
  "/attendance-device": { base: "attendanceDevice" },
  "/leave-type": { base: "leaveType" },
  "/leave": { base: "leave" },
  "/payroll-run": { base: "payrollRun" },
  "/special-payment-type": { base: "specialPaymentType" },
  "/special-payment": { base: "specialPayment" },
  "/holiday": { base: "holiday" },
  "/announcement": { base: "announcement" },
  "/recruitment/job": { base: "recruitment" },
  "/recruitment/candidate": { base: "candidate" },
  "/onboarding-template": { base: "onboardingTemplate" },
  "/onboarding": { base: "onboarding" },
  "/offboarding": { base: "offboarding" },
  "/performance": { base: "performance" },

  "/finance/chart-of-account": { base: "chartOfAccount" },
  "/finance/journal": { base: "journal" },
  "/finance/ledger": { base: "ledger", viewOnly: true },
  "/finance/reports": { base: "financeReports", viewOnly: true },
  "/finance/bank-account": { base: "bankAccount" },
  "/finance/income-entry": { base: "incomeEntry" },
  "/finance/business-expense": { base: "businessExpense" },
  "/finance/vat-config": { base: "vatConfig" },
  "/finance/vat-settlement": { base: "vatSettlement" },
  "/finance/year-end-close": { base: "yearEndClose" },
  // Settings → Company (GET view, PUT edit).
  "/tenant-profile": { base: "settings" },
  "/tenant-settings": { base: "settings" },
  // Super admin Dashboard.
  "/platform": { base: "dashboard", viewOnly: true },
  "/finance/bank-statement-line": { base: "bankStatementLine" },
  "/finance/reconciliation-session": { base: "reconciliationSession" },
  "/finance/budget": { base: "budget" },

  "/asset-category": { base: "assetCategory" },
  "/asset": { base: "asset" },
  "/asset-purchase": { base: "assetPurchase" },

  "/analytics/hr": { base: "hrAnalytics", viewOnly: true },
  "/analytics/inventory": { base: "inventoryAnalytics", viewOnly: true },
  "/analytics/sales": { base: "salesAnalytics", viewOnly: true },

  "/inventory/category": { base: "category" },
  "/inventory/product": { base: "product" },
  "/inventory/variant": { base: "variant" },
  "/inventory/production": { base: "production" },
  "/inventory/opening-stock-import": { base: "openingStockImport" },
  "/inventory/quarantine-lot": { base: "quarantineLot" },
  "/inventory/stock-batch": { base: "stockBatch", viewOnly: true },
  "/inventory/stock": { base: "stock" },

  "/warehouse/warehouse": { base: "warehouse" },
  "/warehouse/stock-transfer": { base: "stockTransfer" },
  "/warehouse/stock-issue": { base: "stockIssue" },

  "/sales/customer": { base: "customer" },
  "/sales/sale-invoice": { base: "saleInvoice" },
  "/sales/quotation": { base: "quotation" },
  "/sales/credit-note": { base: "creditNote" },

  "/purchase/supplier": { base: "supplier" },
  "/purchase/purchase-invoice": { base: "purchaseInvoice" },
  "/purchase/debit-note": { base: "debitNote" },
};

const METHOD_ACTION: Record<string, "view" | "create" | "edit" | "delete"> = {
  GET: "view",
  POST: "create",
  PUT: "edit",
  PATCH: "edit",
  DELETE: "delete",
};

// Returns the permission key required for `method path` (path already stripped
// of the `/api` prefix + query), or null when the route needs no permission.
export const permissionForRoute = (method: string, rawPath: string): string | null => {
  // Express matches routes case-insensitively and ignores a trailing slash, so
  // the gate must compare the same way — otherwise `/Employee` or `…/void/`
  // reaches the handler without its permission being checked.
  const path = rawPath.toLowerCase().replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
  // The role picker on the Add/Edit User form is reachable by anyone who can
  // create or edit users, not only role-viewers — its own route handler makes
  // that call (requirePermission(role.view, user.create, user.edit)), so the
  // blanket gate must not pre-empt it with a stricter role.view check.
  if (path === "/role/active") return null;
  // Same for the Org Chart page and the Employees list cards: employee viewers
  // need them too, so their routes check analytics-hr.view OR employee.view.
  if (path === "/analytics/hr/org-chart" || path === "/analytics/hr/employee-summary") return null;

  const match = Object.keys(MODULE_PERMISSION_MAP)
    .filter((prefix) => path === prefix || path.startsWith(`${prefix}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!match) return null;

  const entry = MODULE_PERMISSION_MAP[match];
  const group = PERMISSIONS[entry.base] as Record<string, string>;

  // A manager needs no HR right for their own team's step (the route's guard
  // checks who the manager is), and cancelling is part of requesting.
  if (entry.base === "attendanceRequest") {
    if (/\/manager-(approve|reject)$/.test(path)) return group.view;
    if (/\/cancel$/.test(path)) return group.create;
  }

  // Dedicated status endpoints (…/status, …/delivery-status) use `.status`
  // when the module defines one; otherwise they fall back to `.edit`.
  const isStatusPath =
    /\/delivery-status(\/|$)/.test(path) || /\/status(\/|$)/.test(path);
  if (isStatusPath && method.toUpperCase() === "PATCH") {
    return group.status || group.edit || group.view || null;
  }

  // Approval steps (…/approve, …/reject, …/manager-approve, …/hr-reject, …)
  // need the module's dedicated `.approve` key when it has one — previously
  // they fell through to `.edit`, so the "Approve Leave/Loan/…" permission
  // shown on the Roles screen gated nothing.
  const isApprovalPath = /\/(manager-|hr-)?(approve|reject)(\/|$)/.test(path);
  // Stock Transfer approves with POST — same rule for either verb.
  if (isApprovalPath && ["PATCH", "POST"].includes(method.toUpperCase()) && group.approve) {
    return group.approve;
  }

  // Steps that move money (process / mark-paid / reverse) need the module's
  // `.process` key when it has one (Payroll Runs) — before, they fell
  // through to `.edit`, so the "Process Payroll" permission gated nothing.
  const isProcessPath = /\/(process|mark-paid|reverse)(\/|$)/.test(path);
  if (isProcessPath && method.toUpperCase() === "PATCH" && group.process) {
    return group.process;
  }

  // Voiding a finance entry / reversing a manual journal undoes a posting,
  // so it needs the module's delete permission, not create.
  // Disposing a quarantine lot writes the goods off for good — same rule.
  if (method.toUpperCase() === "POST" && /\/(void|reverse|dispose)$/.test(path) && group.delete) {
    return group.delete;
  }

  const action = entry.viewOnly ? "view" : METHOD_ACTION[method.toUpperCase()] || "view";
  return group[action] || group.view || null;
};
