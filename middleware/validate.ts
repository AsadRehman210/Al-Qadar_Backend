import { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { error } from "../source/utility/helper/common";
import { ErrorCode } from "../source/utility/helper/constants/enum";

// "originalInvoiceId" -> "Original invoice id"; ["products", 0, "qty"] -> "Line 1: Qty".
const label = (path: PropertyKey[]): string => {
  const names = path.filter((p) => typeof p === "string") as string[];
  const words = (names[names.length - 1] || "Request body").replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  const row = path.find((p) => typeof p === "number") as number | undefined;
  const name = words.charAt(0).toUpperCase() + words.slice(1);
  return row === undefined ? name : `Line ${row + 1}: ${name}`;
};

// Refuses a body whose fields have the wrong type. The body is passed on
// unchanged, so services see exactly what was sent.
export const validateBody = (schema: z.ZodTypeAny) => (req: Request, res: Response, next: NextFunction) => {
  const checked = schema.safeParse(req.body ?? {});
  if (checked.success) return next();
  const issue = checked.error.issues[0];
  const reason = issue.code === "invalid_type" && !issue.path.length ? "Request body must be an object." : `${label(issue.path)} ${issue.message}`;
  return res.json(error(reason, ErrorCode.failed, reason));
};
