import fs from "fs";
import path from "path";
import multer from "multer";
import { Request, Response, NextFunction } from "express";
import { error } from "../source/utility/helper/common";
import { Messages } from "../source/utility/helper/constants/message";
import * as Enums from "../source/utility/helper/constants/enum";
import {
  LOGO_DIR,
  LOGO_MAX_BYTES,
  isAllowedLogoExt,
} from "../source/utility/helper/logo-upload";

fs.mkdirSync(LOGO_DIR, { recursive: true });

const logoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, LOGO_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const safe = path
      .basename(file.originalname || "logo", ext)
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 40);
    cb(null, `${Date.now()}-${safe || "logo"}${ext}`);
  },
});

const logoFileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
  const mimeOk = /^image\/(png|jpe?g)$/i.test(file.mimetype || "");
  if (mimeOk || isAllowedLogoExt(file.originalname || "")) {
    cb(null, true);
    return;
  }
  cb(new Error(Messages.MSG_INVALID_LOGO));
};

const logoMulter = multer({
  storage: logoStorage,
  limits: { fileSize: LOGO_MAX_BYTES },
  fileFilter: logoFileFilter,
});

const logoUpload = (req: Request, res: Response, next: NextFunction): void => {
  logoMulter.single("logo")(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      res.json(error(Messages.MSG_LOGO_TOO_LARGE, Enums.ErrorCode.failed));
      return;
    }
    const message = err instanceof Error ? err.message : Messages.MSG_INVALID_LOGO;
    res.json(error(message, Enums.ErrorCode.failed));
  });
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, "uploads/");
    },
    filename: (_req, file, cb) => {
      cb(null, Date.now() + "-" + file.originalname);
    },
  }),
});

export { upload, logoUpload };
