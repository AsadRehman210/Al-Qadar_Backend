import { logAccountEvent } from "../account/account-event-service";
import { isSelfServicePermission } from "../../utility/helper/own-data";
import { log } from "../../utility/helper/logger";
import { ensurePlatformBooks } from "../finance/chart-of-account-service";
import crypto from "crypto";
import bcrypt from "bcrypt";
import { AccountModel, IAccountModel } from "../../model/account/account-model";
import { userModel } from "../../model/user/user-model";
import { OtpModel } from "../../model/otp/otp-model";
import { accountDto, tenantDto } from "../../utility/dtos/account/account-dto";
import { mapDbToDto } from "../../utility/mapper/account/account-mapper";
import { HelperFunctions } from "../../utility/helper/helper-function";
import * as Enums from "../../utility/helper/constants/enum";
import { Messages } from "../../utility/helper/constants/message";
import { syncExpiredStatus, parentAdminInactive } from "../../utility/helper/payment-expiry";
import { newAuthTime } from "../../utility/helper/session";
import { getTenantThemeColor } from "../account/account-service";
import { agenda } from "../../config/agenda";
import { BCRYPT_SALT_ROUNDS } from "../../utility/helper/constants/security";
import { RequestUser } from "../../utility/helper/tenant-scope";
import { countryCodeByName } from "../reference/geo-service";

// Anyone who knows an email can trip the lock on purpose, so it must slow
// down guessing without shutting the real user out for long: 5 tries, then
// 15 minutes (the per-IP login limiter still caps sweeping). Keep in step
// with MSG_TEMP_ACCOUNT_BLOCKED's wording.
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const OTP_TTL_MS = 60 * 1000; // 1 minute, per the requested forgot-password flow
// Wrong guesses allowed against one OTP before it is burned. Independent of the
// per-IP route limiter, so rotating IPs can't brute-force a 6-digit code.
const MAX_OTP_ATTEMPTS = 5;

// Compared against when no account matches an email (see loginAsSubUser).
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("timing-equaliser-not-a-real-password", BCRYPT_SALT_ROUNDS);

// OTPs are stored as a keyed hash, never in plaintext (a DB read must not
// reveal a live reset code). The email is mixed in so equal codes differ.
const hashOtp = (email: string, code: string): string =>
  crypto.createHmac("sha256", process.env.TOKEN_KEY || "").update(`${String(email).toLowerCase()}:${String(code)}`).digest("hex");

/**
 * Checks `otp` against the newest live OTP for the email. A wrong guess is
 * counted against that OTP and burns it at MAX_OTP_ATTEMPTS. Returns the
 * OTP document on a match, otherwise null.
 */
const matchLatestOtp = async (email: string, otp: unknown) => {
  const record = await OtpModel.findOne({ email, used: false, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 });
  if (!record) return null;
  const given = typeof otp === "string" || typeof otp === "number" ? String(otp) : "";
  const a = Buffer.from(hashOtp(email, given));
  const b = Buffer.from(String(record.code));
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return record;
  record.attempts = (record.attempts || 0) + 1;
  if (record.attempts >= MAX_OTP_ATTEMPTS) record.used = true;
  await record.save();
  return null;
};

interface LoginResult {
  errorCode: Enums.ErrorCode;
  message: string;
  result: { account: accountDto; token?: string } | null;
}

const resolveThemeColor = (account: IAccountModel) =>
  getTenantThemeColor({
    adminId: account.adminId
      ? String(account.adminId)
      : account.role === Enums.AccountRole.admin
        ? String(account._id)
        : null,
    merchantId: account.role === Enums.AccountRole.merchant ? String(account._id) : null,
  });

