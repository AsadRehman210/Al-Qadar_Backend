// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./source/types/express.d.ts" />
// A triple-slash reference, not a normal import: express.d.ts is a pure
// ambient `declare global` file with no runtime exports, so a real `import`
// compiles to a `require()` that fails at runtime (nothing to load — a
// .d.ts emits no .js). The reference comment is compile-time only (stripped
// from emitted JS entirely) and is what pulls the file into ts-node's
// program — ts-node resolves files lazily via the require graph starting
// from this entry point, unlike plain `tsc`, which scans the whole project
// by default and would have picked express.d.ts up regardless.
//
// dotenv MUST run before any other local import — ts-node hoists `import`
// statements above these requires, so keep env loading in its own side-effect
// module that every config file also pulls in first.
require("./source/config/load-env");
import { log } from "./source/utility/helper/logger";
import express from "express";
import { requestLog } from "./middleware/request-log";
import { warmOpenSummaries } from "./source/utility/helper/open-balances";
import { warmCashFlowRollups } from "./source/service/finance/reports-service";
import { warmStockSummaries } from "./source/service/warehouse/stock-level-service";
import { warmPurchaseRollups } from "./source/utility/helper/purchase-rollup";
import { warmTopCustomers } from "./source/service/analytics/business-analytics-service";
import { warmSalesRollups } from "./source/utility/helper/sales-rollup";
import { warmAttendanceRegisters } from "./source/service/analytics/hr-report-service";
import { warmSearchGrams } from "./source/utility/helper/search-gram";
import { warmAllRollups } from "./source/utility/helper/ledger-rollup";
import { bodyGuard, adminReadOnlyOnMerchants } from "./middleware/body-guard";
import path from "path";
import { Request, Response,NextFunction  } from "express";
const interceptor = require('express-interceptor');
const cors = require("cors");
import helmet from "helmet";
import mongoose from "mongoose";
import { randomUUID } from "crypto";
const EXPORT_ROW_CAP = Number(process.env.EXPORT_ROW_CAP) || 20000;
const app = express();

// /api/v1 is the same API as /api. The version is removed here, before anything
// reads the path, so permissions, limits and setup checks treat both alike.
app.use((req, _res, next) => {
  if (/^\/api\/v1(\/|\?|$)/i.test(req.url)) {
    req.url = req.url.replace(/^\/api\/v1/i, "/api");
    req.originalUrl = req.url;
  }
  next();
});

// Default (qs) query parsing turns `?status[$ne]=Cancelled` into a nested
// object — `{ status: { $ne: 'Cancelled' } }` — which then flows straight
// into buildExactFilters/buildScopeFilter as a live Mongo operator, since
// neither validates that a filter value is a plain string. 'simple' (Node's
// built-in querystring) never produces nested objects/arrays from bracket
// syntax, closing that off at the source. No route in this app relies on
// bracket-style query params (checked all three frontends).
app.set('query parser', 'simple');

import "./source/config/database";
import router from "./source/route/index"
import jwt from 'jsonwebtoken';
import { JwtPayload, SignOptions } from 'jsonwebtoken';
import { error } from "./source/utility/helper/common";
import { apiAllLimiter, apiWriteLimiter, apiHeavyLimiter } from "./middleware/rate-limit";
import { cache, sharedCache } from "./source/utility/helper/cache";
import { Messages } from "./source/utility/helper/constants/message";
import * as Enums from "./source/utility/helper/constants/enum";
import { startAgenda, stopAgenda } from "./source/config/agenda";
import { dbReady } from "./source/config/database";
import { transactionsSupported } from "./source/utility/helper/transaction";
import { ensurePlatformBooks } from "./source/service/finance/chart-of-account-service";
import { ensureDefaultBankAccountsForAllTenants } from "./source/service/finance/bank-account-service";
import { HelperFunctions } from "./source/utility/helper/helper-function";
import { registerArchiveJob } from "./source/utility/helper/archive";
import { registerAssetDepreciationJobs } from "./source/service/asset/asset-depreciation-job";
import { registerTenantAlertsJob } from "./source/service/notification/tenant-alerts-job";
import { zktecoRoute, punchPushRoute } from "./source/route/attendance/device-intake-route";
import { translateResponses } from "./source/utility/i18n/translate";

// Wide-open CORS is fine for local dev but not for a real deployment — make
// it configurable via env instead of unconditionally allowing every origin.
// In production an unset list means "no cross-origin access" (fail closed), never
// "reflect whatever origin asks" — that would let any site call the API with a
// logged-in user's browser.
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim())
  : process.env.PRODUCTION === "TRUE"
    ? false
    : true; // true = reflect request origin (cors package default), fine for dev
