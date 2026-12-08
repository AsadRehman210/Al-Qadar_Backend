import { Router } from "express";
import {
  create,
  getAll,
  getSummary,
  get,
  update,
  submit,
  startReview,
  finalize,
} from "../../controller/performance/performance-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const performanceRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);

performanceRoute
  .post("/", verifyToken, canWrite, create)
  .get("/", verifyToken, canRead, getAll)
  .get("/summary", verifyToken, canRead, getSummary)
  .get("/:id", verifyToken, canRead, get)
  .put("/:id", verifyToken, canWrite, update)
  .post("/:id/submit", verifyToken, canWrite, submit)
  .post("/:id/start-review", verifyToken, canWrite, startReview)
  .post("/:id/finalize", verifyToken, canWrite, finalize);

export default performanceRoute;
