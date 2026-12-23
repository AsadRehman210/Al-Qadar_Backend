import mongoose from "mongoose";
import { roleModel } from "../../model/role/role-model";
import { userModel } from "../../model/user/user-model";
import * as Enums from "./constants/enum";
import { RequestUser } from "./tenant-scope";

// ─────────────────────────────────────────────────────────────────────────────
// No privilege escalation through delegation. An Account OWNER may grant any
// permission of its portal. A SUB-USER may only hand out — or manage someone
// who holds — permissions it holds itself; otherwise `role.edit` would let it
// add anything to its own Role, and `user.edit` would let it reset the
// password of a more powerful user.
// ─────────────────────────────────────────────────────────────────────────────

const NOT_DELETED = { action_type: { $ne: Enums.ActivityFlag.delete } };

export const ESCALATION_MESSAGE =
  "Access denied: you can only grant or manage permissions that your own role has.";

/** True when a sub-user would be granting/managing keys it doesn't hold. */
export const exceedsOwnPermissions = (user: RequestUser | undefined, permissions: unknown): boolean => {
  if (!user?.isSubUser) return false;
  const held = new Set(user.permissions || []);
  return (Array.isArray(permissions) ? permissions : []).some((p) => typeof p === "string" && !held.has(p));
};

const rolePermissions = async (roleId: unknown): Promise<string[] | null> => {
  if (!roleId || !mongoose.isValidObjectId(String(roleId))) return null;
  const role = await roleModel.findOne({ _id: roleId, ...NOT_DELETED }).select("permissions").lean();
  return role ? ((role as { permissions?: string[] }).permissions || []) : null;
};

/** A sub-user may not edit/delete the role it holds itself, nor a role above its own. */
export const canManageRole = async (user: RequestUser | undefined, roleId: string): Promise<boolean> => {
  if (!user?.isSubUser) return true;
  if (user.sub) {
    const me = await userModel.findById(user.sub).select("roleId").lean();
    if (me?.roleId && String(me.roleId) === String(roleId).toLowerCase()) return false;
  }
  const perms = await rolePermissions(roleId);
  return perms === null || !exceedsOwnPermissions(user, perms);
};

/** A sub-user may only assign a role whose permissions it holds itself. */
export const canAssignRole = async (user: RequestUser | undefined, roleId: unknown): Promise<boolean> => {
  if (!user?.isSubUser || !roleId) return true;
  const perms = await rolePermissions(roleId);
  return perms === null || !exceedsOwnPermissions(user, perms);
};

/** A sub-user may only manage a user whose current role it could itself assign. */
export const canManageUser = async (user: RequestUser | undefined, targetUserId: string): Promise<boolean> => {
  if (!user?.isSubUser) return true;
  if (!mongoose.isValidObjectId(targetUserId)) return true; // service answers not_found
  const target = await userModel.findOne({ _id: targetUserId, ...NOT_DELETED }).select("roleId").lean();
  if (!target) return true;
  return canAssignRole(user, target.roleId);
};
