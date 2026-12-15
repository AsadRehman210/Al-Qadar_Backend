import mongoose from "mongoose";
import { NotificationModel, NotificationType } from "../../model/notification/notification-model";
import { RequestUser, resolveTenantScope, resolveActorId } from "../../utility/helper/tenant-scope";
import { PERMISSIONS } from "../../utility/helper/constants/permissions";

// Header bell. The owner sees every alert; a sub-user only the types their
// role lets them view (an HR viewer doesn't get low-stock alerts).
const TYPE_PERMISSIONS: Record<NotificationType, string[]> = {
  low_stock: [PERMISSIONS.stock.view],
  payment_due: [PERMISSIONS.customerInvoice.view, PERMISSIONS.vendorBill.view],
  leave_approval: [PERMISSIONS.leave.view],
  payroll_reminder: [PERMISSIONS.payrollRun.view],
  asset_expiry: [PERMISSIONS.asset.view],
  budget_overrun: [PERMISSIONS.budget.view],
  asset_depreciation: [PERMISSIONS.asset.view],
};

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

const baseFilter = (user: RequestUser): Record<string, unknown> => {
  const scope = resolveTenantScope(user, {});
  const filter: Record<string, unknown> = scope.merchantId
    ? { merchantId: oid(scope.merchantId) }
    : { adminId: oid(scope.adminId), merchantId: null };
  if (user.isSubUser) {
    const perms = new Set(user.permissions || []);
    const types = (Object.keys(TYPE_PERMISSIONS) as NotificationType[]).filter((t) => TYPE_PERMISSIONS[t].some((p) => perms.has(p)));
    filter.type = { $in: types };
  }
  return filter;
};

const toDto = (n: any, readerId: string) => ({
  id: String(n._id),
  type: n.type,
  title: n.title,
  message: n.message,
  lines: n.lines || [],
  link: n.link || null,
  count: n.count || 0,
  emailStatus: n.emailStatus || null,
  isRead: (n.readBy || []).some((r: unknown) => String(r) === readerId),
  createdAt: n.createdAt || null,
});

const list = async (user: RequestUser, page = 1, limit = 20) => {
  const filter = baseFilter(user);
  const readerId = resolveActorId(user);
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
  const safePage = Math.max(1, Number(page) || 1);
  const [rows, total, unread] = await Promise.all([
    NotificationModel.find(filter).sort({ createdAt: -1 }).skip((safePage - 1) * safeLimit).limit(safeLimit).lean(),
    NotificationModel.countDocuments(filter),
    NotificationModel.countDocuments({ ...filter, readBy: { $ne: oid(readerId) } }),
  ]);
  return { rows: rows.map((r) => toDto(r, readerId)), total, unread, page: safePage, limit: safeLimit };
};

const markRead = async (user: RequestUser, id?: string) => {
  const filter = baseFilter(user);
  if (id) {
    if (!mongoose.isValidObjectId(id)) return 0;
    filter._id = oid(id);
  }
  const res = await NotificationModel.updateMany(filter, { $addToSet: { readBy: oid(resolveActorId(user)) } }, { timestamps: false });
  return res.matchedCount;
};

export { list, markRead };
