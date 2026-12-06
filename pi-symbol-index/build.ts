// Building and refreshing the symbol index for pi-symbol-index.

import fs from "node:fs/promises";
import path from "node:path";
import { EXTENSION_DIR, loadConfig, resolveLimits, type Config, type LanguageConfig, type Limits } from "./config.ts";
import {
  AbortedError,
  BudgetExceededError,
  Deadline,
  LspFailureError,
  LspSession,
  fileUri,
  findServer,
  throwIfAborted,
  throwIfExpired,
  uriToPath,
} from "./lsp.ts";
import { detectProject, indexPath, noLanguageError, withRootLock, writeIndexFile, type DetectedProject } from "./project.ts";
import { crc32, findIdentifierColumn, receiverFreeName, sha256, toBase36 } from "./symbols.ts";
import { extractSymbolsFromTsProgram, usesTypeScriptCompiler } from "./typescript.ts";
import type { BlockIndex, BuildReport, IndexFileStatus, IndexSymbol, PiIndex, RebuildHooks } from "./types.ts";
import { listProjectFiles } from "./walk.ts";
import { SymbolKind } from "vscode-languageserver-types";

/** Kinds whose usages and call hierarchy are worth resolving. */
const ENRICHABLE_KINDS = ["function", "method", "interface", "struct", "class"];
/** Call hierarchy items resolved per symbol; gopls returns one per overload or interface implementation. */
const MAX_CALL_HIERARCHY_ITEMS = 4;

export interface BuildToolOptions {
  signal?: AbortSignal;
  limits?: Partial<Limits>;
  /** Server binary override, used by tests to inject a stub. */
  serverCommand?: { server: string; args: string[] };
  /** Already resolved by the caller, to avoid a second detectProject. */
  project?: DetectedProject;
}

interface DefinitionsResult {
  files: Record<string, { status: IndexFileStatus; symbols: IndexSymbol[] }>;
  mtimes: Record<string, number>;
  /** Set when the server failed outright; the results are then partial. */
  lspFailure?: string;
  budgetExceeded: boolean;
  /** Per-file failures, first few only, for the tool result. */
  errors: string[];
}

/**
 * Config spellings that are an abbreviation of the LSP kind name rather than its lowercase form.
 * Go spells Variable as "var" and Constant as "const"; Rust spells EnumMember as "enum_variant".
 */
const KIND_ALIASES: Record<string, string> = {
  variable: "var",
  constant: "const",
  enummember: "enum_variant",
};

function normalizeKindKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function symbolKindName(kind: number, symbolKindMap: Record<string, string>): string {
  const name = Object.keys(SymbolKind).find((k) => (SymbolKind as unknown as Record<string, number>)[k] === kind);
  if (!name) return symbolKindMap[String(kind)] ?? "unknown";

  const direct = symbolKindMap[name] ?? symbolKindMap[name.toLowerCase()];
  if (direct) return direct;

  // snake_case kinds ("type_parameter" against TypeParameter) and the abbreviations above.
  const wanted = normalizeKindKey(name);
  for (const [key, value] of Object.entries(symbolKindMap)) {
    if (normalizeKindKey(key) === wanted) return value;
  }
  const alias = KIND_ALIASES[wanted];
  if (alias && symbolKindMap[alias]) return symbolKindMap[alias];

  return "unknown";
}

function toIndexSymbol(raw: any, file: string, symbolKindMap: Record<string, string>, container?: string): IndexSymbol | null {
  const location = raw?.location || raw;
  const range = location?.range || location;
  if (range?.start?.line == null) return null;
  const selectionStart = raw?.selectionRange?.start;
  return {
    name: raw.name,
    kind: symbolKindName(raw.kind, symbolKindMap),
    file,
    lineRange: [range.start.line + 1, range.end.line + 1],
    selection: selectionStart ? [selectionStart.line, selectionStart.character] : undefined,
    container: raw.containerName || container || undefined,
    usages: [],
    incomingCalls: [],
    outgoingCalls: [],
  };
}

