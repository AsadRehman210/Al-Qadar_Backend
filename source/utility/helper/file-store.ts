import fs from "fs";
import path from "path";

// Outside /uploads on purpose: that folder is public, these files are not.
export const FILE_DIR = path.join(process.cwd(), "private-uploads");
export const FILE_MAX_BYTES = 5 * 1024 * 1024;
export const FILE_URL = /^\/file\/([a-f0-9]{24})$/;

const SIGNATURES: Array<{ mime: string; ext: string; bytes: number[] }> = [
  { mime: "application/pdf", ext: ".pdf", bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { mime: "image/png", ext: ".png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: "image/jpeg", ext: ".jpg", bytes: [0xff, 0xd8, 0xff] },
];

/** The type the first bytes prove, whatever the client called the file. */
export const sniffFile = (content: Buffer) => SIGNATURES.find((s) => s.bytes.every((b, i) => content[i] === b)) || null;

export const writeFile = (storedName: string, content: Buffer): void => {
  fs.mkdirSync(FILE_DIR, { recursive: true });
  fs.writeFileSync(path.join(FILE_DIR, storedName), content);
};

export const filePath = (storedName: string): string => path.join(FILE_DIR, path.basename(storedName));
