// Pi Symbol Index extension.
//
// Tools that read and write a project symbol index through its language server. Config lives in
// pi-symbol-index.json next to this file; the transport, walk, root resolution and build live in the
// sibling modules.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs/promises";
import path from "node:path";
import { EXTENSION_DIR, loadConfig } from "./config.ts";
import { buildProject, enrichSymbols, ensureIndex, readIndex } from "./build.ts";
import { resolveToolRoot, withRootLock, writeIndexFile, type DetectedProject } from "./project.ts";
import { crc32, sha256, symbolNameMatches, toBase36 } from "./symbols.ts";
import type { BuildReport, IndexSymbol, RebuildHooks } from "./types.ts";

export { buildIndex, readIndex } from "./build.ts";
export { INDEX_DIR, INDEX_FILE } from "./project.ts";
export { crc32, toBase36, receiverFreeName, symbolNameMatches, findIdentifierColumn } from "./symbols.ts";
export { loadTypeScriptModule } from "./typescript.ts";

/** Lines of a symbol body returned by symbol_index_info before it truncates. */
const MAX_BODY_LINES = 400;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;

interface PageParams {
  limit?: number;
  offset?: number;
}

interface Page<T> {
  items: T[];
  total: number;
  nextOffset?: number;
}

function paginate<T>(items: T[], params: PageParams): Page<T> {
  const limit = params.limit ?? DEFAULT_PAGE_SIZE;
  const offset = params.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new Error(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("offset must be a non-negative integer.");
  }
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}),
  };
}

function pagePayload<T>(key: string, page: Page<T>): Record<string, unknown> {
  return {
    [key]: page.items,
    total: page.total,
    ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
  };
}

interface InfoOptions {
  body: boolean;
  references: boolean;
  calls: boolean;
}

function infoSymbol(symbol: IndexSymbol, options: InfoOptions): Record<string, unknown> {
  const result: Record<string, unknown> = {
    name: symbol.name,
    kind: symbol.kind,
    file: symbol.file,
    lineRange: symbol.lineRange,
  };
  if (symbol.container !== undefined) result.container = symbol.container;
  if (options.body && symbol.functionBody !== undefined) result.functionBody = symbol.functionBody;
  if (options.references) result.usages = symbol.usages;
  if (options.calls) {
    result.incomingCalls = symbol.incomingCalls;
    result.outgoingCalls = symbol.outgoingCalls;
  }
  return result;
}

/** The parts of a Pi context these tools use, so one helper serves both tool and command calls. */
interface ToolCtx {
  cwd: string;
  hasUI?: boolean;
  ui: {
    setStatus(key: string, text: string | undefined): void;
    notify(message: string, type?: "info" | "warning" | "error"): void;
    select(title: string, options: string[]): Promise<string | undefined>;
  };
}

// =========================================
// Pi utilities, loaded lazily (absent in local tests)
// =========================================

let _withFileMutationQueue: typeof import("@earendil-works/pi-coding-agent")["withFileMutationQueue"] | null = null;
let _generateDiffString: typeof import("@earendil-works/pi-coding-agent")["generateDiffString"] | null = null;
let _generateUnifiedPatch: typeof import("@earendil-works/pi-coding-agent")["generateUnifiedPatch"] | null = null;
let _piUtilsLoaded = false;

async function getPiUtils() {
  if (!_piUtilsLoaded) {
    _piUtilsLoaded = true;
    try {
      const pi = await import("@earendil-works/pi-coding-agent");
      _withFileMutationQueue = pi.withFileMutationQueue;
      _generateDiffString = pi.generateDiffString;
      _generateUnifiedPatch = pi.generateUnifiedPatch;
    } catch {
      // Not running inside Pi; the local diff helpers below are used instead.
    }
  }
  return { withFileMutationQueue: _withFileMutationQueue, generateDiffString: _generateDiffString, generateUnifiedPatch: _generateUnifiedPatch };
}

