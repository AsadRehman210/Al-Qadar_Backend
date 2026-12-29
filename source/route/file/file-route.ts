import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { upload, download } from "../../controller/file/file-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { requirePermission } from "../../../middleware/permission";
import { AccountRole } from "../../utility/helper/constants/enum";
import * as Enums from "../../utility/helper/constants/enum";
import { error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import { FILE_MAX_BYTES } from "../../utility/helper/file-store";

const fileRoute = Router();

const canWrite = requireRole(AccountRole.admin, AccountRole.merchant);
const canRead = requireRole(AccountRole.super_admin, AccountRole.admin, AccountRole.merchant);
// Whoever may save a record that carries a file may upload one.
const mayUpload = requirePermission("employee.create", "employee.edit", "expense.create", "expense.edit", "loan.create", "loan.edit");

const memory = multer({ storage: multer.memoryStorage(), limits: { fileSize: FILE_MAX_BYTES, files: 1 } });
const single = (req: Request, res: Response, next: NextFunction): void => {
  memory.single("file")(req, res, (err: unknown) => {
    if (!err) return next();
    const tooLarge = err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE";
    res.json(error(tooLarge ? Messages.MSG_FILE_TOO_LARGE : Messages.MSG_INVALID_FILE, Enums.ErrorCode.failed));
  });
};

fileRoute
  .post("/", verifyToken, canWrite, mayUpload, single, upload)
  .get("/:id", verifyToken, canRead, download);

export default fileRoute;
