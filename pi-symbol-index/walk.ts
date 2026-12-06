// Project file walk for pi-symbol-index.
//
// The walk is bounded on three axes: a skip list for trees that never hold indexable source, a
// device check so a mount inside the project is not descended into, and a hard file cap. Each of the
// three reports what it dropped, because an index that is quietly missing files is worse than one
// that says it is incomplete.

import fs from "node:fs/promises";
import type { Dir } from "node:fs";
import path from "node:path";
import type { LanguageConfig } from "./config.ts";
import { AbortedError, type Deadline } from "./lsp.ts";

/** Directory names that never contain the project's own source. */
export const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "vendor",
  "out",
  "dist",
  "build",
  "target",
  "_test",
  ".pi-index",
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".idea",
  ".vscode",
  ".next",
  ".turbo",
  "coverage",
  "bower_components",
]);

export interface WalkResult {
  /** Paths relative to the walk root, sorted for a deterministic index. */
  files: string[];
  /** Directory names skipped by the fixed list or as nested roots, with their relative paths. */
  skipped: Array<{ dir: string; reason: "ignore-list" | "nested-root" | "mount" }>;
  /** True when the file cap stopped the walk. */
  truncated: boolean;
  /** The cap that stopped it. */
  maxFiles: number;
}

/** Markers for a nested build unit of this language. Empty when subdirectories belong to the root. */
function nestedRootMarkers(lang: LanguageConfig): string[] {
  return lang.roots ?? [];
}

async function isNestedRoot(dir: string, markers: string[]): Promise<boolean> {
  for (const marker of markers) {
    try {
      await fs.access(path.join(dir, marker));
      return true;
    } catch {}
  }
  return false;
}

/**
 * Lists the language's source files under `root`.
 *
 * Directory entries are read with `opendir`, which yields between iterations so an abort or a
 * deadline can fire during a large tree. Symbolic links are not followed: a link can point at its own
 * ancestor, and a link into another device is already excluded by the device check.
 */
export async function listProjectFiles(
  root: string,
  lang: LanguageConfig,
  limits: { maxFiles: number },
  deadline: Deadline,
  signal?: AbortSignal,
): Promise<WalkResult> {
  const result: WalkResult = { files: [], skipped: [], truncated: false, maxFiles: limits.maxFiles };
  const extensions = lang.extensions;
  const markers = nestedRootMarkers(lang);
  const rootDevice = await fs.stat(root).then((stat) => stat.dev).catch(() => undefined);

  const walk = async (dir: string): Promise<void> => {
    let handle: Dir;
    try {
      handle = await fs.opendir(dir);
    } catch {
      return;
    }

    try {
      for await (const entry of handle) {
        if (signal?.aborted) throw new AbortedError("Indexing");
        if (deadline.expired) return;

        const fullPath = path.join(dir, entry.name);
        const relative = path.relative(root, fullPath);

        if (entry.isSymbolicLink()) continue;

        if (entry.isDirectory()) {
          if (SKIP_DIRECTORIES.has(entry.name)) {
            result.skipped.push({ dir: relative, reason: "ignore-list" });
            continue;
          }
          if (rootDevice !== undefined) {
            const device = await fs.stat(fullPath).then((stat) => stat.dev).catch(() => rootDevice);
            if (device !== rootDevice) {
              result.skipped.push({ dir: relative, reason: "mount" });
              continue;
            }
          }
          if (markers.length > 0 && (await isNestedRoot(fullPath, markers))) {
            result.skipped.push({ dir: relative, reason: "nested-root" });
            continue;
          }
          if (result.files.length >= limits.maxFiles) {
            result.truncated = true;
            return;
          }
          await walk(fullPath);
          continue;
        }

        if (!entry.isFile()) continue;
        if (!extensions.some((ext) => entry.name.endsWith(ext))) continue;

        if (result.files.length >= limits.maxFiles) {
          result.truncated = true;
          return;
        }
        result.files.push(relative);
      }
    } finally {
      try { await handle.close(); } catch {}
    }
  };

  await walk(root);
  result.files.sort();
  return result;
}

/** Child directories of `root` that carry one of `markers`, sorted. Used by root resolution. */
export async function markedChildDirectories(root: string, markers: string[]): Promise<string[]> {
  const children: string[] = [];
  let handle: Dir;
  try {
    handle = await fs.opendir(root);
  } catch {
    return children;
  }
  try {
    for await (const entry of handle) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      if (await isNestedRoot(path.join(root, entry.name), markers)) children.push(entry.name);
    }
  } finally {
    try { await handle.close(); } catch {}
  }
  return children.sort();
}
