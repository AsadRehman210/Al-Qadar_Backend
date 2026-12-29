import { before, describe, it } from "node:test";
import { Client, idOf, newTenant } from "./helpers/api";
import { newEmployee } from "./helpers/books";

describe("leave types", () => {
  let owner: Client;
  let employeeId: string;

  const newType = async (name: string) => idOf(await owner.ok("POST", "/leave-type", { name, daysPerYear: 20 }));

  before(async () => {
    owner = await newTenant();
    employeeId = await newEmployee(owner);
  });

  it("deletes a type nothing was recorded against", async () => {
    await owner.ok("DELETE", `/leave-type/${await newType("Unused")}`);
  });

  it("keeps a type that has leave on it", async () => {
    const leaveTypeId = await newType("Annual");
    const day = `${new Date().getFullYear() + 1}-02-08`;
    await owner.ok("POST", "/leave", { employeeId, leaveTypeId, fromDate: day, toDate: day, reason: "Family", appliedVia: "hr" });
    await owner.refused("DELETE", `/leave-type/${leaveTypeId}`, undefined, /recorded against it/i);
  });
});