/** Line diff used when the Pi helpers are not importable. */
function simpleGenerateDiffString(oldStr: string, newStr: string): { diff: string; firstChangedLine: number } {
  const oldLines = oldStr.split("\n");
  const newLines = newStr.split("\n");
  const diff: string[] = [];
  let firstChangedLine = 1;
  let foundChange = false;
  let i = 0, j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      diff.push(" " + oldLines[i]);
      i++;
      j++;
    } else {
      if (!foundChange) { firstChangedLine = i + 1; foundChange = true; }
      if (i < oldLines.length) {
        diff.push("-" + oldLines[i]);
        i++;
      }
      if (j < newLines.length) {
        diff.push("+" + newLines[j]);
        j++;
      }
    }
  }
  return { diff: diff.join("\n"), firstChangedLine };
}

function simpleGenerateUnifiedPatch(fileName: string, oldStr: string, newStr: string): string {
  const diff = simpleGenerateDiffString(oldStr, newStr);
  return `--- a/${fileName}\n+++ b/${fileName}\n${diff.diff}`;
}

// =========================================
// Tool helpers
// =========================================

function hooksFor(ctx: ToolCtx): RebuildHooks {
  return {
    onStart: () => ctx.ui.setStatus("symbol-index", "Rebuilding symbol index..."),
    onDone: (stats) => ctx.ui.notify(`Symbol index rebuilt: ${stats.symbols} symbols in ${stats.files} files`, "info"),
  };
}

/** Clears the status line whether the tool succeeded, threw, or was cancelled. */
async function withStatus<T>(ctx: ToolCtx, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    ctx.ui.setStatus("symbol-index", undefined);
  }
}

/** Resolves the project for this call: session cwd first, then the model's target. */
async function prepare(ctx: ToolCtx, target?: string): Promise<{ project: DetectedProject }> {
  const config = await loadConfig(EXTENSION_DIR);
  const project = await resolveToolRoot(ctx.cwd, config, target);
  return { project };
}

function formatReport(report: BuildReport, cwd: string): string {
  const relative = path.relative(cwd, report.projectRoot);
  const shown = relative && !relative.startsWith("..") ? `${relative} (${report.projectRoot})` : report.projectRoot;
  const narrowed = report.narrowedFrom ? `, resolved from ${report.narrowedFrom}` : "";

  const lines = [
    `Symbol index built for ${shown}${narrowed}`,
    `${report.symbols} symbols in ${report.files} files, language ${report.language}.`,
  ];
  if (report.skipped.length > 0) {
    const byReason = new Map<string, string[]>();
    for (const entry of report.skipped) {
      const dirs = byReason.get(entry.reason) ?? [];
      dirs.push(entry.dir);
      byReason.set(entry.reason, dirs);
    }
    for (const [reason, dirs] of byReason) {
      const listed = dirs.slice(0, 8).join(", ");
      const more = dirs.length > 8 ? `, and ${dirs.length - 8} more` : "";
      lines.push(`Skipped (${reason}): ${listed}${more}`);
    }
  }
  if (report.truncated) lines.push("Truncated: the file cap stopped the walk, so the rest of the tree is not indexed.");
  if (report.budgetExceeded) lines.push("The build budget ran out before every file was read.");
  if (report.lspFailure) lines.push(`Language server: ${report.lspFailure}`);
  for (const note of report.notes) lines.push(note);
  return lines.join("\n");
}

/**
 * Resolves a `file` argument against the project root, which is what the index, the block hashes and
 * the body reader all treat it as. Absolute paths pass through unchanged.
 *
 * Paths outside the root are refused rather than indexed under a key that points outside the project.
 */
function normalizeFileParam(file: string, projectRoot: string): string {
  const absolute = path.resolve(projectRoot, file);
  const relative = path.relative(projectRoot, absolute);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`${file} is outside the project root ${projectRoot}. Pass a path inside the project.`);
  }
  return relative;
}