const toTenantDto = (account: IAccountModel, themeColor: string | null): tenantDto => ({
  id: account._id ? String(account._id) : "",
  companyName: account.companyName || account.name || null,
  name: account.name || null,
  phone: account.phone || null,
  email: account.email || null,
  address: account.address || null,
  city: account.city || null,
  country: account.country || null,
  countryCode: countryCodeByName(account.country),
  taxNumber: account.taxNumber || null,
  website: account.website || null,
  currency: account.currency || null,
  businessCategory: account.businessCategory || null,
  themeColor: themeColor || null,
  logoUrl: account.logoUrl || null,
  legalName: account.legalName || null,
  crNumber: account.crNumber || null,
  fiscalYearStartMonth: account.fiscalYearStartMonth || 1,
});

const toSessionAccount = async (account: IAccountModel): Promise<accountDto> => {
  const dto = mapDbToDto(account);
  dto.themeColor = await resolveThemeColor(account);
  dto.tenant = toTenantDto(account, dto.themeColor);
  return dto;
};

const applyOwnerIdentity = (dto: accountDto, account: IAccountModel): accountDto => {
  dto.is_default_user = true;
  dto.is_super_admin = account.role === Enums.AccountRole.super_admin;
  dto.permissions = [];
  return dto;
};

const applySubUserIdentity = (dto: accountDto, user: { _id: unknown; first_name?: string | null; last_name?: string | null; user_name?: string | null; email?: string | null; phone?: string | null; roleId?: unknown }): accountDto => {
  const role = user.roleId as { permissions?: string[]; role_name?: string | null; status?: string | null; ownDataOnly?: boolean } | null;
  dto.userId = String(user._id);
  dto.name = `${user.first_name || ""} ${user.last_name || ""}`.trim() || user.user_name || dto.name;
  dto.email = user.email || null;
  dto.phone = user.phone || dto.phone;
  dto.is_default_user = false;
  dto.is_super_admin = false;
  // Same rule as verifyToken: an inactive Role grants no permissions.
  const granted = role?.status !== "inactive" && Array.isArray(role?.permissions) ? role.permissions : [];
  // The portals build their menu from this list; a self-service login must not
  // be offered pages it is refused on (salary, PF, appraisals...).
  dto.permissions = role?.ownDataOnly ? granted.filter(isSelfServicePermission) : granted;
  dto.roleName = role?.role_name || null;
  dto.ownDataOnly = Boolean(role?.ownDataOnly);
  dto.employeeId = (user as { employeeId?: unknown }).employeeId ? String((user as { employeeId?: unknown }).employeeId) : null;
  return dto;
};

const login = async (
  email: string,
  password: string,
  portal?: Enums.AccountRole
): Promise<LoginResult> => {
  const account = await AccountModel.findOne({ email: email.toLowerCase() });

  if (!account) {
    // No Account with this email — it may still be a sub-user login.
    return loginAsSubUser(email.toLowerCase(), password, portal);
  }

  // A locked account answers exactly like a wrong password (same message, same
  // bcrypt cost) so the response never tells a stranger that the email exists.
  if (account.lock_until && account.lock_until.getTime() > Date.now()) {
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_INVALID_CRED, result: null };
  }

  // Password first: status / portal / role are only revealed to someone who
  // already knows the password (otherwise any guess leaks that the email
  // exists, which portal it belongs to and whether it is deactivated).
  const passwordMatches = await bcrypt.compare(password, account.password || "");
  if (!passwordMatches) {
    const attempts = (account.failed_attempts || 0) + 1;
    if (attempts >= MAX_FAILED_ATTEMPTS) {
      account.failed_attempts = 0;
      account.lock_until = new Date(Date.now() + LOCK_DURATION_MS);
      await logAccountEvent(account._id, "locked", { system: true, lockedUntil: account.lock_until });
    } else {
      account.failed_attempts = attempts;
    }
    await account.save();
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_INVALID_CRED, result: null };
  }

  // A Merchant whose payment period has lapsed is rejected here too, not
  // just eventually noticed elsewhere — persists the flip to inactive so
  // it's visible to whoever manages them without a separate check.
  await syncExpiredStatus(account);

  if (account.status !== Enums.AccountStatus.active || (await parentAdminInactive(account))) {
    return { errorCode: Enums.ErrorCode.de_active, message: Messages.MSG_USER_DEACTIVATED, result: null };
  }

  if (portal && account.role !== portal) {
    return { errorCode: Enums.ErrorCode.unauthorized, message: Messages.MSG_PORTAL_MISMATCH, result: null };
  }

  // Older accounts carry a cheaper hash than today's. They answer a wrong
  // password faster than an unknown email does, which tells a stranger the
  // email exists, so upgrade the hash while we have the password.
  if (bcrypt.getRounds(account.password as string) < BCRYPT_SALT_ROUNDS) {
    account.password = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
  }

  account.failed_attempts = 0;
  account.lock_until = null;
  account.last_login = new Date();
  await account.save();

  const token = HelperFunctions.generateToken({
    id: account._id,
    role: account.role,
    adminId: account.adminId || null,
    authTime: newAuthTime(),
  });

  // The Super Admin's platform books are created on first use.
  if (account.role === Enums.AccountRole.super_admin) {
    await ensurePlatformBooks().catch((err) => log.error("[finance] platform books check failed:", err?.message || err));
  }

  const accountDtoResult = applyOwnerIdentity(await toSessionAccount(account), account);

  return {
    errorCode: Enums.ErrorCode.success,
    message: Messages.MSG_LOGIN_SUCCESS,
    result: { account: accountDtoResult, token },
  };
};

