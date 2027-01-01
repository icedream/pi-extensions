// Configuration and limits for pi-symbol-index.
//
// pi-symbol-index.json next to this module is the source of truth for which languages exist and
// how they are indexed. The defaults below only cover a missing or unreadable file.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface LanguageConfig {
  server: string;
  args: string[];
  env?: Record<string, string>;
  detect: string[];
  extensions: string[];
  symbolKindMap: Record<string, string>;
  /** Markers of a nested build unit. A subdirectory carrying one is not part of this project. */
  roots?: string[];
}

export interface Limits {
  /** Deadline for a single JSON-RPC request, excluding initialize. */
  requestTimeoutMs: number;
  /** Deadline for the LSP initialize handshake, capped by the session deadline. */
  initializeTimeoutMs: number;
  /** Wall-clock budget for one full build. */
  buildBudgetMs: number;
  /** Wall-clock budget for one on-demand enrichment pass. */
  enrichBudgetMs: number;
  /** Files one build may index before it truncates. */
  maxFiles: number;
  /** Symbols one enrichment pass may resolve usages and calls for. */
  maxEnrichSymbols: number;
  /** Consecutive request timeouts after which the server is treated as wedged. */
  maxConsecutiveTimeouts: number;
}

export interface Config {
  languages: Record<string, LanguageConfig>;
  limits?: Partial<Limits>;
}

export const DEFAULT_LIMITS: Limits = {
  requestTimeoutMs: 20_000,
  initializeTimeoutMs: 20_000,
  buildBudgetMs: 120_000,
  enrichBudgetMs: 30_000,
  maxFiles: 2_000,
  maxEnrichSymbols: 25,
  maxConsecutiveTimeouts: 3,
};

/** Directory holding this extension, so pi-symbol-index.json is found wherever Pi was started. */
export const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));

const FALLBACK_CONFIG: Config = {
  languages: {
    go: {
      server: "gopls", args: ["serve"], env: { GOFLAGS: "" },
      detect: ["go.mod"], extensions: [".go"], roots: ["go.mod"],
      symbolKindMap: { function: "function", method: "method", interface: "interface", struct: "struct", type: "type", package: "package", const: "constant", var: "variable", field: "field", label: "label" },
    },
    rust: {
      server: "rust-analyzer", args: ["--stdio"],
      detect: ["Cargo.toml"], extensions: [".rs"], roots: [],
      symbolKindMap: { function: "function", method: "method", struct: "struct", enum: "enum", enum_variant: "enum_variant", constant: "constant", trait: "interface", module: "module", type_parameter: "type_parameter", macro_rules: "macro" },
    },
    python: {
      server: "pyright-langserver", args: ["--stdio"],
      detect: ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile"], extensions: [".py", ".pyi"], roots: [],
      symbolKindMap: { function: "function", method: "method", class: "class", module: "module", constant: "constant", variable: "variable", parameter: "parameter", property: "property" },
    },
    c_cpp: {
      server: "clangd", args: [],
      detect: ["compile_commands.json", "Makefile", "CMakeLists.txt"], extensions: [".c", ".cpp", ".h", ".hpp", ".cc", ".cxx"], roots: [],
      symbolKindMap: { function: "function", method: "method", struct: "struct", class: "class", enum: "enum", typedef: "type", macro: "macro", namespace: "namespace", variable: "variable" },
    },
    typescript: {
      server: "typescript-language-server", args: ["--stdio"],
      detect: ["package.json", "tsconfig.json"], extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts"], roots: [],
      symbolKindMap: { function: "function", method: "method", class: "class", interface: "interface", type: "type", enum: "enum", const: "constant", variable: "variable", parameter: "parameter", property: "property", module: "module", namespace: "namespace" },
    },
  },
};

const configs = new Map<string, Config>();

/**
 * Loads pi-symbol-index.json from `extensionDir`, falling back to built-in defaults.
 *
 * Cached per directory, so a temporary config directory in a test does not hand its languages to
 * the real extension.
 */
export async function loadConfig(extensionDir: string = EXTENSION_DIR): Promise<Config> {
  const cached = configs.get(extensionDir);
  if (cached) return cached;

  let loaded: Config;
  try {
    const raw = await fs.readFile(path.join(extensionDir, "pi-symbol-index.json"), "utf-8");
    const parsed = JSON.parse(raw) as Config;
    loaded = parsed?.languages && typeof parsed.languages === "object" ? parsed : FALLBACK_CONFIG;
  } catch {
    loaded = FALLBACK_CONFIG;
  }
  configs.set(extensionDir, loaded);
  return loaded;
}

/** Concrete limits: the config block merged over the defaults, every value validated. */
export function resolveLimits(config: Config, override?: Partial<Limits>): Limits {
  const merged: Limits = { ...DEFAULT_LIMITS };
  for (const source of [config.limits, override]) {
    if (!source) continue;
    for (const key of Object.keys(DEFAULT_LIMITS) as Array<keyof Limits>) {
      const value = source[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) merged[key] = value;
    }
  }
  return merged;
}

/** Test hook: forget cached configs so a rewritten JSON file is read again. */
export function clearConfigCache(): void {
  configs.clear();
}