// Security headers (nosniff, frame denial, referrer policy, HSTS, CSP...). This is
// a JSON API, so the default CSP is harmless; uploads are served cross-origin to
// the portals, hence the relaxed resource policy.
app.disable("x-powered-by");
// Behind a reverse proxy every request would otherwise look like it comes from
// the proxy's IP, so the per-IP login/OTP limits would lock everyone out
// together. Set TRUST_PROXY (e.g. 1 = one proxy hop) only when a proxy is in front.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({ origin: allowedOrigins, credentials: true }));
// Before the body parser and rate limits so their errors are translated too.
app.use(translateResponses);
// Every request gets an id (taken from a sane incoming X-Request-Id, else made up)
// that is echoed in the response header and in error logs, so a user's report can
// be matched to a server log line.
app.use((req: Request, res: Response, next: NextFunction) => {
  const incoming = String(req.headers["x-request-id"] || "");
  const id = /^[\w.-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  (req as any).id = id;
  res.setHeader("X-Request-Id", id);
  next();
});
app.use(requestLog);
// Explicit body cap (default is 100kb; stated so it is a decision, not an accident).
app.use(express.json({ limit: "1mb" }));
// Liveness (process is up) and readiness (database answers). For load balancers,
// uptime monitors and deploy scripts; no auth, no data.
app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
});
app.get("/ready", async (_req: Request, res: Response) => {
  try {
    if (mongoose.connection.readyState !== 1) throw new Error("db not connected");
    await Promise.race([
      mongoose.connection.db!.admin().ping(),
      new Promise((_r, rej) => setTimeout(() => rej(new Error("db ping timeout")), 2000)),
    ]);
    res.json({ status: "ready" });
  } catch {
    res.status(503).json({ status: "not-ready" });
  }
});
app.get("/", (req: Request, res: Response) => {
  res.send("Hello, World from auth!");
});



const responseHandler = interceptor((req: Request, res: Response) => {

  return {
    // JSON only: the interceptor reads the body as UTF-8 text, which destroys
    // any binary reply (photos, scanned documents).
    isInterceptable: (_body: any) => /json/i.test(String(res.getHeader("Content-Type") || "")),
    
    intercept: (body: any, send:any) => {
      try {
        // Attempt to parse the response body as JSON
        const parsedBody = JSON.parse(body);
        let token =req.headers.authorization;
        if(token)
        {
          token = token.replace('Bearer ', '');
          const decoded: JwtPayload = jwt.verify(token, process.env.TOKEN_KEY || "") as JwtPayload;
          const TOKEN_KEY = process.env.TOKEN_KEY;
          const expiresIn = process.env.TOKEN_TIME;
          if (TOKEN_KEY && expiresIn) {
            // Re-sign with the FULL original payload (role, adminId, etc.),
            // not just user_id — the old version silently dropped every
            // custom claim on every single authenticated request after login.
            // iat/exp/nbf are stripped since jwt.sign() rejects them when
            // expiresIn is also passed.
            const { iat, exp, nbf, ...claims } = decoded;
            parsedBody.token = jwt.sign(claims, TOKEN_KEY, {
              expiresIn: expiresIn as SignOptions["expiresIn"],
            });
          }
        }

        res.send(parsedBody);
      } catch (err) {
        // If the response body cannot be parsed as JSON, or the token is
        // expired/invalid, send the original response untouched — the
        // route's own verifyToken middleware already ran (or will run on
        // the next request) and is the actual authority on rejecting it.
        send(body);
      }
    },
  };
});

// Attendance machines call these directly, without a login.
app.use("/iclock", zktecoRoute);
app.use("/device", punchPushRoute);
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

app.use(responseHandler);

// Middleware to prevent caching
const noCacheMiddleware = (req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  next();
};

// Apply this middleware to your routes or globally
app.use(noCacheMiddleware);

// List paging guard, once for every endpoint: a negative / zero / non-numeric
// page or limit (e.g. ?page=-1) made Mongo throw "skip must be >= 0" -> 500 on
// ~40 list APIs. Bad values are dropped so each controller falls back to its
// own default; good values are normalised to whole numbers.
app.use("/api", (req: Request, _res: Response, next: NextFunction) => {
  const q = req.query as Record<string, unknown>;
  for (const key of ["page", "limit"]) {
    if (q[key] === undefined) continue;
    const raw = Array.isArray(q[key]) ? (q[key] as unknown[])[0] : q[key];
    // limit=all and limit=0 both mean "every row" (reports, exports). They
    // used to be dropped here, so those calls silently got the default page.
    // "Every row" is capped: with hundreds of thousands of rows, one
    // ?limit=0 (an export, or anyone's curl) made Node build the whole result
    // and run out of memory — the entire API went down. The cap is returned
    // in X-Export-Cap so an export can tell the user it was cut short.
    if (key === "limit" && (raw === "all" || String(raw).trim() === "0")) {
      q[key] = String(EXPORT_ROW_CAP);
      _res.setHeader("X-Export-Cap", String(EXPORT_ROW_CAP));
      continue;
    }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1) delete q[key];
    else q[key] = key === "limit" ? String(Math.min(n, EXPORT_ROW_CAP)) : String(n);
  }
  next();
});

