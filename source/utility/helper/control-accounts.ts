import mongoose from "mongoose";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { invalid } from "./input-guard";

/**
 * Accounts whose balance is owned by a sub-ledger: customer invoices (1100),
 * employee loans (1200), stock (1300), fixed assets (1500/1510), supplier
 * invoices (2000) and provident fund (2100). A hand-made entry on one of
 * them moves the ledger without moving the documents behind it — e.g. a
 * bank withdrawal booked straight to 2000 leaves the purchase invoice
 * unpaid, so it gets paid a second time. They only take entries from their
 * own module.
 */
export const CONTROL_ACCOUNT_CODES = new Set(["1100", "1200", "1210", "1300", "1500", "1510", "2000", "2100"]);

interface TenantLike {
  adminId?: string | mongoose.Types.ObjectId | null;
  merchantId?: string | mongoose.Types.ObjectId | null;
}

/**
 * Every account a manual posting touches must be this tenant's, Active, and
 * (unless allowControl) not a sub-ledger control account.
 */
export const assertPostableAccounts = async (
  accountIds: unknown[],
  scope: TenantLike,
  options: { allowControl?: boolean } = {}
): Promise<void> => {
  const ids = [...new Set(accountIds.filter(Boolean).map(String))];
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) invalid("Account not found.");
  const accounts = await ChartOfAccountModel.find({
    _id: { $in: ids },
    adminId: scope.adminId || null,
    merchantId: scope.merchantId || null,
  })
    .select("code name status")
    .lean();
  if (accounts.length !== ids.length) invalid("Account not found.");
  for (const a of accounts) {
    const label = `${a.code || ""} ${a.name || ""}`.trim();
    if (a.status !== "Active") invalid(`Account ${label} is inactive.`);
    if (!options.allowControl && CONTROL_ACCOUNT_CODES.has(String(a.code))) {
      invalid(
        `Account ${label} is kept by its own module (customer/supplier invoices, stock, loans, assets, provident fund). Post it from that module instead of a manual entry.`
      );
    }
  }
};