// A sub-user (see user-model.ts) logs in with their own email/password but
// operates entirely inside their parent tenant. The JWT it issues carries the
// PARENT's id/role/adminId so every downstream scope helper + requireRole keeps
// working unchanged; `sub`/`isSubUser` mark it as delegated and drive
// requirePermission (middleware/permission.ts).
const loginAsSubUser = async (
  email: string,
  password: string,
  portal?: Enums.AccountRole
): Promise<LoginResult> => {
  const user = await userModel.findOne({ email, action_type: { $ne: Enums.ActivityFlag.delete } }).populate({
    path: "roleId",
    select: "role_name permissions status ownDataOnly",
  });

  if (!user) {
    // Burn the same bcrypt time a real account costs, so response time doesn't
    // reveal whether the email exists.
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_INVALID_CRED, result: null };
  }

  // A locked account answers exactly like a wrong password (same message, same
  // bcrypt cost) so the response never tells a stranger that the email exists.
  if (user.lock_until && user.lock_until.getTime() > Date.now()) {
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_INVALID_CRED, result: null };
  }

  // Password first: status / portal / role are only revealed to someone who
  // already knows the password (otherwise any guess leaks that the email
  // exists, which portal it belongs to and whether it is deactivated).
  const passwordMatches = await bcrypt.compare(password, user.password || "");
  if (!passwordMatches) {
    const attempts = (user.failed_attempts || 0) + 1;
    if (attempts >= MAX_FAILED_ATTEMPTS) {
      user.failed_attempts = 0;
      user.lock_until = new Date(Date.now() + LOCK_DURATION_MS);
    } else {
      user.failed_attempts = attempts;
    }
    await user.save();
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_INVALID_CRED, result: null };
  }

  // Resolve the parent Account this user belongs to.
  let parent = null;
  if (user.merchantId) {
    parent = await AccountModel.findById(user.merchantId);
  } else if (user.adminId) {
    parent = await AccountModel.findById(user.adminId);
  } else {
    parent = await AccountModel.findOne({ role: Enums.AccountRole.super_admin });
  }

  if (!parent) {
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_INVALID_CRED, result: null };
  }

  await syncExpiredStatus(parent);
  if (parent.status !== Enums.AccountStatus.active || (await parentAdminInactive(parent))) {
    return { errorCode: Enums.ErrorCode.de_active, message: Messages.MSG_USER_DEACTIVATED, result: null };
  }

  if (user.status !== "active") {
    return { errorCode: Enums.ErrorCode.de_active, message: Messages.MSG_USER_DEACTIVATED, result: null };
  }

  if (portal && parent.role !== portal) {
    return { errorCode: Enums.ErrorCode.unauthorized, message: Messages.MSG_PORTAL_MISMATCH, result: null };
  }

  user.failed_attempts = 0;
  user.lock_until = null;
  await user.save();

  const token = HelperFunctions.generateToken({
    id: String(parent._id),
    role: parent.role,
    adminId: parent.adminId || null,
    sub: String(user._id),
    isSubUser: true,
    employeeId: user.employeeId ? String(user.employeeId) : null,
    authTime: newAuthTime(),
  });

  // Identity is the sub-user's; tenant/branding stays the parent Account.
  const dto = applySubUserIdentity(await toSessionAccount(parent), user);

  return {
    errorCode: Enums.ErrorCode.success,
    message: Messages.MSG_LOGIN_SUCCESS,
    result: { account: dto, token },
  };
};

