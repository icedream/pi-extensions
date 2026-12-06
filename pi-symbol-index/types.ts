// Shared index types for pi-symbol-index.

export type IndexFileStatus = "ok" | "broken";

export interface IndexSymbol {
  name: string;
  kind: string;
  /** Path relative to the project root. */
  file: string;
  lineRange: [number, number];
  container?: string;
  /** Identifier position from the server's selectionRange, 0-based, so enrichment need not search. */
  selection?: [number, number];
  /** Filled in by symbol_index_info only; not stored in the index file. */
  functionBody?: string;
  usages: Array<{ file: string; range: [number, number] }>;
  incomingCalls: Array<{ name: string; kind: string; file: string; lineRange: [number, number] }>;
  outgoingCalls: Array<{ name: string; kind: string; file: string; lineRange: [number, number] }>;
  /** Set when usages and calls were resolved; compared against buildMtimes to detect staleness. */
  enrichedAt?: string;
}

export interface BlockIndex {
  file: string;
  startLine: number;
  endLine: number;
  /** Full SHA256 for internal desync detection. */
  hash: string;
  /** Base36 CRC32 (6 chars) for model use. */
  shortId: string;
}

export interface PiIndex {
  version: number;
  projectRoot: string;
  /** Config key of the language this index was built for. */
  language?: string;
  /** Server binaries used, kept for display. */
  languages: string[];
  buildTs: string;
  /** Per-file mtime at build time. */
  buildMtimes: Record<string, number>;
  /** True when the file cap stopped the build before the whole tree was walked. */
  truncated?: boolean;
  /** The cap that stopped it. */
  maxFiles?: number;
  /** True when a budget or server failure kept the build from covering the whole tree. */
  incomplete?: boolean;
  files: Record<string, { status: IndexFileStatus; symbols: IndexSymbol[] }>;
  blocks: BlockIndex[];
}

export interface RebuildHooks {
  onStart?: () => void;
  onDone?: (stats: { files: number; symbols: number }) => void;
  onPartialStart?: () => void;
  onPartialDone?: (stats: { files: number; symbols: number }) => void;
}

export interface BuildReport {
  requestedRoot: string;
  projectRoot: string;
  narrowedFrom?: string;
  language: string;
  files: number;
  symbols: number;
  /** Directories the walk skipped, with the reason. */
  skipped: Array<{ dir: string; reason: string }>;
  /** True when the file cap stopped the walk. */
  truncated: boolean;
  /** True when the wall-clock budget ran out before the tree was finished. */
  budgetExceeded: boolean;
  /** Set when the language server failed; the index then holds whatever was extracted without it. */
  lspFailure?: string;
  notes: string[];
}