/**
 * Flattens a documentSymbol reply, keeping nested members.
 *
 * With `hierarchicalDocumentSymbolSupport` a server nests members (struct fields, interface methods,
 * class members) under their parent. The index is a flat list per file, as it was when servers
 * answered with SymbolInformation, so children are collected with their parent as container.
 */
function collectIndexSymbols(
  items: any,
  file: string,
  symbolKindMap: Record<string, string>,
  container: string | undefined,
  out: IndexSymbol[],
): void {
  if (!Array.isArray(items)) return;
  for (const raw of items) {
    const symbol = toIndexSymbol(raw, file, symbolKindMap, container);
    if (symbol) out.push(symbol);
    if (Array.isArray(raw?.children)) collectIndexSymbols(raw.children, file, symbolKindMap, raw?.name ?? container, out);
  }
}

/**
 * Extracts definitions for `files`, one `documentSymbol` request each.
 *
 * A single slow file marks itself broken and the build continues; only the session deadline, an
 * abort, or a server that stopped answering ends the phase early.
 */
async function extractDefinitions(
  session: LspSession,
  projectRoot: string,
  files: string[],
  lang: LanguageConfig,
  options: BuildToolOptions,
  deadline: Deadline,
): Promise<DefinitionsResult> {
  const result: DefinitionsResult = { files: {}, mtimes: {}, budgetExceeded: false, errors: [] };

  try {
    for (const file of files) {
      throwIfAborted(options.signal, "Indexing");
      throwIfExpired(deadline, "Indexing");

      const fullPath = path.join(projectRoot, file);
      const uri = fileUri(fullPath);
      let text: string;
      let mtimeMs: number;
      try {
        // Stat before read, so a recorded mtime can never be newer than the hashed content.
        const stat = await fs.stat(fullPath);
        text = await fs.readFile(fullPath, "utf-8");
        mtimeMs = stat.mtimeMs;
      } catch {
        result.files[file] = { status: "broken", symbols: [] };
        continue;
      }
      result.mtimes[file] = mtimeMs;

      session.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: languageIdFor(file), version: 1, text },
      });
      try {
        const symbols = await session.request<any[]>("textDocument/documentSymbol", { textDocument: { uri } });
        const parsed: IndexSymbol[] = [];
        collectIndexSymbols(symbols, file, lang.symbolKindMap, undefined, parsed);
        result.files[file] = { status: "ok", symbols: parsed };
      } catch (error) {
        if (error instanceof AbortedError) throw error;
        if (error instanceof BudgetExceededError) throw error;
        result.files[file] = { status: "broken", symbols: [] };
        if (result.errors.length < 5) result.errors.push(`${file}: ${(error as Error).message}`);
        if (session.isClosed) {
          result.lspFailure = (error as Error).message;
          break;
        }
      } finally {
        session.notify("textDocument/didClose", { textDocument: { uri } });
      }
    }
  } catch (error) {
    if (error instanceof AbortedError) throw error;
    if (error instanceof BudgetExceededError) {
      result.budgetExceeded = true;
    } else {
      result.lspFailure = (error as Error).message;
    }
  }

  return result;
}

function languageIdFor(file: string): string {
  if (file.endsWith(".go")) return "go";
  if (file.endsWith(".rs")) return "rust";
  if (file.endsWith(".py") || file.endsWith(".pyi")) return "python";
  if (/\.(c|h)$/.test(file)) return "c";
  if (/\.(cpp|hpp|cc|cxx|hh|hxx)$/.test(file)) return "cpp";
  if (file.endsWith(".ts")) return "typescript";
  if (file.endsWith(".tsx")) return "typescriptreact";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "javascript";
  if (file.endsWith(".jsx")) return "javascriptreact";
  return "typescript";
}

/**
 * Block records for `files`, hashed from one read per file.
 *
 * A block is one symbol's line range, and a file with twenty symbols was read twenty times before.
 */