const getSession = async (user: RequestUser): Promise<LoginResult> => {
  const account = await AccountModel.findById(user.id);
  if (!account) {
    return { errorCode: Enums.ErrorCode.token_invalid, message: Messages.MSG_TOKEN_INVALID, result: null };
  }

  await syncExpiredStatus(account);
  if (account.status !== Enums.AccountStatus.active || (await parentAdminInactive(account))) {
    return { errorCode: Enums.ErrorCode.de_active, message: Messages.MSG_USER_DEACTIVATED, result: null };
  }

  if (user.isSubUser && user.sub) {
    const subUser = await userModel
      .findOne({ _id: user.sub, action_type: { $ne: Enums.ActivityFlag.delete } })
      .populate({ path: "roleId", select: "role_name permissions status ownDataOnly" });
    if (!subUser || subUser.status !== "active") {
      return { errorCode: Enums.ErrorCode.de_active, message: Messages.MSG_USER_DEACTIVATED, result: null };
    }
    const dto = applySubUserIdentity(await toSessionAccount(account), subUser);
    return { errorCode: Enums.ErrorCode.success, message: Messages.MSG_DATA_FOUND, result: { account: dto } };
  }

  const dto = applyOwnerIdentity(await toSessionAccount(account), account);
  return { errorCode: Enums.ErrorCode.success, message: Messages.MSG_DATA_FOUND, result: { account: dto } };
};

interface SimpleResult {
  errorCode: Enums.ErrorCode;
  message: string;
}

// Password reset works for both kinds of login: an owner Account, or a
// sub-user (User). Emails are unique across both collections (see
// user-service emailTaken), and Account wins, same as login.
const findResetPrincipal = async (email: string): Promise<any | null> => {
  const normalized = email.toLowerCase().trim();
  const account = await AccountModel.findOne({ email: normalized });
  if (account) return account;
  return userModel.findOne({ email: normalized, action_type: { $ne: Enums.ActivityFlag.delete } });
};

