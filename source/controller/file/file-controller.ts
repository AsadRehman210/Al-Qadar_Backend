import { Request, Response } from "express";
import fs from "fs";
import { FileModel } from "../../model/file/file-model";
import * as fileService from "../../service/file/file-service";
import { success, error } from "../../utility/helper/common";
import { Messages } from "../../utility/helper/constants/message";
import * as Enums from "../../utility/helper/constants/enum";
import { RequestUser, resolveTenantScope, resolveActorId } from "../../utility/helper/tenant-scope";
import { ownEmployeeId } from "../../utility/helper/own-data";
import { filePath } from "../../utility/helper/file-store";
import { errorText } from "../../utility/helper/error-text";

const upload = async (req: Request, res: Response): Promise<Response> => {
  try {
    const user = req.user as RequestUser;
    if (!req.file) return res.json(error(Messages.MSG_INVALID_FILE, Enums.ErrorCode.failed));
    const saved = await fileService.create(req.file, resolveTenantScope(user, req.body || {}), resolveActorId(user));
    return res.json(success(Messages.MSG_SAVED, Enums.ErrorCode.success, saved));
  } catch (err) {
    return res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

/** Whose files this login may reach at all. */
const tenantFilter = (user: RequestUser): Record<string, unknown> => {
  if (user.role === Enums.AccountRole.merchant) return { merchantId: user.id };
  if (user.role === Enums.AccountRole.admin) return { adminId: user.id };
  return {};
};

const mayOpen = async (user: RequestUser, fileId: string, createdBy: string): Promise<boolean> => {
  if (!user.isSubUser) return true;
  if (createdBy === resolveActorId(user)) return true;
  const references = await fileService.referencesTo(fileId);
  const own = ownEmployeeId(user);
  if (own) return references.some((r) => r.employeeId === own);
  return references.some((r) => (user.permissions || []).includes(r.permission));
};

const download = async (req: Request, res: Response): Promise<void> => {
  try {
    const user = req.user as RequestUser;
    const file = await FileModel.findOne({ _id: req.params.id, ...tenantFilter(user) }).lean();
    const stored = file && filePath(file.storedName);
    if (!file || !stored || !fs.existsSync(stored) || !(await mayOpen(user, req.params.id, String(file.createdBy)))) {
      res.json(error(Messages.MSG_NO_RECORD, Enums.ErrorCode.not_exist));
      return;
    }
    res.setHeader("Content-Type", file.mime);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader("Cache-Control", "private, no-store");
    res.sendFile(stored);
  } catch (err) {
    res.json(error(Messages.MSG_UNEXPECTED_ERROR, Enums.ErrorCode.exception, errorText(err)));
  }
};

export { upload, download };
