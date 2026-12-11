import { AsyncLocalStorage } from "async_hooks";
import { Query, Schema } from "mongoose";
import { resolveActorId, RequestUser } from "./tenant-scope";

const auditContext = new AsyncLocalStorage<{ actorId: string }>();

const nameCache = new Map<string, { name: string; expires: number }>();
const NAME_CACHE_MS = 60_000;

const currentActor = (): string | null => auditContext.getStore()?.actorId || null;

const runWithActor = (actorId: string | null, next: () => void): void => {
  if (!actorId) {
    next();
    return;
  }
  auditContext.run({ actorId }, next);
};

const lookupActorName = async (id: string): Promise<string | null> => {
  const cached = nameCache.get(id);
  if (cached && cached.expires > Date.now()) return cached.name;

  // Lazy requires avoid a cycle: models import this plugin, and this
  // helper needs Account/User to resolve a display name.
  const { userModel } = require("../../model/user/user-model");
  const { AccountModel } = require("../../model/account/account-model");

  const user = await userModel.findById(id).select("first_name last_name user_name").lean();
  if (user) {
    const name = `${user.first_name || ""} ${user.last_name || ""}`.trim() || user.user_name || null;
    if (name) nameCache.set(id, { name, expires: Date.now() + NAME_CACHE_MS });
    return name;
  }

  const account = await AccountModel.findById(id).select("name").lean();
  const name = account?.name || null;
  if (name) nameCache.set(id, { name, expires: Date.now() + NAME_CACHE_MS });
  return name;
};

const stripClientAudit = (update: Record<string, unknown>): void => {
  delete update.createdBy;
  delete update.createdByName;
  const set = update.$set;
  if (set && typeof set === "object") {
    delete (set as Record<string, unknown>).createdBy;
    delete (set as Record<string, unknown>).createdByName;
  }
};

const stampQuery = async function (this: Query<unknown, unknown>): Promise<void> {
  const update = (this.getUpdate() || {}) as Record<string, unknown>;
  stripClientAudit(update);
  this.setUpdate(update);

  const actor = currentActor();
  if (!actor) return;
  const name = await lookupActorName(actor);
  this.set({ updatedBy: actor, updatedByName: name });

  // An upsert that INSERTS creates the record, so it needs its creator too —
  // otherwise upsert-created rows (attendance, policies, …) show no "Created By".
  if ((this.getOptions() as { upsert?: boolean }).upsert) {
    const u = (this.getUpdate() || {}) as Record<string, unknown>;
    const onInsert = (u.$setOnInsert && typeof u.$setOnInsert === "object" ? u.$setOnInsert : {}) as Record<string, unknown>;
    u.$setOnInsert = { ...onInsert, createdBy: actor, createdByName: name };
    this.setUpdate(u);
  }
};

// Adds updatedBy + denormalized names, and stamps them from the authenticated
// actor (see runWithActor in middleware/auth.ts). HTTP requests always win
// over a client-supplied createdBy. Background jobs have no ALS context, so
// they keep whatever createdBy the caller passed.
const auditPlugin = (schema: Schema): void => {
  if (!schema.path("updatedBy")) {
    schema.add({
      updatedBy: { type: Schema.Types.ObjectId, default: null },
      createdByName: { type: String, default: null },
      updatedByName: { type: String, default: null },
    });
  }

  schema.pre("save", async function () {
    const actor = currentActor();
    if (!actor) return;
    const name = await lookupActorName(actor);
    if (this.isNew) {
      this.set("createdBy", actor);
      this.set("createdByName", name);
    }
    this.set("updatedBy", actor);
    this.set("updatedByName", name);
  });

  schema.pre("insertMany", function (next: (err?: Error) => void, docs: Record<string, unknown>[]) {
    const actor = currentActor();
    if (!actor || !Array.isArray(docs)) {
      next();
      return;
    }
    lookupActorName(actor)
      .then((name) => {
        for (const doc of docs) {
          if (!doc || typeof doc !== "object") continue;
          doc.createdBy = actor;
          doc.createdByName = name;
          doc.updatedBy = actor;
          doc.updatedByName = name;
        }
        next();
      })
      .catch((err) => next(err));
  });

  schema.pre(["findOneAndUpdate", "updateOne", "updateMany"], stampQuery);
};

const mapAudit = (dbModel?: unknown): {
  createdBy: string | null;
  createdByName: string | null;
  updatedBy: string | null;
  updatedByName: string | null;
} => {
  const doc = (dbModel || {}) as {
    createdBy?: unknown;
    updatedBy?: unknown;
    createdByName?: string | null;
    updatedByName?: string | null;
  };
  return {
    createdBy: doc.createdBy ? String(doc.createdBy) : null,
    createdByName: doc.createdByName || null,
    updatedBy: doc.updatedBy ? String(doc.updatedBy) : null,
    updatedByName: doc.updatedByName || null,
  };
};

export { resolveActorId, runWithActor, lookupActorName, auditPlugin, mapAudit };
export type { RequestUser };
