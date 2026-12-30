import assert from "node:assert/strict";
import { Client, idOf, rowsOf } from "./api";

/** The call must be refused with a reason a user can act on (never a crash message). */
export const rejects = async (c: Client, method: string, path: string, body?: unknown): Promise<string> => {
  const reply = await c.send(method, path, body);
  const why = `${reply.message || ""} ${reply.error_message || ""}`;
  assert.equal(reply.success, false, `${method} ${path} ${JSON.stringify(body)} should have been refused`);
  // `message` is what the portals show.
  assert.doesNotMatch(reply.message || "", /something went wrong|unexpected|cast to|validation failed|E11000|is not a function|Cannot read/i, `${method} ${path}: unclear reason: ${why}`);
  return why;
};

export const listed = async (c: Client, path: string): Promise<any[]> => {
  const reply = await c.send("GET", path);
  return reply.success ? rowsOf(reply.result) : [];
};

export const staffSetup = async (owner: Client, tag: string) => {
  const departmentId = idOf(await owner.ok("POST", "/department", { name: `${tag} Dept`, departmentCode: `${tag}-D` }));
  const designationId = idOf(await owner.ok("POST", "/designation", { level: "Staff", grade: "G-1", title: `${tag} Title`, departmentId }));
  const hire = async (first: string, extra: Record<string, unknown> = {}) =>
    idOf(await owner.ok("POST", "/employee", { first_name: first, last_name: tag, departmentId, designationId, joining_date: "2025-01-01", ...extra }));
  return { departmentId, designationId, hire };
};
