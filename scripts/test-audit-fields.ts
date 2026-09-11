/**
 * Live stamp + mapper check for createdBy / updatedBy (Department module).
 * Run: npx ts-node scripts/test-audit-fields.ts
 */
require("dotenv").config();
import mongoose from "mongoose";
import { AccountModel } from "../source/model/account/account-model";
import { userModel } from "../source/model/user/user-model";
import { DepartmentModel } from "../source/model/department/department-model";
import { runWithActor } from "../source/utility/helper/audit";
import * as departmentService from "../source/service/department/department-service";
import { mapDbToDto } from "../source/utility/mapper/department/department-mapper";
import { resolveTenantScope, buildScopeFilter, RequestUser } from "../source/utility/helper/tenant-scope";
import { AccountRole, AccountStatus, ActivityFlag } from "../source/utility/helper/constants/enum";

const fail = (msg: string): never => {
  throw new Error(msg);
};

const withActor = <T>(actorId: string, work: () => Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    runWithActor(actorId, () => {
      work().then(resolve).catch(reject);
    });
  });

const main = async () => {
  const dbAddress = process.env.DB_ADDRESS || "mongodb://localhost:27017/genaric_code_auth";
  await mongoose.connect(dbAddress);

  const account =
    (await AccountModel.findOne({
      status: AccountStatus.active,
      role: AccountRole.admin,
    })
      .select("_id name adminId role")
      .lean()) ||
    (await AccountModel.findOne({ status: AccountStatus.active, role: AccountRole.merchant })
      .select("_id name adminId role")
      .lean());
  if (!account?._id) fail("No active admin/merchant Account in DB — cannot test actor stamp");

  const actorA = String(account._id);
  const actorAName = account.name || null;
  const otherUser = await userModel
    .findOne({ action_type: { $ne: ActivityFlag.delete } })
    .select("_id first_name last_name")
    .lean();
  const actorB = otherUser?._id ? String(otherUser._id) : actorA;
  const actorBName = otherUser
    ? `${otherUser.first_name || ""} ${otherUser.last_name || ""}`.trim() || null
    : actorAName;

  const user: RequestUser = {
    id: actorA,
    role: (account.role as AccountRole) || AccountRole.admin,
    adminId: account.adminId ? String(account.adminId) : null,
  };
  const scope = resolveTenantScope(user, {});
  const filter = buildScopeFilter(user, {});
  const code = `AUDIT-TEST-${Date.now()}`;
  const spoofId = new mongoose.Types.ObjectId().toString();
  let createdId = "";

  try {
    const created = await withActor(actorA, () =>
      departmentService.create(
        { name: `Audit test ${code}`, departmentCode: code, status: "Active" },
        scope,
        spoofId
      )
    );
    if (created.errorCode !== "success" || !created.result) {
      fail(`create failed: ${created.errorCode}`);
    }
    const createdDto = created.result;

    createdId = createdDto.id;

    if (createdDto.createdBy !== actorA) {
      fail(`createdBy should be ALS actor ${actorA}, got ${createdDto.createdBy} (spoof ${spoofId})`);
    }
    if (!createdDto.createdByName) fail("createdByName missing on create DTO");
    if (actorAName && createdDto.createdByName !== actorAName) {
      fail(`createdByName expected ${actorAName}, got ${createdDto.createdByName}`);
    }
    if (createdDto.updatedBy !== actorA) fail(`updatedBy missing/wrong on create: ${createdDto.updatedBy}`);
    if (!createdDto.updatedByName) fail("updatedByName missing on create DTO");

    const updated = await withActor(actorB, () =>
      departmentService.update(createdId, { description: "audit update" }, filter)
    );
    if (updated.errorCode !== "success" || !updated.result) {
      fail(`update failed: ${updated.errorCode}`);
    }
    const updatedDto = updated.result;

    if (updatedDto.createdBy !== actorA) {
      fail(`createdBy changed on update: ${updatedDto.createdBy}`);
    }
    if (updatedDto.updatedBy !== actorB) {
      fail(`updatedBy should be ${actorB}, got ${updatedDto.updatedBy}`);
    }
    if (!updatedDto.updatedByName) fail("updatedByName missing on update DTO");
    if (actorB !== actorA && actorBName && updatedDto.updatedByName !== actorBName) {
      fail(`updatedByName expected ${actorBName}, got ${updatedDto.updatedByName}`);
    }

    const raw = await DepartmentModel.findById(createdId).lean();
    const mapped = mapDbToDto(raw as any);
    if (!mapped.createdBy || !mapped.updatedBy || !mapped.createdByName || !mapped.updatedByName) {
      fail(`mapper dropped audit fields: ${JSON.stringify(mapped)}`);
    }

    console.log("PASS  Department create stamps createdBy/updatedBy (ALS overwrites client spoof)");
    console.log("PASS  Department update keeps createdBy, refreshes updatedBy");
    console.log("PASS  mapAudit returns ids + names");
    console.log(`      createdBy=${mapped.createdByName}  updatedBy=${mapped.updatedByName}`);
  } finally {
    if (createdId) {
      await DepartmentModel.deleteOne({ _id: createdId });
    }
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error("FAIL ", err.message || err);
  process.exit(1);
});
