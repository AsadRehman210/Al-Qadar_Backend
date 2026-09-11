import fs from "fs";
import path from "path";

export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const LOGO_DIR = path.join(process.cwd(), "uploads", "logos");
export const LOGO_PUBLIC_PREFIX = "uploads/logos";

const ALLOWED_EXT = new Set([".png", ".jpg", ".jpeg"]);

export const isAllowedLogoExt = (filename: string): boolean =>
  ALLOWED_EXT.has(path.extname(filename || "").toLowerCase());

export const publicLogoPath = (file: { filename: string }): string =>
  `${LOGO_PUBLIC_PREFIX}/${file.filename}`;

export const removeStoredLogo = (logoUrl?: string | null): void => {
  if (!logoUrl || typeof logoUrl !== "string") return;
  const normalized = logoUrl.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!normalized.startsWith(`${LOGO_PUBLIC_PREFIX}/`)) return;
  const filename = path.basename(normalized);
  if (!filename || filename === "." || filename === "..") return;
  const full = path.join(LOGO_DIR, filename);
  if (!full.startsWith(LOGO_DIR)) return;
  try {
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } catch {
    // leftover file is not worth failing the request over
  }
};
