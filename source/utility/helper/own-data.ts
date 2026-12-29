import { RequestUser } from "./tenant-scope";

// A role marked "own data only" (employee self-service) sees and files nothing
// but its linked employee's records. middleware/own-data.ts decides which
// requests such a login may make at all; lists use ownEmployeeId to filter.
const NOBODY = "000000000000000000000000";

export const ownEmployeeId = (user: RequestUser | undefined): string | null =>
  user?.isSubUser && user.ownDataOnly ? user.employeeId || NOBODY : null;

// Modules a self-service login has pages for.
const SELF_SERVICE_MODULES = ["leave", "leave-type", "loan", "expense", "employee-request", "attendance", "attendance-request", "holiday", "announcement"];

export const isSelfServicePermission = (permission: string): boolean => {
  const [module, action] = permission.split(".");
  // Attendance is read-only here (see ownAccess).
  return SELF_SERVICE_MODULES.includes(module) && (module !== "attendance" || action === "view");
};
