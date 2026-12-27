import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";

// One guard for every JSON endpoint:
//  - keys that start with "$" are Mongo operators ({"name":{"$ne":1}}); no
//    form ever sends them, so they are refused instead of reaching a query;
//  - one string may not exceed MAX_STRING characters (a 20,000-character
//    "name" used to be saved as-is on several create APIs);
//  - nesting is capped so a deeply nested payload cannot exhaust the stack.
const MAX_STRING = 5000;
const MAX_DEPTH = 12;

// Per-field ceilings by the common field names every module shares, so a
// 500-character "name" is refused everywhere instead of module by module.
const SHORT = ["name", "title", "firstName", "lastName", "fullName", "companyName", "legalName", "sku", "code", "reference", "referenceNo", "brand", "variantName"];
const FIELD_MAX: Record<string, number> = {
  ...Object.fromEntries(SHORT.map((k) => [k, 150])),
  phone: 30, mobile: 30, email: 254,
  address: 250, city: 100, country: 100,
  notes: 2000, reason: 1000, remarks: 1000,
};

const problem = (value: unknown, depth = 0, key = ""): string | null => {
  if (depth > MAX_DEPTH) return "Request body is nested too deeply.";
  if (typeof value === "string") {
    const cap = FIELD_MAX[key];
    if (cap && value.length > cap) return `${key} is too long (max ${cap} characters).`;
    return value.length > MAX_STRING ? `Text is too long (max ${MAX_STRING} characters per field).` : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const p = problem(item, depth + 1, key);
      if (p) return p;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (key.startsWith("$")) return "Invalid input: field names cannot start with '$'.";
      // A plain-text field sent as an object/array/boolean used to be coerced
      // by String() into "[object Object]" / "true" and saved as the value.
      if (FIELD_MAX[key] !== undefined && v !== null && (typeof v === "object" || typeof v === "boolean")) {
        return `${key} must be text.`;
      }
      const p = problem(v, depth + 1, key);
      if (p) return p;
    }
  }
  return null;
};

export const bodyGuard = (req: Request, res: Response, next: NextFunction) => {
  const message = problem(req.body) || problem(req.query);
  if (!message) return next();
  return res.status(400).json({ success: false, error_code: 400, status: 400, message, error_message: null, result: null });
};

// An Admin can read a merchant's data (?merchantId= drill-down) but never
// change it. Without this, a write carrying merchantId either landed in the
// admin's own books silently or, on update/delete-by-id, reached the merchant's
// record. The role is only read here to choose the stricter rule — real
// authentication still happens in verifyToken on every route.
export const adminReadOnlyOnMerchants = (req: Request, res: Response, next: NextFunction) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  // Setting up a merchant's attendance machine is the one write an Admin does for them.
  if (req.path.startsWith("/merchant") || req.path.startsWith("/auth") || req.path.startsWith("/attendance-device")) return next();
  const raw = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const payload = raw ? (jwt.decode(raw) as { role?: string } | null) : null;
  if (payload?.role !== "admin") return next();
  const has = (v: unknown) => v !== undefined && v !== null && v !== "" && v !== "null";
  if (has((req.query as Record<string, unknown>).merchantId) || has((req.body as Record<string, unknown> | undefined)?.merchantId)) {
    return res.status(400).json({
      success: false, error_code: 400, status: 400, error_message: null, result: null,
      message: "Admins can view a merchant's data but cannot change it. Ask the merchant to make this change.",
    });
  }
  return next();
};