async function computeBlocks(
  projectRoot: string,
  files: Record<string, { symbols: IndexSymbol[] }>,
): Promise<BlockIndex[]> {
  const blocks: BlockIndex[] = [];
  for (const [file, entry] of Object.entries(files)) {
    let lines: string[] | undefined;
    try {
      lines = (await fs.readFile(path.join(projectRoot, file), "utf-8")).split("\n");
    } catch {
      lines = undefined;
    }
    for (const symbol of entry.symbols) {
      const block: BlockIndex = {
        file,
        startLine: symbol.lineRange[0],
        endLine: symbol.lineRange[1],
        hash: "",
        shortId: "",
      };
      if (lines) {
        const blockText = lines.slice(block.startLine - 1, block.endLine).join("\n") + "\n";
        block.hash = sha256(blockText);
        block.shortId = toBase36(crc32(blockText));
      }
      blocks.push(block);
    }
  }
  return blocks;
}

/** Reads the index for one root. Never resolves a root itself: the caller owns that decision. */
export async function readIndex(projectRoot: string): Promise<PiIndex | null> {
  try {
    const raw = await fs.readFile(indexPath(projectRoot), "utf-8");
    return JSON.parse(raw) as PiIndex;
  } catch {
    return null;
  }
}

/** Runs the TypeScript compiler path, only when there is budget left for it. */
async function tsDefinitions(
  projectRoot: string,
  files: string[],
  lang: LanguageConfig,
  limits: Limits,
  options: BuildToolOptions,
  deadline: Deadline,
): Promise<DefinitionsResult> {
  const result: DefinitionsResult = { files: {}, mtimes: {}, budgetExceeded: false, errors: [] };
  throwIfAborted(options.signal, "Indexing");
  if (deadline.expired) {
    result.budgetExceeded = true;
    return result;
  }
  const capped = files.slice(0, limits.maxFiles);
  const extracted = await extractSymbolsFromTsProgram(projectRoot, capped, lang.symbolKindMap);
  result.files = extracted.files;
  result.mtimes = extracted.mtimes;
  if (extracted.failure) result.lspFailure = extracted.failure;
  if (capped.length < files.length) result.errors.push(`${files.length - capped.length} files beyond the cap were not compiled`);
  return result;
}

/** Directory the extension's config is read from; tests override it. */
function extensionDir(extPath?: string): string {
  return extPath ?? EXTENSION_DIR;
}

/**
 * Builds a full index for one project.
 *
 * Returns a report instead of throwing on partial success: the caller shows the model what was
 * indexed, what was skipped and why. An abort, a missing project, or a build that produced no
 * symbols at all throws.
 */