// Analytics answers are cached for a few seconds. Any successful change
// (POST / PUT / PATCH / DELETE) drops the cached answers of the tenant it
// touched, so a figure never lags behind what was just saved.
app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    try {
      const user = (req).user as { id?: string; adminId?: string | null } | undefined;
      const ids = new Set<string>();
      const add = (v: unknown) => {
        if (typeof v === "string" && /^[a-f0-9]{24}$/i.test(v)) ids.add(v);
      };
      add(user?.id);
      add(user?.adminId);
      add((req.query)?.adminId);
      add((req.query)?.merchantId);
      add((req.body)?.adminId);
      add((req.body)?.merchantId);
      const keys = cache.keys();
      // The Super Admin's own (tenant-less) answers are keyed with nulls.
      const own = '"adminId":null,"merchantId":null';
      const drop = ids.size ? keys.filter((k) => k.includes(own) || [...ids].some((id) => k.includes(id))) : keys;
      if (drop.length) cache.del(drop);
      const sharedKeys = sharedCache.keys();
      const sharedDrop = ids.size ? sharedKeys.filter((k) => k.includes(own) || [...ids].some((id) => k.includes(id))) : sharedKeys;
      if (sharedDrop.length) sharedCache.del(sharedDrop);
    } catch {
      // A cache hiccup must never affect the response that was already sent.
    }
  });
  next();
});

// While the database is unreachable answer at once instead of letting every
// request wait for a timeout; the connection comes back by itself.
app.use("/api", (_req: Request, res: Response, next: NextFunction) => {
  if (mongoose.connection.readyState === 1) return next();
  res.setHeader("Retry-After", "5");
  return res.status(503).json(error("The service is temporarily unavailable. Please try again in a few seconds.", Enums.ErrorCode.exception));
});
app.use("/api", apiAllLimiter, apiWriteLimiter, apiHeavyLimiter);
app.use("/api", bodyGuard);
app.use("/api", adminReadOnlyOnMerchants);
app.use("/api", router);

// Unmatched route — respond with the same JSON envelope as everything else,
// not Express's default HTML 404 page.
app.use((req: Request, res: Response) => {
  res.status(404).json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
});

// Final safety net — catches anything thrown/rejected in a route that wasn't
// already caught locally, so a client never sees a raw stack trace.
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  // Client mistakes in the request body are a 400/413, not a server error, and
  // the parser's own text (which quotes the bad input) is never echoed back.
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json(error("Request body is not valid JSON.", Enums.ErrorCode.failed));
  }
  if (err?.type === "entity.too.large" || err?.status === 413) {
    return res.status(413).json(error("Request body is too large.", Enums.ErrorCode.failed));
  }
  log.error(`[error] request ${(req as any).id || "-"} ${req.method} ${req.originalUrl.split("?")[0]}:`, err);
  // Internal detail only outside production.
  const detail = process.env.PRODUCTION === "TRUE" ? undefined : err?.message;
  return res.status(500).json(error(Messages.MSG_INTERNAL_SERVER_ERROR, Enums.ErrorCode.exception, detail));
});

// Refuse to start without the settings every request depends on, instead of
// failing later on the first login with a confusing error.
const missing = ["TOKEN_KEY", "TOKEN_TIME"].filter((k) => !process.env[k]);
if (missing.length) {
  log.error(`[config] Missing required environment setting(s): ${missing.join(", ")} — see .env.example.`);
  process.exit(1);
}
if (process.env.PRODUCTION === "TRUE") {
  const key = process.env.TOKEN_KEY || "";
  if (key.length < 32 || /replace-with|change-this|secret$/i.test(key)) {
    log.error("[config] TOKEN_KEY must be a random value of at least 32 characters in production.");
    process.exit(1);
  }
  if (!process.env.ALLOWED_ORIGINS) log.warn("[config] ALLOWED_ORIGINS is not set: cross-origin browser access is disabled.");
}

const port = process.env.PORT || 4001;
const server = app.listen(port, () => {
  log.info("server up and running on PORT :", port);
});
// Node closes an idle connection after 5s by default, which can happen just as
// the client (or a proxy in front) reuses it and shows up as a reset request.
// Keep idle connections longer than the usual 60s proxy timeout.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.on("error", (err: any) => {
  log.error(err?.code === "EADDRINUSE" ? `[server] Port ${port} is already in use — is another copy running?` : `[server] ${err?.message || err}`);
  process.exit(1);
});

