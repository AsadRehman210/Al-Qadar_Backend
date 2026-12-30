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

describe("leave handover", () => {
  let owner: Client;
  let other: Client;
  let employeeId: string;
  let colleagueId: string;
  let leaveTypeId: string;

  const day = `${new Date().getFullYear() + 1}-03-08`;
  const leave = (handoverToEmployeeId: string) =>
    ({ employeeId, leaveTypeId, fromDate: day, toDate: day, reason: "Family", appliedVia: "hr", handoverToEmployeeId });

  before(async () => {
    owner = await newTenant();
    other = await newTenant();
    employeeId = await newEmployee(owner);
    colleagueId = await newEmployee(owner);
    leaveTypeId = idOf(await owner.ok("POST", "/leave-type", { name: "Casual", daysPerYear: 10 }));
  });

  it("only goes to another employee of the same company", async () => {
    await owner.refused("POST", "/leave", leave(employeeId), /same employee/i);
    await owner.refused("POST", "/leave", leave("Bilal Tester"), /handover/i);
    await owner.refused("POST", "/leave", leave(await newEmployee(other)), /handover employee was not found/i);
    await owner.ok("POST", "/leave", leave(colleagueId));
  });
});
