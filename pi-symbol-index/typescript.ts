// TypeScript compiler extraction for pi-symbol-index.
//
// typescript-language-server needs a tsserver binary that Linux packages do not ship, so TypeScript
// goes through the compiler API instead. The work is synchronous and cannot be interrupted once
// createProgram starts, which is why the caller caps the root list and only enters it with budget
// left.

import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { LanguageConfig } from "./config.ts";
import type { IndexFileStatus, IndexSymbol } from "./types.ts";

export interface TsExtractResult {
  files: Record<string, { status: IndexFileStatus; symbols: IndexSymbol[] }>;
  /** mtime of each file as read, so staleness does not depend on a later stat. */
  mtimes: Record<string, number>;
  /** Set when no usable compiler was found. */
  failure?: string;
}

/**
 * Loads a TypeScript compiler reachable through the legacy JS API (`createProgram`).
 *
 * The indexed project's own copy wins. `require.resolve` from the workspace root honours that
 * package's entry point, which `import("<workspace>/node_modules/typescript")` cannot: ESM rejects a
 * bare directory specifier with ERR_UNSUPPORTED_DIR_IMPORT. Candidates without `createProgram` are
 * skipped rather than trusted; typescript 7's npm entry point is a version shim and its JS API moved
 * to `typescript/unstable/*`.
 */
let tsApiWarned = false;

export async function loadTypeScriptModule(workspaceFolder: string): Promise<any | undefined> {
  const candidates: Array<() => Promise<any>> = [
    () => import(pathToFileURL(createRequire(path.join(workspaceFolder, "index.js")).resolve("typescript")).href),
    () => import("typescript"),
  ];
  for (const load of candidates) {
    try {
      const mod = await load();
      const ts = mod?.default?.createProgram ? mod.default : mod;
      if (ts && typeof ts.createProgram === "function") return ts;
    } catch {
      // Unresolvable or API-incompatible candidate: try the next one.
    }
  }
  if (!tsApiWarned) {
    tsApiWarned = true;
    console.warn(
      "[pi-symbol-index] no TypeScript compiler exposing the legacy JS API (ts.createProgram) is reachable " +
      "from the indexed project or from the extension, so TypeScript indexing is skipped. typescript 7 " +
      "replaced that API with typescript/unstable/*.",
    );
  }
  return undefined;
}

/** Extracts symbols for `files` (relative to `workspaceFolder`) through one compiler program. */
export async function extractSymbolsFromTsProgram(
  workspaceFolder: string,
  files: string[],
  symbolKindMap: Record<string, string>,
): Promise<TsExtractResult> {
  const result: TsExtractResult = { files: {}, mtimes: {} };
  if (files.length === 0) return result;

  const contents = new Map<string, string>();
  const mtimes: Record<string, number> = {};
  for (const file of files) {
    const fullPath = path.join(workspaceFolder, file);
    try {
      // Stat before read: a recorded mtime older than the content only causes a re-read, never a
      // stale index entry that looks fresh.
      const stat = await fs.stat(fullPath);
      const text = await fs.readFile(fullPath, "utf-8");
      contents.set(fullPath, text);
      mtimes[file] = stat.mtimeMs;
    } catch {}
  }
  result.mtimes = mtimes;
  if (contents.size === 0) return result;

  const ts = await loadTypeScriptModule(workspaceFolder);
  if (!ts) {
    result.failure = "no TypeScript compiler with the legacy createProgram API is reachable";
    return result;
  }

  let tsconfig: any = null;
  try {
    tsconfig = JSON.parse(await fs.readFile(path.join(workspaceFolder, "tsconfig.json"), "utf-8"));
  } catch {}

  const compilerOptions = tsconfig?.compilerOptions || { allowJs: true, skipLibCheck: true, noEmit: true };

  try {
    const program = ts.createProgram({
      rootNames: [...contents.keys()],
      options: compilerOptions,
      host: ts.createCompilerHost(compilerOptions, true),
    });

    const sourceFiles = program.getSourceFiles().filter((f: any) => !f.isDeclarationFile);
    for (const sourceFile of sourceFiles) {
      const fileName = path.relative(workspaceFolder, sourceFile.fileName);
      if (!contents.has(sourceFile.fileName) && !contents.has(path.join(workspaceFolder, fileName))) continue;
      const symbols: IndexSymbol[] = [];

      // The config maps language terms, not SyntaxKind names, so the node type decides the kind here.
      const kindName = (term: string) => symbolKindMap[term] ?? term;
      const kindFor = (node: any): string => {
        if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return kindName("function");
        if (ts.isMethodDeclaration(node)) return kindName("method");
        if (ts.isClassDeclaration(node)) return kindName("class");
        if (ts.isInterfaceDeclaration(node)) return kindName("interface");
        if (ts.isTypeAliasDeclaration(node)) return kindName("type");
        if (ts.isEnumDeclaration(node)) return kindName("enum");
        return "unknown";
      };
      const containerName = (node: any): string | undefined => {
        for (let parent = node; parent; parent = parent.parent) {
          if (typeof parent.name?.text === "string") return parent.name.text;
        }
        return undefined;
      };

      const walk = (node: any, parent: any) => {
        try {
          const isDeclaration = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node)
            || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node);
          const isExpression = (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.name === undefined;
          if (isDeclaration || isExpression) {
            const start = node.getStart(sourceFile);
            const end = node.getEnd();
            const startLine = sourceFile.getLineAndCharacterOfPosition(start).line + 1;
            const endLine = sourceFile.getLineAndCharacterOfPosition(end).line + 1;
            const namePos = node.name && node.name.getStart ? sourceFile.getLineAndCharacterOfPosition(node.name.getStart(sourceFile)) : undefined;
            symbols.push({
              name: isExpression ? "<anonymous>" : node.name.text,
              kind: kindFor(node),
              file: fileName,
              lineRange: [startLine, endLine],
              selection: namePos ? [namePos.line, namePos.character] : [startLine - 1, 0],
              container: containerName(parent),
              usages: [],
              incomingCalls: [],
              outgoingCalls: [],
            });
          }
        } catch {}
        ts.forEachChild(node, (child: any) => walk(child, node));
      };
      ts.forEachChild(sourceFile, (child: any) => walk(child, sourceFile));
      result.files[fileName] = { status: "ok", symbols };
    }
  } catch (error: any) {
    result.failure = `TypeScript compiler failed: ${error?.message ?? error}`;
  }
  return result;
}

/** Per-file extraction used when one file is refreshed outside a full program. */
export async function extractSymbolsFromTsFile(
  workspaceFolder: string,
  filePath: string,
  symbolKindMap: Record<string, string>,
): Promise<IndexSymbol[]> {
  const result = await extractSymbolsFromTsProgram(workspaceFolder, [filePath], symbolKindMap);
  return result.files[filePath]?.symbols ?? [];
}

/** Server name that selects the compiler path instead of an LSP server. */
export function usesTypeScriptCompiler(lang: LanguageConfig): boolean {
  return lang.server === "typescript-language-server";
}
