import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { UsageError } from "../api/errors.js";
import { ensurePrivateDir } from "../config/paths.js";
import type { AttachmentRef } from "./library.js";

export const MAX_TEXT_BYTES = 512 * 1024;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export interface LoadedAttachment {
  ref: AttachmentRef;
  text?: string;
  dataUrl?: string;
}

function imageMime(file: string): string | null {
  return IMAGE_TYPES[path.extname(file).toLowerCase()] ?? null;
}

export function attachmentStoreDir(dataDir: string): string {
  return path.join(dataDir, "attachments");
}

export function loadAttachment(file: string, _dataDir?: string): LoadedAttachment {
  const resolved = path.resolve(file);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new UsageError(`Cannot read attachment: ${file}`);
  }
  if (!stat.isFile()) throw new UsageError(`Not a regular file: ${file}`);
  const mime = imageMime(resolved);
  const kind = mime ? "image" : "text";
  if (kind === "image" && stat.size > MAX_IMAGE_BYTES) {
    throw new UsageError(`Image is ${(stat.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
  }
  if (kind === "text" && stat.size > MAX_TEXT_BYTES) {
    throw new UsageError(`Text file is ${(stat.size / 1024).toFixed(0)} KB; the limit is ${MAX_TEXT_BYTES / 1024} KB.`);
  }
  const ref: AttachmentRef = {
    id: crypto.randomUUID(),
    name: path.basename(resolved),
    kind,
    mime: mime ?? "text/plain",
    size: stat.size,
    path: resolved,
  };
  if (kind === "image") {
    const data = fs.readFileSync(resolved);
    return { ref, dataUrl: `data:${ref.mime};base64,${data.toString("base64")}` };
  }
  const text = fs.readFileSync(resolved, "utf8");
  if (text.includes("\u0000")) throw new UsageError(`Binary file cannot be attached as text: ${file}`);
  return { ref, text };
}

export function storeAttachment(dataDir: string, loaded: LoadedAttachment): string {
  const dir = attachmentStoreDir(dataDir);
  ensurePrivateDir(dir);
  const target = path.join(dir, `${loaded.ref.id}${path.extname(loaded.ref.name) || ""}`);
  fs.copyFileSync(loaded.ref.path, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
  }
  return target;
}

export function attachmentPromptText(loaded: LoadedAttachment[]): string {
  const texts = loaded.filter((item) => item.text !== undefined);
  if (texts.length === 0) return "";
  const blocks = texts.map((item) => {
    const fence = "```";
    return `${fence}file: ${item.ref.name}\n${item.text}\n${fence}`;
  });
  return blocks.join("\n\n");
}

export function imageAttachments(loaded: LoadedAttachment[]): Array<{ ref: AttachmentRef; dataUrl: string }> {
  return loaded
    .filter((item): item is LoadedAttachment & { dataUrl: string } => item.dataUrl !== undefined)
    .map((item) => ({ ref: item.ref, dataUrl: item.dataUrl }));
}