// Define job handlers first, then start Agenda only after mongoose is
// connected. Scheduling (agenda.every) must not run against a half-open
// Agenda mongo client — that used to crash nodemon on Mongo timeouts.
HelperFunctions.registerEmailJobs();
registerArchiveJob();
// Every tenant's default Cash on Hand / Bank - Main gets its Bank & Cash
// record (idempotent upsert) so it shows there with its real balance.
// Payroll, invoices, stock and ledger writes are only all-or-nothing on a
// replica set. Say so loudly at startup instead of one quiet warning on the
// first write — in production this must be fixed in the database setup.
dbReady
  .then(() => transactionsSupported())
  .then((ok) => {
    if (ok) return;
    const msg =
      "[db] MongoDB is NOT a replica set — multi-step writes (payroll, invoices, stock, journals) run WITHOUT transactions and can be left half-done on a failure. Run MongoDB as a replica set (a single-node one is enough).";
    if (process.env.PRODUCTION === "TRUE") log.error(`\n!!!!! ${msg}\n`);
    else log.warn(msg);
  })
  .catch(() => undefined);
// Balance reports read a daily rollup of the ledger; build/extend it for every
// tenant now and keep it fresh (reads stay exact either way — see ledger-rollup.ts).
dbReady
  .then(() => warmOpenSummaries())
  .then(() => setInterval(() => void warmOpenSummaries().catch(() => undefined), 5 * 60 * 1000).unref())
  .catch((err) => log.error("[open-invoice] warm-up failed:", err?.message || err));
dbReady
  .then(() => warmCashFlowRollups())
  .then(() => setInterval(() => void warmCashFlowRollups().catch(() => undefined), 5 * 60 * 1000).unref())
  .catch((err) => log.error("[cashflow-rollup] warm-up failed:", err?.message || err));
dbReady
  .then(() => warmStockSummaries())
  .then(() => setInterval(() => void warmStockSummaries().catch(() => undefined), 5 * 60 * 1000).unref())
  .catch((err) => log.error("[stock-summary] warm-up failed:", err?.message || err));
dbReady
  .then(() => warmPurchaseRollups())
  .then(() => setInterval(() => void warmPurchaseRollups().catch(() => undefined), 5 * 60 * 1000).unref())
  .catch((err) => log.error("[purchase-rollup] warm-up failed:", err?.message || err));
dbReady
  .then(() => warmSalesRollups())
  .then(() => warmTopCustomers())
  .then(() => setInterval(() => void warmSalesRollups().catch(() => undefined), 5 * 60 * 1000).unref())
  .catch((err) => log.error("[sales-rollup] warm-up failed:", err?.message || err));
dbReady
  .then(() => warmAttendanceRegisters())
  .then(() => setInterval(() => void warmAttendanceRegisters().catch(() => undefined), 3 * 60 * 1000).unref())
  .catch((err) => log.error("[attendance-register] warm-up failed:", err?.message || err));
dbReady
  .then(() => warmSearchGrams())
  .then(() => setInterval(() => void warmSearchGrams().catch(() => undefined), 5 * 60 * 1000).unref())
  .catch((err) => log.error("[search-gram] warm-up failed:", err?.message || err));
dbReady
  .then(() => warmAllRollups())
  .then(() => {
    setInterval(() => void warmAllRollups().catch(() => undefined), 5 * 60 * 1000).unref();
  })
  .catch((err) => log.error("[rollup] warm-up failed:", err?.message || err));
dbReady
  .then(() => ensureDefaultBankAccountsForAllTenants())
  .then(() => ensurePlatformBooks())
  .catch((err) => log.error("[bank] default accounts check failed:", err?.message || err));
startAgenda()
  .then(() => {
    registerAssetDepreciationJobs();
    registerTenantAlertsJob();
  })
  .catch((err) => log.error("[agenda] failed to start:", err));

// Let in-flight jobs finish (or at least stop cleanly) instead of the
// process just vanishing mid-job on a deploy/restart.
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`[server] ${signal} received — finishing in-flight requests and jobs`);
  // Hard stop if something hangs, so a deploy is never stuck on this process.
  setTimeout(() => process.exit(1), 15000).unref();
  server.close(); // stop taking new connections; existing requests complete
  stopAgenda()
    .catch(() => undefined)
    .then(() => mongoose.connection.close())
    .catch(() => undefined)
    .finally(() => process.exit(0));
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Mongo/Agenda blips must not take down the HTTP server in local dev.
process.on("unhandledRejection", (reason: any) => {
  log.error("[process] unhandledRejection:", reason?.message || reason);
});
process.on("uncaughtException", (err: Error) => {
  log.error("[process] uncaughtException:", err?.message || err);
});