export async function buildIndex(
  target?: string,
  extPath?: string,
  hooks?: RebuildHooks,
  options: BuildToolOptions = {},
): Promise<BuildReport> {
  const config = await loadConfig(extensionDir(extPath));
  const limits = resolveLimits(config, options.limits);

  const project = options.project ?? await detectProject(target ?? process.cwd(), config);
  if (!project) throw noLanguageError(target ? path.resolve(target) : process.cwd());

  hooks?.onStart?.();
  const deadline = new Deadline(limits.buildBudgetMs);
  const report: BuildReport = {
    requestedRoot: project.requestedRoot,
    projectRoot: project.projectRoot,
    narrowedFrom: project.narrowedFrom,
    language: project.langKey,
    files: 0,
    symbols: 0,
    skipped: [],
    truncated: false,
    budgetExceeded: false,
    notes: [],
  };

  const walk = await listProjectFiles(project.projectRoot, project.lang, limits, deadline, options.signal);
  report.skipped = walk.skipped;
  report.truncated = walk.truncated;
  if (walk.truncated) {
    report.notes.push(`Stopped at ${limits.maxFiles} files; the rest of the tree was not indexed. Raise limits.maxFiles to include it.`);
  }
  if (walk.files.length === 0) {
    throw new Error(
      `No ${project.lang.extensions.join(", ")} files under ${project.projectRoot}. ` +
      (walk.skipped.length > 0 ? `Skipped directories: ${walk.skipped.slice(0, 5).map((s) => s.dir).join(", ")}.` : ""),
    );
  }

  let definitions: DefinitionsResult;
  const serverCommand = options.serverCommand ?? { server: project.lang.server, args: project.lang.args };

  if (usesTypeScriptCompiler(project.lang)) {
    definitions = await tsDefinitions(project.projectRoot, walk.files, project.lang, limits, options, deadline);
  } else {
    const serverPath = await findServer(serverCommand.server, project.projectRoot);
    if (!serverPath) {
      throw new LspFailureError(
        `The ${serverCommand.server} language server is not on PATH and not in ${project.projectRoot}/node_modules/.bin, ` +
        "so the symbol index cannot be built for this project.",
      );
    }
    const session = await LspSession.open({
      serverPath,
      args: serverCommand.args,
      cwd: project.projectRoot,
      env: project.lang.env ?? {},
      limits,
      deadline,
      signal: options.signal,
    });
    try {
      definitions = await extractDefinitions(session, project.projectRoot, walk.files, project.lang, options, deadline);
    } finally {
      await session.close();
    }
  }

  if (definitions.lspFailure) report.lspFailure = definitions.lspFailure;
  if (definitions.budgetExceeded) {
    report.budgetExceeded = true;
    report.notes.push(`The ${limits.buildBudgetMs} ms build budget ran out before the whole file list was read.`);
  }
  for (const error of definitions.errors) report.notes.push(error);

  // An index with no symbols is not an index: report why instead of writing an empty file that
  // looks current and keeps every later tool call silently empty.
  const files = definitions.files;
  const symbolCount = countSymbols(files);
  if (symbolCount === 0) {
    throw new LspFailureError(
      `No symbols were extracted from ${walk.files.length} files under ${project.projectRoot}.` +
      (report.lspFailure ? ` ${report.lspFailure}` : " The language server returned no symbols."),
    );
  }

  const blocks = await computeBlocks(project.projectRoot, files);
  const index: PiIndex = {
    version: 1,
    projectRoot: project.projectRoot,
    language: project.langKey,
    languages: [project.lang.server],
    buildTs: new Date().toISOString(),
    buildMtimes: definitions.mtimes,
    truncated: walk.truncated,
    incomplete: definitions.budgetExceeded || Boolean(definitions.lspFailure),
    maxFiles: limits.maxFiles,
    files,
    blocks,
  };

  await withRootLock(project.projectRoot, () => {
    // Checked again inside the lock: waiting for another writer can outlast the caller's patience.
    throwIfAborted(options.signal, "Indexing");
    return writeIndexFile(project.projectRoot, index);
  });

  report.files = Object.keys(files).length;
  report.symbols = symbolCount;
  hooks?.onDone?.({ files: report.files, symbols: report.symbols });
  return report;
}

function countSymbols(files: Record<string, { symbols: IndexSymbol[] }>): number {
  let total = 0;
  for (const entry of Object.values(files)) total += entry.symbols.length;
  return total;
}

interface InFlightBuild {
  promise: Promise<BuildReport>;
  controller: AbortController;
  waiters: number;
}

/** Full builds in progress per root, so two tool calls do not index the same project twice. */
const inFlightBuilds = new Map<string, InFlightBuild>();

