import { Model } from "mongoose";

// Money-moving status changes (Paid, Disbursed, Reimbursed, ...) used to be
// read -> check status in memory -> save -> post journal. Two concurrent
// requests (a double click, two tabs) could both pass the in-memory check
// and each post a full journal entry. The DB runs standalone (no replica
// set), so multi-document transactions aren't available — instead the
// status flip itself is a single conditional findOneAndUpdate: only the
// request whose filter still matches the old status gets the document
// back; every other one gets null and stops before touching the ledger.
export type ClaimOutcome<D> =
  | { ok: true; doc: D }
  | { ok: false; reason: "not_found" | "invalid_status" };

export const claimTransition = async <D>(
  model: Model<any>,
  query: Record<string, unknown>,
  fromStatuses: string[],
  set: Record<string, unknown>,
  statusField = "status"
): Promise<ClaimOutcome<D>> => {
  const doc = await model.findOneAndUpdate(
    { ...query, [statusField]: { $in: fromStatuses } },
    { $set: set },
    { returnDocument: "after" }
  );
  if (doc) return { ok: true, doc: doc as D };
  const exists = await model.exists(query);
  return { ok: false, reason: exists ? "invalid_status" : "not_found" };
};

// Undo a claim when the follow-up work (journal posting, sub-ledger
// updates) throws, so the record isn't left "Paid" with nothing behind it.
export const releaseTransition = async (
  model: Model<any>,
  id: unknown,
  restore: Record<string, unknown>
): Promise<void> => {
  await model.updateOne({ _id: id }, { $set: restore });
};
