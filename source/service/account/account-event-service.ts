import mongoose from "mongoose";
import { AccountEventModel, AccountEventType } from "../../model/account/account-event-model";
import { AccountModel } from "../../model/account/account-model";
import { AdminPaymentModel } from "../../model/admin/admin-payment-model";
import { MerchantPaymentModel } from "../../model/merchant/merchant-payment-model";
import { currentActor, lookupActorName } from "../../utility/helper/audit";

export const logAccountEvent = async (
  accountId: unknown,
  type: AccountEventType,
  extra: { reason?: string | null; at?: Date; lockedUntil?: Date; system?: boolean } = {}
): Promise<void> => {
  await AccountEventModel.create({
    accountId: accountId as mongoose.Types.ObjectId,
    type,
    reason: extra.reason || null,
    actorId: extra.system ? null : currentActor() || null,
    at: extra.at || new Date(),
    lockedUntil: extra.lockedUntil || null,
  });
};

/**
 * One timeline for an account, newest first: its events, its payments and the
 * day it was created (the last two also cover history from before events
 * were recorded).
 */
export const getAccountHistory = async (accountId: string, kind: "admin" | "merchant", page: number, limit: number) => {
  const id = new mongoose.Types.ObjectId(accountId);
  const payments = kind === "admin" ? AdminPaymentModel : MerchantPaymentModel;
  const [out] = await AccountEventModel.aggregate([
    { $match: { accountId: id } },
    {
      $unionWith: {
        coll: payments.collection.name,
        pipeline: [
          { $match: { [kind === "admin" ? "adminId" : "merchantId"]: id } },
          {
            $project: {
              type: "payment", at: "$createdAt", actorId: "$recordedBy", amount: 1, currency: 1, method: 1,
              periodStart: 1, periodEnd: 1, reference: 1, reason: "$notes",
            },
          },
        ],
      },
    },
    {
      $unionWith: {
        coll: AccountModel.collection.name,
        pipeline: [{ $match: { _id: id } }, { $project: { type: "created", at: "$createdAt", actorId: "$createdBy" } }],
      },
    },
    { $sort: { at: -1, _id: -1 } },
    { $facet: { rows: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: "n" }] } },
  ]);

  const rows = await Promise.all(
    (out?.rows || []).map(async (r: Record<string, any>) => ({
      id: `${r.type}-${r._id}`,
      type: r.type,
      at: r.at,
      reason: r.reason || null,
      actorName: r.actorId ? await lookupActorName(String(r.actorId)) : null,
      lockedUntil: r.lockedUntil || null,
      amount: r.amount ?? null,
      currency: r.currency || null,
      method: r.method || null,
      reference: r.reference || null,
      periodStart: r.periodStart || null,
      periodEnd: r.periodEnd || null,
    }))
  );
  return { rows, totalCount: out?.total?.[0]?.n || 0 };
};