/** Rejects with AbortedError when this caller's signal fires, without cancelling the work itself. */
function raceSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new AbortedError("Indexing"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AbortedError("Indexing"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Builds `project`, joining a build of the same root that is already running.
 *
 * Each caller races its own signal, so a cancelled caller stops waiting without cancelling a build
 * another caller is still waiting for.
 */
export async function buildProject(project: DetectedProject, hooks?: RebuildHooks, options: BuildToolOptions = {}): Promise<BuildReport> {
  const key = await fs.realpath(project.projectRoot).catch(() => path.resolve(project.projectRoot));
  let entry = inFlightBuilds.get(key);
  if (!entry) {
    const created: InFlightBuild = { controller: new AbortController(), waiters: 0, promise: Promise.resolve(undefined as any) };
    created.promise = buildIndex(project.projectRoot, undefined, hooks, {
      ...options,
      project,
      signal: created.controller.signal,
    }).finally(() => {
      if (inFlightBuilds.get(key) === created) inFlightBuilds.delete(key);
    });
    inFlightBuilds.set(key, created);
    entry = created;
  }

  // A waiter that gives up leaves the build running for the others; the build is only cancelled
  // when nobody is waiting for it any more.
  entry.waiters++;
  try {
    return await raceSignal(entry.promise, options.signal);
  } finally {
    entry.waiters--;
    if (entry.waiters === 0) entry.controller.abort();
  }
}

export interface EnsureOptions extends BuildToolOptions {
  config?: Config;
}

/**
 * Makes the index for `project` current, doing as little work as possible.
 *
 * Returns null when nothing had to change. Throws when the project markers are gone and the index
 * can no longer be refreshed.
 */
export async function ensureIndex(
  project: DetectedProject,
  hooks?: RebuildHooks,
  options: EnsureOptions = {},
  targetFile?: string,
): Promise<BuildReport | null> {
  const config = options.config ?? await loadConfig();
  const limits = resolveLimits(config, options.limits);
  const projectRoot = project.projectRoot;
  const index = await readIndex(projectRoot);

  // Once a project's markers are gone the index is the only record of which language it holds.
  const langKey = index?.language ?? project.langKey;
  const lang = config.languages[langKey] ?? project.lang;

  if (!index) return buildProject(project, hooks, { ...options, limits });
  if (project.found !== "index" && index.language && index.language !== project.langKey) {
    return buildProject(project, hooks, { ...options, limits });
  }

  // A single-file refresh checks one mtime instead of walking the tree.
  if (targetFile) {
    const storedMtime = index.buildMtimes?.[targetFile];
    if (storedMtime !== undefined && index.files[targetFile]) {
      try {
        const stat = await fs.stat(path.join(projectRoot, targetFile));
        if (stat.mtimeMs <= storedMtime) return null;
      } catch {}
    }
    hooks?.onPartialStart?.();
    try {
      const report = await partialRebuild(project, lang, langKey, [targetFile], limits, options, index);
      hooks?.onPartialDone?.({ files: report?.files ?? 0, symbols: report?.symbols ?? 0 });
      return report;
    } catch (error) {
      if (error instanceof AbortedError) throw error;
      console.warn(`[pi-symbol-index] refresh of ${targetFile} failed, serving the existing index: ${(error as Error).message}`);
      return null;
    }
  }

  const changed = await changedFiles(projectRoot, index, lang, limits, options.signal);
  if (project.found === "index" && changed.files.length > 0) throw noLanguageError(project.requestedRoot);

  if (changed.files.length === 0) return null;

  // Restarting is only cheaper when the index is otherwise complete. After an interrupted build it
  // would index the same first files again on every call and never reach the rest.
  if (!index.incomplete && changed.files.length > 5 && changed.files.length > Object.keys(index.buildMtimes ?? {}).length / 2) {
    return buildProject(project, hooks, { ...options, limits });
  }

  hooks?.onPartialStart?.();
  try {
    const report = await partialRebuild(project, lang, langKey, changed.files, limits, options, index);
    hooks?.onPartialDone?.({ files: report?.files ?? 0, symbols: report?.symbols ?? 0 });
    return report;
  } catch (error) {
    if (error instanceof AbortedError) throw error;
    // A refresh needs a language server; serving a stale index beats failing a read tool outright.
    console.warn(`[pi-symbol-index] refresh of ${projectRoot} failed, serving the existing index: ${(error as Error).message}`);
    return null;
  }
}

/** Files whose mtime moved, plus new files, computed with the same bounded walk as a build. */
async function changedFiles(
  projectRoot: string,
  index: PiIndex,
  lang: LanguageConfig,
  limits: Limits,
  signal?: AbortSignal,
): Promise<{ files: string[] }> {
  const changed: string[] = [];
  const buildMtimes = index.buildMtimes ?? {};
  for (const [file, storedMtime] of Object.entries(buildMtimes)) {
    try {
      const stat = await fs.stat(path.join(projectRoot, file));
      if (stat.mtimeMs > storedMtime) changed.push(file);
    } catch {
      changed.push(file);
    }
  }

  // A truncated index deliberately has files missing from buildMtimes; treating them as new would
  // rebuild on every call.
  if (index.truncated) return { files: changed };

  const deadline = new Deadline(limits.buildBudgetMs);
  const walk = await listProjectFiles(projectRoot, lang, limits, deadline, signal);
  for (const file of walk.files) {
    if (!(file in buildMtimes) && !changed.includes(file)) changed.push(file);
  }
  return { files: changed };
}

/** Re-extracts the given files and merges them into the index. */
async function partialRebuild(
  project: DetectedProject,
  lang: LanguageConfig,
  langKey: string,
  files: string[],
  limits: Limits,
  options: EnsureOptions,
  currentIndex: PiIndex,
): Promise<BuildReport | null> {
  const projectRoot = project.projectRoot;
  const deadline = new Deadline(limits.buildBudgetMs);
  let definitions: DefinitionsResult;

  if (usesTypeScriptCompiler(lang)) {
    definitions = await tsDefinitions(projectRoot, files, lang, limits, options, deadline);
  } else {
    const serverCommand = options.serverCommand ?? { server: lang.server, args: lang.args };
    const serverPath = await findServer(serverCommand.server, projectRoot);
    if (!serverPath) {
      throw new LspFailureError(`The ${serverCommand.server} language server is not on PATH, so the index cannot be refreshed.`);
    }
    const session = await LspSession.open({
      serverPath,
      args: serverCommand.args,
      cwd: projectRoot,
      env: lang.env ?? {},
      limits,
      deadline,
      signal: options.signal,
    });
    try {
      definitions = await extractDefinitions(session, projectRoot, files, lang, options, deadline);
    } finally {
      await session.close();
    }
  }
  if (definitions.lspFailure) throw new LspFailureError(definitions.lspFailure);

  const written = await withRootLock(projectRoot, async () => {
    const index = await readIndex(projectRoot) ?? currentIndex;
    for (const [file, entry] of Object.entries(definitions.files)) {
      // A file whose extraction failed keeps no symbols: pairing the old ones with the new mtime
      // would make them look fresh, and the recorded ranges would no longer match the file.
      index.files[file] = entry.status === "ok" ? entry : { status: "broken", symbols: [] };
    }
    for (const [file, mtime] of Object.entries(definitions.mtimes)) index.buildMtimes[file] = mtime;

    for (const file of files) {
      try {
        await fs.stat(path.join(projectRoot, file));
      } catch {
        delete index.files[file];
        delete index.buildMtimes[file];
      }
    }

    const untouched = index.blocks.filter((block) => !files.includes(block.file));
    const rebuilt = await computeBlocks(projectRoot, Object.fromEntries(
      Object.entries(index.files).filter(([file]) => files.includes(file)),
    ));
    index.blocks = [...untouched, ...rebuilt];
    index.language = langKey;
    index.languages = [lang.server];
    index.buildTs = new Date().toISOString();
    index.truncated = currentIndex.truncated;
    index.maxFiles = currentIndex.maxFiles;
    index.incomplete = definitions.budgetExceeded || Boolean(definitions.lspFailure);
    await writeIndexFile(projectRoot, index);
    return index;
  });

  return {
    requestedRoot: project.requestedRoot,
    projectRoot,
    narrowedFrom: project.narrowedFrom,
    language: langKey,
    files: Object.keys(written.files).length,
    symbols: countSymbols(written.files),
    skipped: [],
    truncated: Boolean(written.truncated),
    budgetExceeded: definitions.budgetExceeded,
    lspFailure: definitions.lspFailure,
    notes: definitions.errors,
  };
}

export interface EnrichResult {
  /** Symbols whose usages and calls were refreshed. */
  resolved: number;
  /** Matches left without usages because of the per-call cap. */
  skippedByCap: number;
  notes: string[];
}

/** True when a symbol's usages were resolved after the newest recorded file change. */
function enrichmentFresh(symbol: IndexSymbol, index: PiIndex): boolean {
  if (!symbol.enrichedAt) return false;
  const at = Date.parse(symbol.enrichedAt);
  if (!Number.isFinite(at)) return false;
  for (const mtime of Object.values(index.buildMtimes ?? {})) {
    if (mtime > at) return false;
  }
  return true;
}

/**
 * Resolves usages and call hierarchy for the given matches.
 *
 * The results are merged back into the index under the root lock, and dropped when the file changed
 * since the server read it, so a concurrent edit cannot install stale ranges.
 */
export async function enrichSymbols(
  project: DetectedProject,
  index: PiIndex,
  matches: IndexSymbol[],
  options: BuildToolOptions = {},
): Promise<EnrichResult> {
  const config = await loadConfig();
  const limits = resolveLimits(config, options.limits);
  const langKey = index.language ?? project.langKey;
  const lang = config.languages[langKey] ?? project.lang;
  const result: EnrichResult = { resolved: 0, skippedByCap: 0, notes: [] };

  const candidates = matches.filter((symbol) => ENRICHABLE_KINDS.includes(symbol.kind));
  if (candidates.length === 0) return result;

  const stale = candidates.filter((symbol) => !enrichmentFresh(symbol, index));
  const selected = stale.slice(0, limits.maxEnrichSymbols);
  result.skippedByCap = stale.length - selected.length;
  if (result.skippedByCap > 0) {
    result.notes.push(`${result.skippedByCap} further matches were not resolved for usages (cap ${limits.maxEnrichSymbols}); look them up separately.`);
  }
  if (selected.length === 0) return result;

  const serverCommand = options.serverCommand ?? { server: lang.server, args: lang.args };
  let session: LspSession | undefined;
  if (usesTypeScriptCompiler(lang)) {
    result.notes.push("TypeScript indexing has no language server to resolve usages; only definitions are available.");
    return result;
  }
  const serverPath = await findServer(serverCommand.server, project.projectRoot);
  if (!serverPath) {
    result.notes.push(`${serverCommand.server} is not available, so usages and calls are unknown rather than empty.`);
    return result;
  }

  const deadline = new Deadline(limits.enrichBudgetMs);
  const resolvedAt = new Date().toISOString();
  const updated: Array<{ file: string; name: string; lineRange: [number, number]; mtimeMs: number; symbol: IndexSymbol }> = [];
  const fileTexts = new Map<string, string[]>();

  try {
    session = await LspSession.open({
      serverPath,
      args: serverCommand.args,
      cwd: project.projectRoot,
      env: lang.env ?? {},
      limits,
      deadline,
      signal: options.signal,
    });

    for (const symbol of selected) {
      throwIfAborted(options.signal, "Resolving usages");
      if (deadline.expired) {
        result.notes.push(`The ${limits.enrichBudgetMs} ms enrichment budget ran out.`);
        break;
      }

      const fullPath = path.join(project.projectRoot, symbol.file);
      const uri = fileUri(fullPath);
      let mtimeMs: number;
      try {
        const stat = await fs.stat(fullPath);
        mtimeMs = stat.mtimeMs;
        if (!fileTexts.has(symbol.file)) {
          fileTexts.set(symbol.file, (await fs.readFile(fullPath, "utf-8")).split("\n"));
          session.notify("textDocument/didOpen", {
            textDocument: { uri, languageId: languageIdFor(symbol.file), version: 1, text: fileTexts.get(symbol.file)!.join("\n") },
          });
        }
      } catch {
        continue;
      }

      const position = identifierPosition(symbol, fileTexts.get(symbol.file) ?? []);
      try {
        const references = await session.request<any[]>("textDocument/references", {
          textDocument: { uri },
          position,
          context: { includeDeclaration: false },
        });
        symbol.usages = Array.isArray(references)
          ? references.filter((r) => r?.uri).map((r) => ({
            file: uriToPath(r.uri),
            range: [r.range.start.line + 1, r.range.end.line + 1] as [number, number],
          }))
          : [];

        const items = await session.request<any[]>("textDocument/prepareCallHierarchy", { textDocument: { uri }, position });
        symbol.incomingCalls = [];
        symbol.outgoingCalls = [];
        for (const item of (Array.isArray(items) ? items : []).slice(0, MAX_CALL_HIERARCHY_ITEMS)) {
          const incoming = await session.request<any[]>("callHierarchy/incomingCalls", { item });
          if (Array.isArray(incoming)) {
            symbol.incomingCalls.push(...incoming.filter((c) => c?.from?.uri).map((c) => ({
              name: c.from.name,
              kind: symbolKindName(c.from.kind, lang.symbolKindMap),
              file: uriToPath(c.from.uri),
              lineRange: [c.from.range.start.line + 1, c.from.range.end.line + 1] as [number, number],
            })));
          }
          const outgoing = await session.request<any[]>("callHierarchy/outgoingCalls", { item });
          if (Array.isArray(outgoing)) {
            symbol.outgoingCalls.push(...outgoing.filter((c) => c?.to?.uri).map((c) => ({
              name: c.to.name,
              kind: symbolKindName(c.to.kind, lang.symbolKindMap),
              file: uriToPath(c.to.uri),
              lineRange: [c.to.range.start.line + 1, c.to.range.end.line + 1] as [number, number],
            })));
          }
        }

        updated.push({ file: symbol.file, name: symbol.name, lineRange: symbol.lineRange, mtimeMs, symbol });
      } catch (error) {
        if (error instanceof AbortedError) throw error;
        if (result.notes.length < 4) result.notes.push(`${symbol.name}: ${(error as Error).message}`);
        if (error instanceof BudgetExceededError || (error instanceof LspFailureError && session.isClosed)) break;
      }
    }
  } catch (error) {
    if (error instanceof AbortedError) throw error;
    result.notes.push(`${serverCommand.server}: ${(error as Error).message}`);
  } finally {
    await session?.close();
  }

  if (updated.length === 0) return result;

  await withRootLock(project.projectRoot, async () => {
    const current = await readIndex(project.projectRoot);
    if (!current) return;
    for (const entry of updated) {
      try {
        const stat = await fs.stat(path.join(project.projectRoot, entry.file));
        if (stat.mtimeMs !== entry.mtimeMs) continue;
      } catch {
        continue;
      }
      const target = current.files[entry.file]?.symbols.find(
        (symbol) => symbol.name === entry.name && symbol.lineRange[0] === entry.lineRange[0] && symbol.lineRange[1] === entry.lineRange[1],
      );
      if (!target) continue;
      target.usages = entry.symbol.usages;
      target.incomingCalls = entry.symbol.incomingCalls;
      target.outgoingCalls = entry.symbol.outgoingCalls;
      target.enrichedAt = resolvedAt;
      result.resolved++;
    }
    await writeIndexFile(project.projectRoot, current);
  });

  return result;
}

/** Position of the symbol's identifier: the server's selectionRange when the index has one. */
function identifierPosition(symbol: IndexSymbol, lines: string[]): { line: number; character: number } {
  if (symbol.selection) return { line: symbol.selection[0], character: symbol.selection[1] };
  const lineText = lines[symbol.lineRange[0] - 1] ?? "";
  const column = findIdentifierColumn(lineText, receiverFreeName(symbol.name));
  return { line: symbol.lineRange[0] - 1, character: column >= 0 ? column : 0 };
}