/** Reads the body of each matched symbol, capped so one large type cannot flood the result. */
async function attachBodies(projectRoot: string, symbols: IndexSymbol[]): Promise<void> {
  const cache = new Map<string, string[]>();
  for (const symbol of symbols) {
    let lines = cache.get(symbol.file);
    if (!lines) {
      try {
        lines = (await fs.readFile(path.join(projectRoot, symbol.file), "utf-8")).split("\n");
      } catch {
        continue;
      }
      cache.set(symbol.file, lines);
    }
    const body = lines.slice(symbol.lineRange[0] - 1, symbol.lineRange[1]);
    if (body.length > MAX_BODY_LINES) {
      body.length = MAX_BODY_LINES;
      body.push(`… (${symbol.name} continues past line ${symbol.lineRange[0] + MAX_BODY_LINES})`);
    }
    symbol.functionBody = body.join("\n");
  }
}

// =========================================
// Pi tool registration
// =========================================

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "symbol_index_build",
    label: "Build Symbol Index",
    promptSnippet: "Force a symbol index rebuild",
    promptGuidelines: [
      "Use symbol_index_build only to force a rebuild; other symbol_index tools refresh stale files automatically.",
      "Pass target to symbol_index_build when the project is outside the session directory.",
    ],
    description: "Rebuild the project symbol index and report coverage or failures.",
    parameters: Type.Object({
      target: Type.Optional(Type.String({ description: "Project directory to index. Defaults to the session directory, resolved to a marked project inside it." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => withStatus(ctx, async () => {
      const target = params?.target?.trim() || undefined;
      const { project } = await prepare(ctx, target);
      const report = await buildProject(project, hooksFor(ctx), { signal });
      return { content: [{ type: "text" as const, text: formatReport(report, ctx.cwd) }], details: undefined };
    }),
  });

  pi.registerTool({
    name: "symbol_index_info",
    label: "Symbol Info",
    promptSnippet: "Find symbol definitions by exact name; request bodies, references, or calls only when needed",
    description: "Look up symbol definitions. Results are compact and paginated. Set body, references, or calls to include those payloads.",
    promptGuidelines: [
      "Use symbol_index_info for symbol definitions. Use symbol_index_symbols to find names and locations first.",
      "Set body, references, or calls on symbol_index_info only when those payloads are needed.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "Exact symbol name to look up." }),
      file: Type.Optional(Type.String({ description: "Optional file path to index on demand before the lookup." })),
      target: Type.Optional(Type.String({ description: "Project directory. Defaults to the session directory, resolved to a marked project inside it." })),
      body: Type.Optional(Type.Boolean({ description: "Include functionBody." })),
      references: Type.Optional(Type.Boolean({ description: "Resolve and include usages." })),
      calls: Type.Optional(Type.Boolean({ description: "Resolve and include incoming and outgoing calls." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PAGE_SIZE, description: "Maximum matches to return." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Matches to skip." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => withStatus(ctx, async () => {
      if (!params?.name) throw new Error("Missing name parameter.");
      const { project } = await prepare(ctx, params.target);
      const targetFile = params.file ? normalizeFileParam(params.file, project.projectRoot) : undefined;
      await ensureIndex(project, hooksFor(ctx), { signal }, targetFile);

      const index = await readIndex(project.projectRoot);
      if (!index) throw new Error(`No symbol index found for ${project.projectRoot}. Run symbol_index_build first.`);

      const found: IndexSymbol[] = [];
      for (const file of Object.keys(index.files)) {
        for (const symbol of index.files[file].symbols) {
          if (symbolNameMatches(symbol.name, params.name)) found.push({ ...symbol });
        }
      }
      if (found.length === 0) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              projectRoot: project.projectRoot,
              symbols: [],
              total: 0,
              notes: [`No symbol named ${params.name} in ${Object.keys(index.files).length} indexed files. Check the stored name with symbol_index_symbols.`],
            }),
          }],
          details: undefined,
        };
      }

      const page = paginate(found, params ?? {});
      const options: InfoOptions = {
        body: params?.body === true,
        references: params?.references === true,
        calls: params?.calls === true,
      };
      let notes: string[] = [];
      if (options.references || options.calls) {
        const enrichment = await enrichSymbols(project, index, page.items, { signal });
        notes = [...enrichment.notes];
        if (enrichment.resolved > 0) notes.unshift(`Resolved usages and calls for ${enrichment.resolved} symbol(s) through the language server.`);
      }
      if (options.body) await attachBodies(project.projectRoot, page.items);
      const visiblePage: Page<Record<string, unknown>> = {
        ...page,
        items: page.items.map((symbol) => infoSymbol(symbol, options)),
      };

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            projectRoot: project.projectRoot,
            ...pagePayload("symbols", visiblePage),
            ...(notes.length > 0 ? { notes } : {}),
          }),
        }],
        details: undefined,
      };
    }),
  });

  pi.registerTool({
    name: "symbol_index_symbols",
    label: "Project Symbols",
    promptSnippet: "List indexed symbols with locations, filters, and pagination",
    promptGuidelines: [
      "Use symbol_index_symbols to find symbol names and locations before reading source files.",
    ],
    description: "List indexed symbols. Filter by file, kind, or name substring and paginate large results.",
    parameters: Type.Object({
      target: Type.Optional(Type.String({ description: "Project directory. Defaults to the session directory, resolved to a marked project inside it." })),
      file: Type.Optional(Type.String({ description: "Optional exact project-relative file path." })),
      kind: Type.Optional(Type.String({ description: "Optional symbol kind, such as function or struct." })),
      query: Type.Optional(Type.String({ description: "Optional case-insensitive symbol name substring." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PAGE_SIZE, description: "Maximum symbols to return." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Symbols to skip." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => withStatus(ctx, async () => {
      const { project } = await prepare(ctx, params?.target);
      await ensureIndex(project, hooksFor(ctx), { signal });
      const index = await readIndex(project.projectRoot);
      if (!index) throw new Error(`No symbol index found for ${project.projectRoot}. Run symbol_index_build first.`);

      const fileParam = params?.file ? normalizeFileParam(params.file, project.projectRoot) : undefined;
      const kind = params?.kind?.trim().toLowerCase();
      const query = params?.query?.trim().toLowerCase();
      const symbols = Object.entries(index.files).flatMap(([file, entry]) =>
        entry.symbols
          .filter((symbol) =>
            (!fileParam || file === fileParam) &&
            (!kind || symbol.kind.toLowerCase() === kind) &&
            (!query || symbol.name.toLowerCase().includes(query)),
          )
          .map((symbol) => ({
            file,
            name: symbol.name,
            kind: symbol.kind,
            lineRange: symbol.lineRange,
          })),
      );
      const page = paginate(symbols, params ?? {});
      return { content: [{ type: "text" as const, text: JSON.stringify(pagePayload("symbols", page)) }], details: undefined };
    }),
  });

  pi.registerTool({
    name: "symbol_index_replace_block",
    label: "Replace Code Block",
    promptSnippet: "Replace a whole symbol block by its shortId",
    description: "Replace a block by shortId after a hash check. The index refreshes automatically.",
    promptGuidelines: [
      "Use symbol_index_list_blocks to get shortIds and symbol_index_replace_block for whole-block replacements.",
      "Use edit for small changes; symbol_index_replace_block requires the complete replacement block.",
    ],
    parameters: Type.Object({
      file: Type.String({ description: "Filename of the file to replace." }),
      shortId: Type.String({ description: "Short block ID (6 chars, base36 of CRC32) to locate the block. Use symbol_index_list_blocks to get block IDs." }),
      newText: Type.String({ description: "The replacement text to insert." }),
      target: Type.Optional(Type.String({ description: "Project directory. Defaults to the session directory, resolved to a marked project inside it." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => withStatus(ctx, async () => {
      if (!params?.file || !params.shortId || typeof params.newText !== "string") throw new Error("Invalid parameters. Provide file, shortId, and newText as string fields.");
      const { project } = await prepare(ctx, params?.target);
      const projectRoot = project.projectRoot;
      const file = normalizeFileParam(params.file, projectRoot);
      await ensureIndex(project, hooksFor(ctx), { signal });

      const resolvedPath = path.resolve(path.join(projectRoot, file));
      if (resolvedPath !== projectRoot && !resolvedPath.startsWith(projectRoot + path.sep)) {
        throw new Error(`File path escapes the project root ${projectRoot}.`);
      }

      const utils = await getPiUtils();
      const diffFn = utils.generateDiffString || simpleGenerateDiffString;
      const patchFn = utils.generateUnifiedPatch || simpleGenerateUnifiedPatch;

      return withRootLock(projectRoot, async () => {
        const index = await readIndex(projectRoot);
        if (!index) throw new Error(`No symbol index found for ${projectRoot}. Run symbol_index_build first.`);
        const block = index.blocks.find((b) => b.file === file && b.shortId === params.shortId);
        if (!block) throw new Error(`Block shortId ${params.shortId} not found in ${file}.`);

        let liveText: string;
        try {
          liveText = await fs.readFile(resolvedPath, "utf-8");
        } catch (error) {
          throw new Error(`Failed to read ${file}: ${(error as Error).message}`);
        }
        const liveLines = liveText.split("\n");
        const currentHash = sha256(liveLines.slice(block.startLine - 1, block.endLine).join("\n") + "\n");
        if (currentHash !== block.hash) {
          throw new Error(`Block hash mismatch (file changed externally). Expected ${block.hash.slice(0, 8)}, got ${currentHash.slice(0, 8)}.`);
        }

        const newFileContent = [...liveLines.slice(0, block.startLine - 1), ...params.newText.split("\n"), ...liveLines.slice(block.endLine)].join("\n");
        const diffResult = diffFn(liveText, newFileContent);
        const patch = patchFn(file, liveText, newFileContent);
        const newShortId = toBase36(crc32(params.newText + "\n"));

        const write = async () => {
          await fs.writeFile(resolvedPath, newFileContent);
          const newIndex = await readIndex(projectRoot);
          if (newIndex) {
            const newLines = newFileContent.split("\n");
            for (const fileBlock of newIndex.blocks.filter((b) => b.file === file)) {
              const blockText = newLines.slice(fileBlock.startLine - 1, fileBlock.endLine).join("\n") + "\n";
              fileBlock.hash = sha256(blockText);
              fileBlock.shortId = toBase36(crc32(blockText));
            }
            await writeIndexFile(projectRoot, newIndex);
          }
        };
        if (utils.withFileMutationQueue) {
          await utils.withFileMutationQueue(resolvedPath, write);
        } else {
          await write();
        }

        return {
          content: [{ type: "text" as const, text: `Block replaced at ${file}:${block.startLine}-${block.endLine}. New shortId: ${newShortId}` }],
          details: { diff: diffResult.diff, patch, firstChangedLine: diffResult.firstChangedLine },
        };
      });
    }),
  });

  pi.registerTool({
    name: "symbol_index_list_blocks",
    label: "List Blocks",
    promptSnippet: "List editable blocks with shortIds, file filtering, and pagination",
    promptGuidelines: [
      "Use symbol_index_list_blocks with file to find block shortIds for symbol_index_replace_block.",
    ],
    description: "List editable code blocks with line ranges and shortIds. Results are paginated.",
    parameters: Type.Object({
      file: Type.Optional(Type.String({ description: "Optional file path to filter blocks." })),
      target: Type.Optional(Type.String({ description: "Project directory. Defaults to the session directory, resolved to a marked project inside it." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PAGE_SIZE, description: "Maximum blocks to return." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Blocks to skip." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => withStatus(ctx, async () => {
      const { project } = await prepare(ctx, params?.target);
      await ensureIndex(project, hooksFor(ctx), { signal });
      const index = await readIndex(project.projectRoot);
      if (!index) throw new Error(`No symbol index found for ${project.projectRoot}. Run symbol_index_build first.`);
      const file = params?.file ? normalizeFileParam(params.file, project.projectRoot) : undefined;
      const blocks = file ? index.blocks.filter((b) => b.file === file) : index.blocks;
      const visible = blocks.map((b) => ({ file: b.file, lineRange: `${b.startLine}-${b.endLine}`, shortId: b.shortId }));
      const page = paginate(visible, params ?? {});
      return { content: [{ type: "text" as const, text: JSON.stringify(pagePayload("blocks", page)) }], details: undefined };
    }),
  });

  pi.registerTool({
    name: "symbol_index_detect_duplicates",
    label: "Detect Duplicate Code Blocks",
    promptSnippet: "Find duplicate code blocks and their locations",
    description: "Find blocks with identical content hashes. Returns locations only, with pagination.",
    parameters: Type.Object({
      file: Type.Optional(Type.String({ description: "Optional file path to limit search." })),
      target: Type.Optional(Type.String({ description: "Project directory. Defaults to the session directory, resolved to a marked project inside it." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PAGE_SIZE, description: "Maximum duplicate groups to return." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Duplicate groups to skip." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => withStatus(ctx, async () => {
      const { project } = await prepare(ctx, params?.target);
      await ensureIndex(project, hooksFor(ctx), { signal });
      const index = await readIndex(project.projectRoot);
      if (!index) throw new Error(`No symbol index found for ${project.projectRoot}. Run symbol_index_build first.`);
      const file = params?.file ? normalizeFileParam(params.file, project.projectRoot) : undefined;
      const blocks = file ? index.blocks.filter((b) => b.file === file) : index.blocks;

      const groups = new Map<string, string[]>();
      for (const block of blocks) {
        if (!block.hash) continue;
        const group = groups.get(block.hash) ?? [];
        group.push(`${block.file}:${block.startLine}-${block.endLine}`);
        groups.set(block.hash, group);
      }
      const duplicates = [...groups.values()].filter((locations) => locations.length > 1);
      const page = paginate(duplicates, params ?? {});
      return { content: [{ type: "text" as const, text: JSON.stringify(pagePayload("duplicates", page)) }], details: undefined };
    }),
  });

  pi.registerCommand("symbol-index", {
    description: "Show what's in the symbol index (files, symbols, kinds, build time)",
    handler: async (_args, ctx) => {
      const config = await loadConfig(EXTENSION_DIR);
      let projectRoot: string;
      try {
        projectRoot = (await resolveToolRoot(ctx.cwd, config)).projectRoot;
      } catch (error) {
        ctx.ui.notify((error as Error).message, "warning");
        return;
      }
      const index = await readIndex(projectRoot);
      if (!index) {
        ctx.ui.notify(`No symbol index found for ${projectRoot}. Run symbol_index_build first.`, "warning");
        return;
      }

      const files = Object.keys(index.files);
      const totalSymbols = files.reduce((sum, file) => sum + index.files[file].symbols.length, 0);
      const kinds = new Map<string, number>();
      for (const file of files) {
        for (const symbol of index.files[file].symbols) kinds.set(symbol.kind, (kinds.get(symbol.kind) || 0) + 1);
      }
      const kindSummary = [...kinds.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([kind, count]) => `${count} ${kind}`)
        .join(", ");

      const buildAge = Math.round((Date.now() - new Date(index.buildTs).getTime()) / 60000);
      const ageStr = buildAge < 1 ? "just now" : `${buildAge}m ago`;
      const summary = `Symbol index: ${totalSymbols} symbols across ${files.length} files (${kindSummary}). Built ${ageStr}.`;

      if (ctx.hasUI) {
        const fileOptions = files.map((file) => `${index.files[file].symbols.length} × ${path.basename(file)} (${file})`);
        await ctx.ui.select(`Symbol Index (${projectRoot})`, fileOptions);
      } else {
        ctx.ui.notify(summary, "info");
      }
    },
  });
}
