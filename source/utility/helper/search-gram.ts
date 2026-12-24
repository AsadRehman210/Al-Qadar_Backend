import { log } from "./logger";
import mongoose from "mongoose";
import { SearchGramModel, SearchGramMetaModel } from "../../model/finance/search-gram-model";

/**
 * Trigram search. "Contains" text search (regex) cannot use an ordinary index,
 * so on a few hundred thousand records it walks every one of them. Here every
 * searchable record also has its set of 3-letter fragments in `search_gram`
 * (indexed); a search looks up the fragments of the typed text, which leaves a
 * handful of candidate ids, and the normal exact regex then runs on only those.
 * Results are therefore identical to a plain regex search — the index only
 * narrows what is checked. Null from `candidateIds` means "use the plain
 * search" (text shorter than 3 letters, index not built yet, kill switch, or a
 * very common text where the narrowing would not help).
 */
type Kind = "customer" | "supplier" | "sale_invoice" | "purchase_invoice";
interface KindCfg {
  model: () => mongoose.Model<any>;
  fields: string[];
}
const KINDS: Record<Kind, KindCfg> = {
  customer: { model: () => require("../../model/sales/customer-model").CustomerModel, fields: ["name", "email", "phone"] },
  supplier: { model: () => require("../../model/purchase/supplier-model").SupplierModel, fields: ["name", "email", "phone"] },
  sale_invoice: { model: () => require("../../model/sales/sale-invoice-model").SaleInvoiceModel, fields: ["invoiceNumber", "receiverName"] },
  purchase_invoice: { model: () => require("../../model/purchase/purchase-invoice-model").PurchaseInvoiceModel, fields: ["invoiceNumber", "receiverName"] },
};

const SAFETY_MS = 60_000;
const CANDIDATE_CAP = 5000;
const inflight = new Map<Kind, Promise<void>>();

export const gramsOf = (values: unknown[]): string[] => {
  const out = new Set<string>();
  for (const v of values) {
    const s = String(v ?? "").toLowerCase();
    for (let i = 0; i + 3 <= s.length; i += 1) out.add(s.slice(i, i + 3));
  }
  return [...out];
};

const rowOf = (kind: Kind, d: any) => ({
  kind,
  adminId: d.adminId ?? null,
  merchantId: d.merchantId ?? null,
  refId: d._id,
  g: gramsOf(KINDS[kind].fields.map((f) => d[f])),
});

const refresh = (kind: Kind): Promise<void> => {
  const running = inflight.get(kind);
  if (running) return running;
  const job = (async () => {
    const cfg = KINDS[kind];
    const Model = cfg.model();
    const select = ["_id", "adminId", "merchantId", ...cfg.fields].join(" ");
    const meta = (await SearchGramMetaModel.findOne({ kind }).lean());
    const started = new Date();
    if (!meta) {
      await SearchGramModel.deleteMany({ kind });
      let batch: any[] = [];
      for await (const d of Model.find({}).select(select).lean().cursor({ batchSize: 5000 })) {
        batch.push(rowOf(kind, d));
        if (batch.length >= 5000) {
          await SearchGramModel.collection.insertMany(batch, { ordered: false });
          batch = [];
        }
      }
      if (batch.length) await SearchGramModel.collection.insertMany(batch, { ordered: false });
    } else {
      const wm: Date = meta.watermark;
      const oid = mongoose.Types.ObjectId.createFromTime(Math.floor(wm.getTime() / 1000));
      const changed = await Model.find({ $or: [{ _id: { $gt: oid } }, { updatedAt: { $gt: wm } }] })
        .select(select)
        .lean();
      if (changed.length) {
        await SearchGramModel.bulkWrite(
          changed.map((d) => ({ replaceOne: { filter: { kind, refId: d._id }, replacement: rowOf(kind, d), upsert: true } })),
          { ordered: false }
        );
      }
    }
    await SearchGramMetaModel.updateOne({ kind }, { $set: { watermark: new Date(started.getTime() - SAFETY_MS) } }, { upsert: true });
  })()
    .catch((e) => log.warn("[search-gram] refresh failed:", e?.message))
    .finally(() => inflight.delete(kind));
  inflight.set(kind, job);
  return job;
};

/** Ids that may match `term` in this tenant, or null → run the plain search. */
export const candidateIds = async (kind: Kind, tenantFilter: Record<string, unknown>, term: string | undefined | null): Promise<mongoose.Types.ObjectId[] | null> => {
  const text = String(term ?? "").trim().toLowerCase();
  if (text.length < 3 || process.env.DISABLE_ROLLUPS === "1") return null;
  const scope: Record<string, unknown> = {};
  if (tenantFilter.adminId !== undefined) scope.adminId = tenantFilter.adminId;
  if (tenantFilter.merchantId !== undefined) scope.merchantId = tenantFilter.merchantId;
  if (!Object.keys(scope).length) return null;
  if (!(await SearchGramMetaModel.exists({ kind }))) {
    void refresh(kind);
    return null;
  }
  await refresh(kind);
  // Look at every fragment's size (cheap, capped) and start from the rarest.
  const pick = gramsOf([text]).slice(0, 30);
  const base = { ...scope, kind };
  const sizes = await Promise.all(pick.map((g) => SearchGramModel.countDocuments({ ...base, g }, { limit: CANDIDATE_CAP + 1 })));
  if (sizes.some((n) => n === 0)) return [];
  const ordered = pick.map((g, i) => ({ g, n: sizes[i] })).sort((a, b) => a.n - b.n).map((x) => x.g);
  const rows = await SearchGramModel.find({ ...base, g: { $all: ordered } })
    .select("refId -_id")
    .limit(CANDIDATE_CAP + 1)
    .lean();
  if (rows.length > CANDIDATE_CAP) return null;
  return rows.map((r) => r.refId);
};

export const warmSearchGrams = async (): Promise<void> => {
  if (process.env.DISABLE_ROLLUPS === "1") return; // kill switch: leave the summaries alone
  for (const k of Object.keys(KINDS) as Kind[]) await refresh(k);
};
