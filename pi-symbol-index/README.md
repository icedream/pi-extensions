# pi-symbol-index

A Pi coding agent extension that builds and exposes a **symbol index** for Go, TypeScript, Rust, Python, C/C++, and other languages. Uses LSP servers or compiler APIs to extract code symbols.

## What it does

When the model works on a project, it often needs to find:
- Where a symbol is **defined** (function, class, struct, interface)
- Where a symbol is **used** (call/reference locations)
- A **high-level overview** of the project

Without this extension, the model has to read multiple source files, grep manually, or hallucinate. **pi-symbol-index replaces all of that with structured data.**

## Registered tools

### `symbol_index_build(target?)`

Builds the symbol index by:
1. Resolving the project root (see [Which project is indexed](#which-project-is-indexed))
2. Detecting the project language (Go, TypeScript, Rust, Python, C/C++)
3. Scanning project files with the bounded walk
4. Querying `textDocument/documentSymbol` for definitions, one request per file
5. Writing the index to `.pi-index/symbols.json`

The result names the root that was indexed, the symbol and file counts, the directories the walk skipped, and whether a limit stopped it early.

### `symbol_index_info(name, file?, target?, body?, references?, calls?, limit?, offset?)`

Looks up a symbol across the project. The default response contains only the name, kind, file, line range, and optional container. Set `body: true` to include `functionBody`, `references: true` to include `usages`, or `calls: true` to include incoming and outgoing calls. References and calls are resolved through the language server only when requested, then cached in the index. The identifier position comes from the server's `selectionRange`, so a multi-line signature is not a problem.

### `symbol_index_symbols(target?, file?, kind?, query?, limit?, offset?)`

Lists indexed symbols as entries with `file`, `name`, `kind`, and `lineRange`. Filter by an exact file path, a symbol kind, or a case-insensitive name substring.

### `symbol_index_replace_block(file, shortId, newText)`

Replace a code block by short hash ID. No `oldText` required, the extension finds the block by hash. If the hash check fails (file was modified externally), the operation is refused to prevent desync.

### `symbol_index_list_blocks(file?, target?, limit?, offset?)`

Lists editable blocks in a file (or all files) with their line ranges and short hash IDs.

### `symbol_index_detect_duplicates(file?, target?, limit?, offset?)`

Finds blocks whose full content hash is identical. The response contains location groups, not the internal hashes.

Info, symbol, block, and duplicate results use compact JSON. Paginated results contain the requested array, `total`, and `nextOffset` when another page remains. `limit` defaults to 100 and is capped at 500; `offset` defaults to 0. `total` counts all matches after filtering.

## Which project is indexed

The root comes from the Pi session's cwd, not from where the process happened to start, and a `target` argument overrides it. Resolution order:

1. A project marker in that directory (`go.mod`, `package.json`, ...).
2. The nearest parent directory with a marker, up to 8 levels, stopping at a repository root (`.git`) and never accepting the home directory.
3. Exactly one marked child directory, which is the case when Pi was started in a folder holding a single repository.
4. An existing `.pi-index/symbols.json` there, so a project stays resolvable after its marker file is removed. Consulted only when the directory has no marked child, so a stale index in a parent folder cannot hide the candidate list.
5. Otherwise the call fails and names the candidate projects, rather than indexing one of thirty repositories in a parent folder.

`file` arguments to the read tools are resolved against the resolved project root, so an absolute path from `symbol_index_info` output can be passed straight back.

## Limits

Every request has a timeout and every build and enrichment pass has a wall-clock budget, so a language server that is still loading, stalls, or dies ends up as an error with a reason instead of a session that never continues. Aborting the tool call kills the server process.

The file walk skips directories that never hold the project's own source (`node_modules`, `vendor`, `out`, `dist`, `build`, `target`, `.git`, virtualenvs, caches), directories on a different device, and nested build units the language treats separately (a `go.mod` inside the project). It stops at a file cap.

```json
"limits": {
  "requestTimeoutMs": 20000,
  "initializeTimeoutMs": 20000,
  "buildBudgetMs": 120000,
  "enrichBudgetMs": 30000,
  "maxFiles": 2000,
  "maxEnrichSymbols": 25,
  "maxConsecutiveTimeouts": 3
}
```

## Configuration

Language support is configured via `pi-symbol-index.json` in the extension directory. It is read from the extension's own directory, not from the process cwd:

```json
{
  "languages": {
    "go": {
      "server": "gopls",
      "args": ["serve"],
      "env": { "GOFLAGS": "" },
      "detect": ["go.mod"],
      "extensions": [".go"],
      "roots": ["go.mod"],
      "symbolKindMap": {
        "function": "function",
        "method": "method",
        "struct": "struct",
        "interface": "interface"
      }
    },
    "rust": {
      "server": "rust-analyzer",
      "args": ["--stdio"],
      "detect": ["Cargo.toml"],
      "extensions": [".rs"],
      "roots": [],
      "symbolKindMap": { ... }
    }
  }
}
```

Each language entry specifies:
- `server`: LSP server binary name, or an absolute path
- `args`: Arguments to pass to the server
- `env`: Environment variables to set
- `detect`: Files that indicate this language is present
- `extensions`: File extensions to scan
- `roots`: Files that mark a nested build unit, so a subdirectory carrying one is skipped instead of merged into this index. Empty for languages whose subdirectories belong to the root project
- `symbolKindMap`: Mapping of LSP SymbolKind to display names

To add a new language, just add an entry to the config file, no code changes needed.

## Architecture

```mermaid
graph LR
    A[Extension] --> B[LSP Server\ngopls/rust-analyzer/...]
    A --> C[TS Compiler API]
    B --> D[symbols.json]
    C --> D
```

| Module | Holds |
|---|---|
| `index.ts` | Tool and command registration |
| `build.ts` | Definitions, block hashing, staleness, enrichment |
| `lsp.ts` | The LSP session: bounded requests, shutdown, server lookup |
| `walk.ts` | The bounded project file walk |
| `project.ts` | Root resolution, index read/write, per-root lock |
| `config.ts` | Config and limits |
| `typescript.ts` | Compiler API extraction |
| `symbols.ts` | Hashing and name matching |

### TypeScript Support

TypeScript uses the compiler API (`ts.createProgram`) instead of LSP, because `typescript-language-server` requires a `tsserver` binary which Linux TypeScript packages don't ship.

`loadTypeScriptModule` resolves the compiler in two steps: the indexed project's own `typescript` package, via `require.resolve` from the project root, then the extension's own dependency. A candidate is used only when it exposes `createProgram`. TypeScript 7 is skipped because its npm entry point is a version shim and the JS compiler API moved to `typescript/unstable/*`, which holds TypeScript indexing to typescript `<7`; `renovate.json` carries a matching `packageRules` entry. When no candidate qualifies, one warning names the cause instead of leaving an index file unwritten.

Because there is no language server on that path, a TypeScript symbol comes back with its body and location but without usages, and `symbol_index_info` says so in its notes.

## Development

```bash
# In pi-symbol-index/
npm install

# Typecheck and run the unit tests
npm run typecheck
npm test
```

## Tests

The suite covers index build and read for Go and TypeScript, definitions with their identifier position, on-demand enrichment and its cache, staleness and marker handling, root resolution from the session cwd, the narrowing and ambiguity cases, the walk's skip list, and four failure modes of the language server: never answering, stalling mid-build, exiting mid-build, and a build that is aborted.

## Known issues

- References may fail for symbols LSP servers don't fully resolve. A lookup that came back empty is cached with the rest of the enrichment, so a server that answered before its workspace finished loading looks like "no usages" until a file changes
- A file whose extraction fails keeps no symbols and is not retried until it changes, so one unparsable file does not cost a language server start on every call
- Call hierarchy may not be supported by all LSP servers
- TypeScript indexing calls the compiler synchronously: a rebuild of a large TypeScript project holds the tool call until the compiler returns, and an abort takes effect only after it does
- TypeScript indexing needs a `typescript` package that still ships the legacy JS compiler API, so typescript 7 in either the indexed project or the extension leaves TypeScript files unindexed

## Future work

- [ ] Add more LSP servers (pyright, clangd, etc.)
- [ ] Keep one session per root alive across calls, so a repeated `symbol_index_info` skips the server start
