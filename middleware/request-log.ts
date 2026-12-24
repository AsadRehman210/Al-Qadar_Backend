import { NextFunction, Request, Response } from "express";
import { log } from "../source/utility/helper/logger";
import { ErrorCode } from "../source/utility/helper/constants/enum";

// One line per API request: who, what, how long, and why it was refused.
// Failures answer HTTP 200 with success:false, so the status code alone would
// make every request look fine. Bodies, query strings and headers are never logged.
export const requestLog = (req: Request, res: Response, next: NextFunction): void => {
  const started = process.hrtime.bigint();
  let failure: { code?: number; reason?: string } | null = null;

  const json = res.json.bind(res);
  res.json = (body) => {
    // First call only: the token-refresh interceptor sends the (by then translated) body again.
    if (!failure && body && body.success === false) failure = { code: body.error_code, reason: body.error_message || body.message };
    return json(body);
  };

  res.on("finish", () => {
    if (req.path === "/health" || req.path === "/ready") return;
    const user = (req).user as { id?: string; sub?: string } | undefined;
    const entry = {
      requestId: (req as any).id,
      method: req.method,
      path: req.originalUrl.split("?")[0],
      status: res.statusCode,
      ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      userId: user?.sub || user?.id,
      ...(failure ? { errorCode: failure.code, reason: failure.reason } : {}),
    };
    const broken = res.statusCode >= 500 || failure?.code === ErrorCode.exception;
    log.raw[broken ? "error" : failure ? "warn" : "info"](entry, "request");
  });
  next();
};
