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
import express from "express";
import path from "path";
import { Request, Response,NextFunction  } from "express";
const interceptor = require('express-interceptor');
const cors = require("cors");
const app = express();

// Default (qs) query parsing turns `?status[$ne]=Cancelled` into a nested
// object — `{ status: { $ne: 'Cancelled' } }` — which then flows straight
// into buildExactFilters/buildScopeFilter as a live Mongo operator, since
// neither validates that a filter value is a plain string. 'simple' (Node's
// built-in querystring) never produces nested objects/arrays from bracket
// syntax, closing that off at the source. No route in this app relies on
// bracket-style query params (checked all three frontends).
app.set('query parser', 'simple');

import * as config from "./source/config/database"
import router from "./source/route/index"
import jwt from 'jsonwebtoken';
import { JwtPayload, SignOptions } from 'jsonwebtoken';
import { error } from "./source/utility/helper/common";
import { cache } from "./source/utility/helper/cache";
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

// Wide-open CORS is fine for local dev but not for a real deployment — make
// it configurable via env instead of unconditionally allowing every origin.
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim())
  : true; // true = reflect request origin (cors package default), fine for dev
app.use(cors({ origin: allowedOrigins, credentials: true }));
app.use(express.json());
config;
app.get("/", (req: Request, res: Response) => {
  res.send("Hello, World from auth!");
});



const responseHandler = interceptor((req: Request, res: Response) => {

  return {
    isInterceptable: (body: any) => {
      return true;
    },
    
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
    if (key === "limit" && (raw === "all" || String(raw).trim() === "0")) {
      q[key] = raw === "all" ? "all" : "0";
      continue;
    }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 1) delete q[key];
    else q[key] = String(n);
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
      const user = (req as any).user as { id?: string } | undefined;
      const ids = new Set<string>();
      const add = (v: unknown) => {
        if (typeof v === "string" && /^[a-f0-9]{24}$/i.test(v)) ids.add(v);
      };
      add(user?.id);
      add((req.query as any)?.adminId);
      add((req.query as any)?.merchantId);
      add((req.body as any)?.adminId);
      add((req.body as any)?.merchantId);
      const keys = cache.keys();
      // The Super Admin's own (tenant-less) answers are keyed with nulls.
      const own = '"adminId":null,"merchantId":null';
      const drop = ids.size ? keys.filter((k) => k.includes(own) || [...ids].some((id) => k.includes(id))) : keys;
      if (drop.length) cache.del(drop);
    } catch {
      // A cache hiccup must never affect the response that was already sent.
    }
  });
  next();
});

app.use("/api", router);

// Unmatched route — respond with the same JSON envelope as everything else,
// not Express's default HTML 404 page.
app.use((req: Request, res: Response) => {
  res.status(404).json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
});

// Final safety net — catches anything thrown/rejected in a route that wasn't
// already caught locally, so a client never sees a raw stack trace.
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  res.status(500).json(error(Messages.MSG_INTERNAL_SERVER_ERROR, Enums.ErrorCode.exception, err?.message));
});

const port = process.env.PORT || 3001;
app.listen(port, () => {
  console.log("server up and running on PORT :", port);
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
    if (process.env.PRODUCTION === "TRUE") console.error(`\n!!!!! ${msg}\n`);
    else console.warn(msg);
  })
  .catch(() => undefined);
dbReady
  .then(() => ensureDefaultBankAccountsForAllTenants())
  .then(() => ensurePlatformBooks())
  .catch((err) => console.error("[bank] default accounts check failed:", err?.message || err));
startAgenda()
  .then(() => {
    registerAssetDepreciationJobs();
    registerTenantAlertsJob();
  })
  .catch((err) => console.error("[agenda] failed to start:", err));

// Let in-flight jobs finish (or at least stop cleanly) instead of the
// process just vanishing mid-job on a deploy/restart.
process.on("SIGTERM", () => stopAgenda().finally(() => process.exit(0)));
process.on("SIGINT", () => stopAgenda().finally(() => process.exit(0)));

// Mongo/Agenda blips must not take down the HTTP server in local dev.
process.on("unhandledRejection", (reason: any) => {
  console.error("[process] unhandledRejection:", reason?.message || reason);
});
process.on("uncaughtException", (err: Error) => {
  console.error("[process] uncaughtException:", err?.message || err);
});