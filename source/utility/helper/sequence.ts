import { Model } from "mongoose";
import { CounterModel } from "../../model/counter/counter-model";
import { TenantScope } from "./tenant-scope";

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface NextCodeOptions {
  /** Model + field the codes live in — used to seed and to skip taken codes. */
  model: Model<any>;
  field: string;
  /** Fixed text before the number, e.g. "EMP-" or "APR-2026-". */
  prefix: string;
  pad: number;
  /** "global" = one sequence across all tenants (e.g. ADM-/MER- account codes). */
  scope: TenantScope | "global";
}

/**
 * Next document number for a tenant, e.g. EMP-0007 (HR audit B4).
 *
 *  - Atomic: a per tenant+prefix counter advanced with $inc.
 *  - Seeded on first use from the highest number already in the collection,
 *    so switching from the old count-based codes never repeats a number.
 *  - The counter runs outside any surrounding transaction (session null):
 *    no write conflicts between concurrent posts; a rolled-back post just
 *    leaves a gap in the numbers, never a repeat.
 *  - Skips a number someone already used by hand (manual EMP-0005), so an
 *    auto code never collides with a manual one.
 */
export const nextCode = async ({ model, field, prefix, pad, scope }: NextCodeOptions): Promise<string> => {
  const tenantFilter = scope === "global" ? {} : { adminId: scope.adminId, merchantId: scope.merchantId };
  const key = scope === "global"
    ? `global:${model.modelName}:${prefix}`
    : `${scope.adminId || "-"}:${scope.merchantId || "-"}:${model.modelName}:${prefix}`;

  if (!(await CounterModel.exists({ key }))) {
    const pattern = `^${escapeRegex(prefix)}(\\d+)$`;
    const rx = new RegExp(pattern);
    const docs = await model
      .find({ ...tenantFilter, [field]: { $regex: pattern } })
      .select(field)
      .lean();
    const max = (docs as Record<string, unknown>[]).reduce((m, d) => {
      const hit = rx.exec(String(d[field] || ""));
      return hit ? Math.max(m, Number(hit[1])) : m;
    }, 0);
    try {
      await CounterModel.updateOne({ key }, { $setOnInsert: { key, seq: max } }, { upsert: true }).session(null);
    } catch {
      // another request seeded it at the same moment — fine
    }
  }

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const counter = await CounterModel.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { returnDocument: "after" }).session(null).lean();
    const code = `${prefix}${String(counter!.seq).padStart(pad, "0")}`;
    const taken = await model.exists({ ...tenantFilter, [field]: code });
    if (!taken) return code;
  }
  throw new Error(`Could not allocate a unique ${prefix} number`);
};