// Always responds success (even for an unknown email) so the endpoint can't
// be used to enumerate registered emails — the OTP is simply never sent for
// one that doesn't exist. A locked account is rejected here too, not just
// at the final reset step, so a locked user gets no OTP at all.
const requestPasswordResetOtp = async (email: string, lang: "en" | "ur" | "ar" = "en"): Promise<SimpleResult> => {
  const account = await findResetPrincipal(email);
  if (!account) {
    return { errorCode: Enums.ErrorCode.success, message: Messages.MSG_OTP_SENT };
  }

  // Locked: no OTP is sent, but the reply is the same as for any other email.
  if (account.lock_until && account.lock_until.getTime() > Date.now()) {
    return { errorCode: Enums.ErrorCode.success, message: Messages.MSG_OTP_SENT };
  }

  const code = HelperFunctions.generateCode();
  await OtpModel.create({
    email: account.email,
    code: hashOtp(account.email as string, code),
    expiresAt: new Date(Date.now() + OTP_TTL_MS),
  });

  // Outside production, SMTP is typically unconfigured (see
  // helper-function.ts's sendOtpEmail failing with "Missing credentials" in
  // local dev) — log the real, randomly-generated code so the flow stays
  // testable without email. This is NOT a fallback code; it's the same
  // random value stored above and required by resetPasswordWithOtp below.
  if (process.env.PRODUCTION !== "TRUE") {
    log.info(`[dev] password reset OTP for ${account.email}: ${code}`);
  }

  // Fire-and-forget via Agenda instead of awaiting the SMTP round-trip
  // directly — the request responds as soon as the OTP is stored, not
  // whenever Gmail's SMTP finishes. If scheduling itself fails (rare —
  // Agenda not yet connected), log it but still tell the caller the OTP
  // flow succeeded, matching sendOtpEmail's own existing swallow-errors
  // behavior (a delivery failure was never surfaced to the caller before).
  try {
    await agenda.now('send-otp-email', { email: account.email, code, lang });
  } catch (err) {
    log.error('[agenda] failed to schedule send-otp-email:', err);
  }

  return { errorCode: Enums.ErrorCode.success, message: Messages.MSG_OTP_SENT };
};

// Read-only check the frontend calls right after the user types the 6-digit
// code, so a wrong/expired OTP surfaces immediately (its own step) instead
// of only at the very end after they've also filled in a new password.
// Deliberately does NOT mark the OTP used or touch failed_attempts (wrong
// guesses only count toward the OTP's own attempt cap) — that
// stays resetPasswordWithOtp's job, so this can be called freely (rate
// limiting on the route is what keeps it from being a guessing oracle).
const verifyPasswordResetOtp = async (email: string, otp: string): Promise<SimpleResult> => {
  const account = await findResetPrincipal(email);
  if (!account) {
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_OTP_INVALID_OR_EXPIRED };
  }

  const otpRecord = await matchLatestOtp(account.email as string, otp);

  if (!otpRecord) {
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_OTP_INVALID_OR_EXPIRED };
  }

  return { errorCode: Enums.ErrorCode.success, message: Messages.MSG_CODE_MATCHED_SUCCESSFULLY };
};

const resetPasswordWithOtp = async (
  email: string,
  otp: string,
  newPassword: string
): Promise<SimpleResult> => {
  const account = await findResetPrincipal(email);
  if (!account) {
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_OTP_INVALID_OR_EXPIRED };
  }

  // Re-checked here, not just at request time — an account can lock (3 more
  // failed logins) in the window between requesting the OTP and using it.
  if (account.lock_until && account.lock_until.getTime() > Date.now()) {
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_OTP_INVALID_OR_EXPIRED };
  }

  const otpRecord = await matchLatestOtp(account.email as string, otp);

  if (!otpRecord) {
    return { errorCode: Enums.ErrorCode.invalid_credentials, message: Messages.MSG_OTP_INVALID_OR_EXPIRED };
  }

  otpRecord.used = true;
  await otpRecord.save();

  account.password = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
  account.failed_attempts = 0;
  // A reset password must end every session opened with the old one.
  account.sessionsValidAfter = new Date();
  await account.save();

  return { errorCode: Enums.ErrorCode.success, message: Messages.MSG_PASSWORD_RESET_SUCCESS };
};

/**
 * Server-side logout: every session of this principal (owner Account, or
 * the sub-user) that started before now is refused from here on. The JWT
 * itself can't be recalled, so this is what makes logout actually end it.
 */
const endSessions = async (user: RequestUser): Promise<void> => {
  const now = new Date();
  if (user.isSubUser && user.sub) {
    await userModel.updateOne({ _id: user.sub }, { $set: { sessionsValidAfter: now } });
    return;
  }
  await AccountModel.updateOne({ _id: user.id }, { $set: { sessionsValidAfter: now } });
};

export { endSessions, login, getSession, requestPasswordResetOtp, verifyPasswordResetOtp, resetPasswordWithOtp };
