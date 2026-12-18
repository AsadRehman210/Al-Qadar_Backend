import { BankAccountModel } from "../../model/finance/bank-account-model";
import { ChartOfAccountModel } from "../../model/finance/chart-of-account-model";
import { TenantScope } from "../../utility/helper/tenant-scope";
import { invalid } from "../../utility/helper/input-guard";
import { resolveAccountByCode } from "./journal-service";
import { ensurePlatformBooks } from "./chart-of-account-service";
import * as incomeEntryService from "./income-entry-service";

// The Super Admin's own books (no admin, no merchant).
const PLATFORM_SCOPE: TenantScope = { adminId: null, merchantId: null };
const PLATFORM_FEE_REVENUE_CODE = "4000";

interface PlatformFeeInput {
  /** "Admin" / "Merchant" — only used in the income description. */
  kind: "Admin" | "Merchant";
  name: string;
  amount: number;
  date: Date | string;
  method?: string | null;
  reference?: string | null;
  /** Optional: which platform Bank/Cash account receives the money. */
  depositAccountId?: string | null;
  recordedBy: string;
}

const today = (): string => new Date().toISOString().slice(0, 10);

/**
 * A subscription / renewal payment that the Super Admin records is platform
 * revenue: it becomes an Income entry in the platform books (Debit Bank or
 * Cash, Credit Operating Revenue) through the same engine as every other
 * income. Runs inside the caller's transaction, so a refused posting (e.g.
 * closed books) rolls the payment back too. Only call it for payments the
 * platform actually received — never for a Merchant paying their own Admin.
 */
export const postPlatformFeeIncome = async (input: PlatformFeeInput): Promise<void> => {
  await ensurePlatformBooks();

  let bankAccountId = input.depositAccountId || null;
  if (bankAccountId) {
    const owned = await BankAccountModel.exists({ _id: bankAccountId, ...PLATFORM_SCOPE });
    if (!owned) invalid("The selected deposit account does not belong to the platform books.");
  } else {
    // Cash payments land in Cash on Hand, everything else in the main bank.
    const code = /^cash$/i.test(String(input.method || "").trim()) ? "1000" : "1010";
    const chart = await ChartOfAccountModel.findOne({ ...PLATFORM_SCOPE, code }).select("_id").lean();
    const bank = chart ? await BankAccountModel.findOne({ chartAccountId: chart._id }).select("_id").lean() : null;
    if (!bank) invalid("The platform has no default bank/cash account. Add one in Finance → Bank & Cash.");
    bankAccountId = String(bank!._id);
  }

  const revenue = await resolveAccountByCode(PLATFORM_SCOPE, PLATFORM_FEE_REVENUE_CODE, input.recordedBy);
  if (!revenue) invalid("The platform chart of accounts has no Operating Revenue (4000) account.");

  // A payment dated ahead of today still counts as received now.
  const iso = new Date(input.date).toISOString().slice(0, 10);
  await incomeEntryService.create(
    {
      date: iso > today() ? today() : iso,
      source: `${input.kind} portal fee — ${input.name}`,
      description: [input.method, input.reference].filter(Boolean).join(" · ") || undefined,
      amount: input.amount,
      bankAccountId: bankAccountId!,
      revenueAccountId: String(revenue!._id),
    },
    PLATFORM_SCOPE,
    input.recordedBy
  );
};
