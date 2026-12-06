// Project root resolution and index storage for pi-symbol-index.
//
// A Pi session's working directory is not always the project the model is asking about: the session
// can be launched in a parent folder that holds many repositories, or in a subdirectory of one. Root
// resolution therefore starts from the session cwd, accepts an explicit target from the model, and
// either finds the marked project, narrows to a single marked child, or names the candidates instead
// of guessing.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Config, LanguageConfig } from "./config.ts";
import { markedChildDirectories } from "./walk.ts";

export const INDEX_DIR = ".pi-index";
export const INDEX_FILE = "symbols.json";

/** How far root resolution looks above the session cwd. */
const MAX_UPWARD_LEVELS = 8;
/** Candidates named in an ambiguity error. */
const MAX_REPORTED_CANDIDATES = 8;

export interface DetectedProject {
  lang: LanguageConfig;
  langKey: string;
  projectRoot: string;
  /** Directory the caller asked for, before narrowing or an upward step. */
  requestedRoot: string;
  /** Set when the resolved root is not the requested one. */
  narrowedFrom?: string;
  /** How the root was found, for the tool output. */
  found: "marker" | "index" | "parent" | "child";
}

export class ProjectResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectResolutionError";
  }
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function markerAt(dir: string, lang: LanguageConfig): Promise<string | undefined> {
  for (const marker of lang.detect) {
    if (await exists(path.join(dir, marker))) return marker;
  }
  return undefined;
}

async function hasIndex(dir: string): Promise<boolean> {
  return exists(path.join(dir, INDEX_DIR, INDEX_FILE));
}

/** In index order, so Go wins over TypeScript in a directory that carries both markers. */
function languagesInOrder(config: Config): Array<[string, LanguageConfig]> {
  return Object.entries(config.languages);
}

/**
 * Finds the project that `startDir` belongs to.
 *
 * Order: a marker in `startDir` itself, then ancestors, then a marked child directory, then an
 * existing index there. The upward step stops at a repository root (`.git`) and never accepts the
 * home directory or the filesystem root, so a stray `package.json` in `$HOME` cannot capture every
 * session underneath it. Several marked children are an error: picking one of thirty repositories in
 * a parent folder is how a build ends up indexing the wrong tree.
 */
export async function detectProject(startDir: string, config: Config): Promise<DetectedProject | null> {
  const requestedRoot = path.resolve(startDir);
  const home = path.resolve(os.homedir());

  for (const [langKey, lang] of languagesInOrder(config)) {
    const marker = await markerAt(requestedRoot, lang);
    if (marker) return { lang, langKey, projectRoot: requestedRoot, requestedRoot, found: "marker" };
  }

  let dir = path.dirname(requestedRoot);
  for (let level = 0; level < MAX_UPWARD_LEVELS && dir !== path.dirname(dir); level++) {
    if (dir === home) break;
    for (const [langKey, lang] of languagesInOrder(config)) {
      if (await markerAt(dir, lang)) {
        return { lang, langKey, projectRoot: dir, requestedRoot, narrowedFrom: requestedRoot, found: "parent" };
      }
    }
    if (await exists(path.join(dir, ".git"))) break;
    dir = path.dirname(dir);
  }

  const candidates: Array<{ langKey: string; lang: LanguageConfig; child: string }> = [];
  for (const [langKey, lang] of languagesInOrder(config)) {
    for (const child of await markedChildDirectories(requestedRoot, lang.detect)) {
      candidates.push({ langKey, lang, child });
    }
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    return {
      lang: only.lang,
      langKey: only.langKey,
      projectRoot: path.join(requestedRoot, only.child),
      requestedRoot,
      narrowedFrom: requestedRoot,
      found: "child",
    };
  }

  // An index already in place keeps resolving after its project markers were removed; the caller's
  // staleness check is what reports the missing markers. It is only consulted when the directory
  // holds no marked child of its own, because a stale index left in a parent folder must not hide the
  // candidate list.
  if (candidates.length === 0 && await hasIndex(requestedRoot)) {
    const [langKey, lang] = languagesInOrder(config)[0] ?? [];
    if (lang) return { lang, langKey, projectRoot: requestedRoot, requestedRoot, found: "index" };
  }

  if (candidates.length > 1) {
    const named = candidates.slice(0, MAX_REPORTED_CANDIDATES).map((c) => `${c.child} (${c.langKey})`);
    const more = candidates.length > named.length ? `, and ${candidates.length - named.length} more` : "";
    throw new ProjectResolutionError(
      `${requestedRoot} contains ${candidates.length} projects and no project markers of its own: ` +
      `${named.join(", ")}${more}. Pass target with one of those directories.`,
    );
  }

  return null;
}

/** Error for a directory with no supported project in it or above/inside it. */
export function noLanguageError(requestedRoot: string): ProjectResolutionError {
  return new ProjectResolutionError(
    `No supported language detected in ${requestedRoot}: the symbol index cannot be built or refreshed. ` +
    "Pass target with a project directory, or restore the project markers (e.g. go.mod).",
  );
}

/** Resolves and detects in one step, for tool entry points. */
export async function resolveToolRoot(cwd: string, config: Config, target?: string): Promise<DetectedProject> {
  const requestedRoot = path.resolve(cwd, target ?? ".");
  const detected = await detectProject(requestedRoot, config);
  if (!detected) throw noLanguageError(requestedRoot);
  return detected;
}

/** One line describing where the index was looked for, for tool results. */
export function describeRoot(project: DetectedProject, cwd: string): string {
  const relative = path.relative(cwd, project.projectRoot);
  const shown = relative && !relative.startsWith("..") ? `${relative} (${project.projectRoot})` : project.projectRoot;
  if (!project.narrowedFrom) return shown;
  const reason = project.found === "parent" ? "found in a parent directory" : "the only marked project inside it";
  return `${shown}, ${reason} instead of ${project.narrowedFrom}`;
}

export function indexPath(projectRoot: string): string {
  return path.join(projectRoot, INDEX_DIR, INDEX_FILE);
}

/** Per-root promise chain, so read-modify-write of symbols.json cannot interleave. */
const rootLocks = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` with exclusive access to one root's index file.
 *
 * Pi runs tool calls in parallel, and every index update is a read-modify-write: a build, a partial
 * rebuild, a block replacement and an enrichment pass can otherwise overwrite each other's fields.
 */
export async function withRootLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  // realpath, so a symlinked spelling of the same project shares the lock.
  const key = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const previous = rootLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chained = previous.then(() => gate);
  rootLocks.set(key, chained);

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (rootLocks.get(key) === chained) rootLocks.delete(key);
  }
}

/** Writes an index atomically: a reader sees either the old file or the new one, never a torn one. */
export async function writeIndexFile(projectRoot: string, data: unknown): Promise<void> {
  const target = indexPath(projectRoot);
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2));
    await fs.rename(temp, target);
  } catch (error) {
    try { await fs.rm(temp, { force: true }); } catch {}
    throw error;
  }
}

/** True when a directory looks like a project root for any configured language. */
export async function looksLikeProjectRoot(dir: string, config: Config): Promise<boolean> {
  for (const [, lang] of languagesInOrder(config)) {
    if (await markerAt(dir, lang)) return true;
  }
  return hasIndex(dir);
}
