import { RequestUser } from "./tenant-scope";

// A role marked "own data only" (employee self-service) sees and files nothing
// but its linked employee's records. middleware/own-data.ts decides which
// requests such a login may make at all; lists use ownEmployeeId to filter.
const NOBODY = "000000000000000000000000";

export const ownEmployeeId = (user: RequestUser | undefined): string | null =>
  user?.isSubUser && user.ownDataOnly ? user.employeeId || NOBODY : null;
