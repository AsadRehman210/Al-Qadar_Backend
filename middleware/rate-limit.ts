import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import * as jwt from 'jsonwebtoken';
import { Request, Response } from 'express';
import { error } from '../source/utility/helper/common';
import { Messages } from '../source/utility/helper/constants/message';
import * as Enums from '../source/utility/helper/constants/enum';

// Same response envelope as every other endpoint (always HTTP 200, error
// distinguished by `success:false` in the body) — the frontend reads
// `response.message`/`response.success`, not the HTTP status, so a plain
// 429 here would be invisible to it.
const rateLimitHandler = (_req: Request, res: Response): Response =>
  res.json(error(Messages.MSG_TOO_MANY_REQUESTS, Enums.ErrorCode.rate_limited));

// The protective limits below are for a real deployment. Locally, hitting
// them mid-testing (repeatedly requesting/verifying an OTP while building
// the flow) is just friction, not a risk — there's no real attacker to
// throttle. So the ceiling itself is environment-aware: effectively
// unlimited outside production, tight once PRODUCTION=TRUE. This can't be
// forgotten at deploy time the way a manually-raised-then-forgotten limit
// could — it automatically re-tightens whenever PRODUCTION is set correctly.
const isProduction = process.env.PRODUCTION === "TRUE";

// Login already has its own per-account lockout (3 failed attempts -> 2h
// lock, see auth-service.ts), but that doesn't stop someone sweeping many
// different accounts from one IP. A generous per-IP ceiling catches that
// without getting in the way of normal use (e.g. a shared office IP with
// several people logging in).
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: isProduction ? 20 : 100000,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

// Password reset (forgot / verify / reset). Without a throttle, forgot-password
// can inbox-bomb an address and burn the SMTP quota, and the other two check a
// guessed 6-digit code. Each step has its own counter per IP + email, so one
// user's resend or typo never blocks the next step, nor other people behind
// the same office IP. A wider per-IP ceiling across all three steps still
// stops one machine from sweeping many addresses.
const otpKey = (req: Request): string => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : "";
  return `${ipKeyGenerator(req.ip || "")}|${email}`;
};
const otpWindowLimiter = (limit: number, keyGenerator?: (req: Request) => string) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: isProduction ? limit : 100000,
    ...(keyGenerator ? { keyGenerator } : {}),
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitHandler,
  });
const otpIpLimiter = otpWindowLimiter(30);
const forgotPasswordLimiter = [otpWindowLimiter(5, otpKey), otpIpLimiter];
const verifyOtpLimiter = [otpWindowLimiter(10, otpKey), otpIpLimiter];
const resetPasswordLimiter = [otpWindowLimiter(5, otpKey), otpIpLimiter];

// ── Per-user API limits ──────────────────────────────────────────────────────
// Everything behind the login is throttled per signed-in user (per IP when the
// token is missing/invalid), so one runaway script or abusive account cannot
// starve the others. The key comes from a VERIFIED token only — a forged token
// can never make someone else's quota run out.
const perMinute = (name: string, prod: number): number => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : isProduction ? prod : 100000;
};
const callerKey = (req: Request): string => {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (token && process.env.TOKEN_KEY) {
    try {
      const d = jwt.verify(token, process.env.TOKEN_KEY) as { id?: string; sub?: string };
      if (d?.id) return `u:${d.id}:${d.sub || ""}`;
    } catch {
      /* fall through to IP */
    }
  }
  return `ip:${ipKeyGenerator(req.ip || "")}`;
};
const apiLimiter = (limit: number, skip?: (req: Request) => boolean) =>
  rateLimit({
    windowMs: 60 * 1000,
    limit,
    keyGenerator: callerKey,
    skip: (req) => req.method === "OPTIONS" || (skip ? skip(req) : false),
    standardHeaders: true,
    legacyHeaders: false,
    handler: rateLimitHandler,
  });
const isHeavy = (req: Request): boolean => /^\/(finance\/reports|analytics)\b/i.test(req.path);
const isWrite = (req: Request): boolean => !["GET", "HEAD", "OPTIONS"].includes(req.method);

// Reads of any kind / writes / report-and-analytics reads. Each request counts
// once in "all" and once more in its own class.
const apiAllLimiter = apiLimiter(perMinute("API_RATE_LIMIT_PER_MIN", 1200));
const apiWriteLimiter = apiLimiter(perMinute("API_WRITE_LIMIT_PER_MIN", 300), (req) => !isWrite(req));
const apiHeavyLimiter = apiLimiter(perMinute("API_REPORT_LIMIT_PER_MIN", 120), (req) => isWrite(req) || !isHeavy(req));

export { loginLimiter, forgotPasswordLimiter, verifyOtpLimiter, resetPasswordLimiter, apiAllLimiter, apiWriteLimiter, apiHeavyLimiter };
