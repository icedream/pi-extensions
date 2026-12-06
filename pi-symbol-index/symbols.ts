// Block hashing and symbol name matching for pi-symbol-index.

import { createHash } from "node:crypto";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function crc32(text: string): number {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < text.length; i++) {
    crc ^= text.charCodeAt(i);
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xEDB88320 & (crc & 1) * 0xEDB88320);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

export function toBase36(n: number): string {
  // Mask to 30 bits (max 36^6 - 1 = 2,176,782,335) to guarantee 6 chars
  n = n & 0x3FFFFFF;
  const s = n.toString(36);
  return s.padStart(6, "0");
}

/** Go methods are stored with their receiver, e.g. "(*Calculator).Run", so a query may omit it. */
export function receiverFreeName(name: string): string {
  return name.replace(/^\([^)]*\)\./, "");
}

/** Matches a stored name against the query: itself, receiver-free, or "Receiver.Name". */
export function symbolNameMatches(stored: string, query: string): boolean {
  if (stored === query) return true;
  if (receiverFreeName(stored) === query) return true;
  const m = stored.match(/^\(\*?([^)]+)\)\.(.+)$/);
  return m !== null && `${m[1]}.${m[2]}` === query;
}

/** Column of `identifier` as a whole word in `line`, or -1. Skips longer words that contain it. */
export function findIdentifierColumn(line: string, identifier: string): number {
  if (!identifier) return -1;
  let idx = line.indexOf(identifier);
  while (idx >= 0) {
    const before = line[idx - 1] ?? "";
    const after = line[idx + identifier.length] ?? "";
    if (!/\w/.test(before) && !/\w/.test(after)) return idx;
    idx = line.indexOf(identifier, idx + 1);
  }
  return -1;
}
