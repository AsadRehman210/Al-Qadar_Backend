import { AccountModel } from "../../model/account/account-model";
import { AdminPaymentModel } from "../../model/admin/admin-payment-model";
import { MerchantPaymentModel } from "../../model/merchant/merchant-payment-model";
import * as Enums from "../../utility/helper/constants/enum";
import { tenantToday } from "../../utility/helper/tenant-books";

// Super admin Dashboard — real platform numbers. "Collected" = money the
// platform itself received: Admin subscriptions plus payments of Merchants
// directly under the Super Admin (a Merchant under an Admin pays that Admin).

const DAY = 24 * 60 * 60 * 1000;

type CurrencyTotal = { currency: string; admin: number; directMerchant: number; total: number };

// Each payment carries the currency it was recorded in (the receiver's; older
// rows fall back to the payer's), so totals stay per currency
// (adding SAR to PKR would be meaningless).
const sumPayments = async (from: Date, to: Date): Promise<CurrencyTotal[]> => {
  const byCurrency = (tenantField: string, extra: Record<string, unknown> = {}) => [
    // periodStart = the payment date the user entered (not when it was typed in).
    { $match: { periodStart: { $gte: from, $lt: to }, ...extra } },
    { $lookup: { from: AccountModel.collection.name, localField: tenantField, foreignField: "_id", as: "t" } },
    { $group: { _id: { $ifNull: ["$currency", { $first: "$t.currency" }, "SAR"] }, total: { $sum: "$amount" } } },
  ];
  const [a, m] = await Promise.all([
    AdminPaymentModel.aggregate(byCurrency("adminId")),
    MerchantPaymentModel.aggregate(byCurrency("merchantId", { adminId: null })),
  ]);
  const map = new Map<string, CurrencyTotal>();
  const row = (c: string) => map.get(c) || map.set(c, { currency: c, admin: 0, directMerchant: 0, total: 0 }).get(c)!;
  for (const x of a) { const r = row(String(x._id)); r.admin += Number(x.total || 0); r.total += Number(x.total || 0); }
  for (const x of m) { const r = row(String(x._id)); r.directMerchant += Number(x.total || 0); r.total += Number(x.total || 0); }
  return Array.from(map.values()).sort((x, y) => y.total - x.total);
};

const brief = (a: any) => ({
  id: String(a._id),
  code: a.code || null,
  name: a.name || null,
  companyName: a.companyName || null,
  role: a.role,
  status: a.status || null,
  adminName: a.adminId && typeof a.adminId === "object" ? a.adminId.name || null : null,
  portalExpiryDate: a.portalExpiryDate || null,
  setupCompleted: Boolean(a.setupCompletedAt),
  currency: a.currency || null,
  createdAt: a.createdAt || null,
});

// Last 12 months: new Admins / Merchants created, and money collected per
// currency (same definition as sumPayments: admin payments + direct merchants).
const monthlyTrend = async (now: Date) => {
  const R = Enums.AccountRole;
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) {
    months.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  }
  const from = new Date(`${months[0]}-01T00:00:00.000Z`);
  const ym = (field: string) => ({ $dateToString: { format: "%Y-%m", date: field } });
  const paymentsByMonth = (tenantField: string, extra: Record<string, unknown> = {}) => [
    { $match: { periodStart: { $gte: from }, ...extra } },
    { $lookup: { from: AccountModel.collection.name, localField: tenantField, foreignField: "_id", as: "t" } },
    { $group: { _id: { m: ym("$periodStart"), c: { $ifNull: ["$currency", { $first: "$t.currency" }, "SAR"] } }, total: { $sum: "$amount" } } },
  ];
  const [created, adminPay, merchantPay] = await Promise.all([
    AccountModel.aggregate([
      { $match: { role: { $in: [R.admin, R.merchant] }, createdAt: { $gte: from } } },
      { $group: { _id: { m: ym("$createdAt"), role: "$role" }, n: { $sum: 1 } } },
    ]),
    AdminPaymentModel.aggregate(paymentsByMonth("adminId")),
    MerchantPaymentModel.aggregate(paymentsByMonth("merchantId", { adminId: null })),
  ]);
  return months.map((m) => {
    const collected: Record<string, number> = {};
    for (const x of [...adminPay, ...merchantPay]) {
      if (x._id.m === m) collected[x._id.c] = (collected[x._id.c] || 0) + Number(x.total || 0);
    }
    const count = (role: string) => created.find((x: any) => x._id.m === m && x._id.role === role)?.n || 0;
    return { month: m, newAdmins: count(R.admin), newMerchants: count(R.merchant), collected };
  });
};

const getDashboard = async (now: Date = new Date()) => {
  const R = Enums.AccountRole;
  const active = Enums.AccountStatus.active;
  // "This month / year" on the platform's calendar, not UTC's.
  const today = new Date(`${await tenantToday({ adminId: null, merchantId: null })}T00:00:00.000Z`);
  const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
  const yearStart = new Date(Date.UTC(today.getUTCFullYear(), 0, 1));
  const soon = new Date(now.getTime() + 30 * DAY);
  const tenants = { role: { $in: [R.admin, R.merchant] } };
  // Same rule as the login gate (isPaymentExpired): a portal works through the
  // whole of its expiry date, and an account with no expiry date has no access.
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const expiredOrMissing = { $or: [{ portalExpiryDate: null }, { portalExpiryDate: { $lt: todayStart } }] };

  const [
    totalAdmins, activeAdmins, totalMerchants, activeMerchants, directMerchants,
    setupPending, expiringCount, expiredCount, noExpiryCount, month, year, recentMerchants, recentAdmins, expiring, trend,
  ] = await Promise.all([
    AccountModel.countDocuments({ role: R.admin }),
    AccountModel.countDocuments({ role: R.admin, status: active }),
    AccountModel.countDocuments({ role: R.merchant }),
    AccountModel.countDocuments({ role: R.merchant, status: active }),
    AccountModel.countDocuments({ role: R.merchant, adminId: null }),
    AccountModel.countDocuments({ ...tenants, setupCompletedAt: null }),
    AccountModel.countDocuments({ ...tenants, portalExpiryDate: { $gte: todayStart, $lte: soon } }),
    AccountModel.countDocuments({ ...tenants, ...expiredOrMissing }),
    AccountModel.countDocuments({ ...tenants, portalExpiryDate: null }),
    sumPayments(monthStart, nextMonth),
    sumPayments(yearStart, nextMonth),
    AccountModel.find({ role: R.merchant }).sort({ createdAt: -1 }).limit(5).populate("adminId", "name").lean(),
    AccountModel.find({ role: R.admin }).sort({ createdAt: -1 }).limit(5).lean(),
    AccountModel.find({ ...tenants, $or: [{ portalExpiryDate: null }, { portalExpiryDate: { $lte: soon } }] })
      .sort({ portalExpiryDate: 1 })
      .limit(10)
      .populate("adminId", "name")
      .lean(),
    monthlyTrend(today),
  ]);

  return {
    admins: { total: totalAdmins, active: activeAdmins },
    merchants: { total: totalMerchants, active: activeMerchants, direct: directMerchants, underAdmins: totalMerchants - directMerchants },
    setupPending,
    portals: { expiringIn30Days: expiringCount, expired: expiredCount, noExpiry: noExpiryCount },
    collected: { thisMonth: month, thisYear: year },
    recentMerchants: recentMerchants.map(brief),
    recentAdmins: recentAdmins.map(brief),
    expiring: expiring.map(brief),
    trend,
  };
};

export { getDashboard };
