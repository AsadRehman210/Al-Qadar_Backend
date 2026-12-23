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
    // Never keep the client's extension: the stored name gets its real one
    // from the file's own signature once verified (see logoUpload below).
    const ext = path.extname(file.originalname || "").toLowerCase();
    const safe = path
      .basename(file.originalname || "logo", ext)
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 40);
    cb(null, `${Date.now()}-${safe || "logo"}.upload`);
  },
});

// A file is only a logo if its first bytes say so; the declared MIME type and
// file name are chosen by the client and prove nothing.
const sniffImageExt = (fullPath: string): ".png" | ".jpg" | null => {
  let fd: number | null = null;
  try {
    fd = fs.openSync(fullPath, "r");
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    if (head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ".png";
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpg";
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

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
      const file = (req as any).file as { path: string; filename: string } | undefined;
      if (file) {
        const ext = sniffImageExt(file.path);
        if (!ext) {
          try { fs.unlinkSync(file.path); } catch { /* already gone */ }
          res.json(error(Messages.MSG_INVALID_LOGO, Enums.ErrorCode.failed));
          return;
        }
        const finalName = file.filename.replace(/\.upload$/, ext);
        const finalPath = path.join(path.dirname(file.path), finalName);
        fs.renameSync(file.path, finalPath);
        file.filename = finalName;
        file.path = finalPath;
      }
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
