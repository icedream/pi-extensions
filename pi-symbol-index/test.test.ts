// Self-contained unit tests for pi-symbol-index.
// Run from within `pi-symbol-index/` (where this test.test.ts sits)
//   via: `npm test`
//
// Tests exercise the tool entry points, the build path and the LSP transport against temporary Go
// and TypeScript projects, plus stub language servers that stall or exit.

import extensionDefault, { buildIndex, readIndex, INDEX_DIR, crc32, toBase36, symbolNameMatches, findIdentifierColumn, loadTypeScriptModule } from './index.ts';
import { ensureIndex } from './build.ts';
import { loadConfig } from './config.ts';
import { detectProject } from './project.ts';
import { AbortedError } from './lsp.ts';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// A toolchain download in a test would hide the timing assertions behind network latency.
process.env.GOTOOLCHAIN = 'local';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

// ==================================================================
// Helpers
// ==================================================================

const TEST_ROOT = path.join(
  os.tmpdir(), 'pi-symbol-index-test-' + Date.now(),
);

async function setupGoProject(): Promise<void> {
  await fs.mkdir(TEST_ROOT, { recursive: true });
  await fs.writeFile(
    path.join(TEST_ROOT, 'go.mod'),
    'module pi-index-test\n\ngo 1.21\n',
  );
  // pkg/math/math.go
  await fs.mkdir(path.join(TEST_ROOT, 'pkg', 'math'), { recursive: true });
  await fs.writeFile(
    path.join(TEST_ROOT, 'pkg/math/math.go'),
    'package math\n\n// Add returns the sum of a and b.\nfunc Add(a, b int) int {\n\treturn a + b\n}\n\n// Multiply returns the product of a and b.\nfunc Multiply(a, b int) int {\n\treturn a * b\n}\n',
  );

  // src/main.go
  await fs.mkdir(path.join(TEST_ROOT, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(TEST_ROOT, 'src/main.go'),
    'package main\n\nimport (\n\t"fmt"\n\n\t"pi-index-test/pkg/math"\n)\n\ntype Calculator struct{}\n\nfunc (c *Calculator) Run() {\n\tsum := math.Add(1, 2)\n\tprod := math.Multiply(1, 2)\n\tfmt.Println(sum, prod)\n}\n\nfunc main() {\n\tc := &Calculator{}\n\tc.Run()\n}\n',
  );
}

async function setupTsProject(): Promise<string> {
  const tsRoot = path.join(os.tmpdir(), 'pi-symbol-index-ts-test-' + Date.now());
  await fs.mkdir(tsRoot, { recursive: true });
  await fs.writeFile(path.join(tsRoot, 'tsconfig.json'), '{"compilerOptions": {}}');
  await fs.writeFile(
    path.join(tsRoot, 'index.ts'),
    'export interface User { name: string; age: number; }\n\nexport function greet(user: User): string {\n\treturn `Hello, ${user.name}!`;\n}\n\nexport class UserService {\n\tprivate users: User[] = [];\n\n\tadd(user: User): void {\n\t\tthis.users.push(user);\n\t}\n}\n',
  );
  // Install typescript locally so the compiler API can find it
  try {
    const { execSync } = await import('node:child_process');
    execSync('npm init -y && npm install typescript', { cwd: tsRoot, stdio: 'pipe' });
  } catch {}
  return tsRoot;
}

/** A throwaway project directory with a single Go file. */
async function makeGoProject(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `sym_test_${prefix}_`));
  await fs.writeFile(path.join(dir, 'go.mod'), 'module stub-test\n\ngo 1.21\n');
  await fs.writeFile(path.join(dir, 'main.go'), 'package main\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n');
  return dir;
}

/**
 * Writes a stub language server and an extension directory whose config points at it.
 *
 * Modes: `silent` never answers, `silent-after-init` answers initialize and then stalls,
 * `die-init` exits before answering, `die-after-init` exits when the first documentSymbol arrives.
 * The stub records its pid so a test can prove the extension killed it.
 */
async function makeStubServer(mode: string): Promise<{ extensionDir: string; pidFile: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `sym_test_stub_${mode}_`));
  const pidFile = path.join(dir, 'stub.pid');
  await fs.writeFile(path.join(dir, 'stub.mjs'), `import fs from "node:fs";
const mode = process.argv[2];
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));

function send(message) {
  const body = JSON.stringify(message);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\\r\\n\\r\\n");
    if (headerEnd < 0) return;
    const header = buffer.subarray(0, headerEnd).toString();
    const match = /Content-Length: (\\d+)/i.exec(header);
    if (!match) return;
    const length = Number(match[1]);
    if (buffer.length < headerEnd + 4 + length) return;
    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString();
    buffer = buffer.subarray(headerEnd + 4 + length);
    handle(JSON.parse(body));
  }
});

function handle(message) {
  const isRequest = message.id !== undefined;
  if (message.method === "initialize") {
    if (mode === "silent") return;
    if (mode === "die-init") { process.exit(3); }
    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
    return;
  }
  if (mode === "die-after-init" && message.method === "textDocument/documentSymbol") {
    process.exit(3);
  }
  if (isRequest && mode === "silent-after-init") return;
}
process.stdin.resume();
`);
  const config = {
    languages: {
      stub: {
        server: process.execPath,
        args: [path.join(dir, 'stub.mjs'), mode],
        detect: ['stub.marker'],
        extensions: ['.stub'],
        symbolKindMap: { function: 'function' },
        roots: [],
      },
    },
    limits: { requestTimeoutMs: 300, initializeTimeoutMs: 300, buildBudgetMs: 8000, maxConsecutiveTimeouts: 3 },
  };
  await fs.writeFile(path.join(dir, 'pi-symbol-index.json'), JSON.stringify(config, null, 2));
  return { extensionDir: dir, pidFile };
}

/** A project directory carrying the stub language marker and `count` source files. */
async function makeStubProject(count: number): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_stubproj_'));
  await fs.writeFile(path.join(dir, 'stub.marker'), '');
  for (let i = 0; i < count; i++) {
    await fs.writeFile(path.join(dir, `file${i}.stub`), `symbol ${i}\n`);
  }
  return dir;
}

async function readPid(pidFile: string): Promise<number | undefined> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      return Number(await fs.readFile(pidFile, 'utf-8'));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return undefined;
}

async function processIsGone(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function cleanup(): Promise<void> {
  for (const pattern of ['pi-symbol-index-test-', 'pi-symbol-index-ts-test-', 'sym_test_']) {
    let entries: string[] = [];
    try { entries = await fs.readdir(os.tmpdir()); } catch { continue; }
    for (const entry of entries) {
      if (!entry.startsWith(pattern)) continue;
      try { await fs.rm(path.join(os.tmpdir(), entry), { recursive: true, force: true }); } catch {}
    }
  }
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function assertEq(actual: unknown, expected: unknown, msg: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Assertion failed: ${msg}\n  expected: ${JSON.stringify(expected)}\n  actual: ${JSON.stringify(actual)}`);
  }
}

// Registers the extension against a fake pi object: registerTool stores the tool
// definition by name, every other pi API call is a no-op.
function registerTools(): Record<string, any> {
  const tools: Record<string, any> = {};
  const noop = () => {};
  const pi = new Proxy({} as any, {
    get: (_target, prop) =>
      prop === 'registerTool' ? (def: any) => { tools[def.name] = def; } : noop,
  });
  extensionDefault(pi);
  return tools;
}

// Minimal tool context. `cwd` is the session directory the tools resolve the project from.
const toolCtx = {
  hasUI: false,
  cwd: TEST_ROOT,
  ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
} as any;

interface CallOptions {
  cwd?: string;
  signal?: AbortSignal;
}

// Calls a registered tool and reports whether it rejected, and with what.
async function callTool(name: string, params: unknown, options: CallOptions = {}): Promise<{ error?: any; result?: any }> {
  const tools = registerTools();
  const ctx = { ...toolCtx, ...(options.cwd ? { cwd: options.cwd } : {}) };
  try {
    const result = await tools[name].execute('test-call', params, options.signal ?? new AbortController().signal, async () => {}, ctx);
    return { result };
  } catch (error: any) {
    return { error }
  }
}

// ==================================================================
// Tests
// ==================================================================

let passed = 0, failed = 0;
const failures: string[] = [];

async function run(description: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${description}`);
  } catch (e: any) {
    failed++;
    failures.push(`${description}: ${e.message}`);
    console.log(`  ✗ ${description}: ${e.message}`);
  }
}

async function main(): Promise<void> {
  console.log();
  console.log('== pi-symbol-index unit tests ==');
  console.log();

  // -- Setup --
  await cleanup();
  await setupGoProject();
  const tsRoot = await setupTsProject();

  // -- Test 1: buildIndex produces a valid Go index --
  await run('buildIndex produces valid Go project index', async () => {
    await buildIndex(TEST_ROOT, __dirname);
    const idxPath = path.join(TEST_ROOT, INDEX_DIR, 'symbols.json');
    assert(await fs.access(idxPath).then(() => true), 'symbols.json should exist');
    const index = JSON.parse(await fs.readFile(idxPath, 'utf-8'));
    assertEq(index.version, 1, 'version');
    assertEq(index.projectRoot, TEST_ROOT, 'projectRoot');
    assertEq(index.language, 'go', 'language');
    assert(typeof index.buildTs === 'string' && new Date(index.buildTs).getTime() > 0, 'buildTs is date');
    const files = Object.keys(index.files).sort();
    assertEq(files.sort(), ['pkg/math/math.go', 'src/main.go'], 'files');
  });

  // -- Test 2: readIndex returns the same data as written --
  await run('readIndex returns valid JSON index', async () => {
    const index = await readIndex(TEST_ROOT);
    assert(index !== null, 'readIndex did not return null');
    const idxPath = path.join(TEST_ROOT, INDEX_DIR, 'symbols.json');
    const raw = JSON.parse(await fs.readFile(idxPath, 'utf-8'));
    assertEq(JSON.stringify(index), JSON.stringify(raw), 'readIndex matches disk');
  });

  // -- Test 3: symbol extraction in pkg/math/math.go --
  await run('extract symbols from pkg/math/math.go (Add, Multiply)', async () => {
    const index = await readIndex(TEST_ROOT);
    const mathSymbols: Record<string, unknown> = (index!.files['pkg/math/math.go'].symbols as any).reduce((acc: Record<string, unknown>, s: any) => { acc[s.name] = s; return acc; }, {} as Record<string, unknown>);
    assert(mathSymbols['Add'] !== undefined, 'Add symbol found');
    assert(mathSymbols['Multiply'] !== undefined, 'Multiply symbol found');
    assertEq((mathSymbols['Add'] as any).kind, 'function', 'Add kind is function');
    assertEq((mathSymbols['Multiply'] as any).kind, 'function', 'Multiply kind is function');
  });

  // -- Test 4: symbol line ranges match actual file content --
  await run('symbol line ranges correspond to actual file', async () => {
    const index = await readIndex(TEST_ROOT);
    const sym = (index!.files['pkg/math/math.go'].symbols as Array<{ name: string; lineRange: [number, number] }>)
      .find(s => s.name === 'Add');
    assert(sym !== undefined && sym.lineRange[0] >= 3, 'Add starts on or after line 3');
    const fileLines = (await fs.readFile(path.join(TEST_ROOT, 'pkg/math/math.go'), 'utf-8')).split('\n');
    assertEq(fileLines[sym!.lineRange[0] - 1].trim(), 'func Add(a, b int) int {', 'Add starts at function header line');
    assertEq(fileLines[sym!.lineRange[1] - 1].trim(), '}', 'Add ends at brace on line range.end');
  });

  // -- Test 5: definitions carry the identifier position, no compile-time usage work --
  await run('build records the identifier position for every symbol', async () => {
    const index = await readIndex(TEST_ROOT);
    const add = (index!.files['pkg/math/math.go'].symbols as any[]).find((s: any) => s.name === 'Add');
    assert(Array.isArray(add.selection), `Add selection: ${JSON.stringify(add.selection)}`);
    assertEq(add.selection, [3, 5], 'Add identifier is at line 4 column 6, 0-based');
    assert(add.usages.length === 0, 'a build does not resolve usages');
    assert(add.enrichedAt === undefined, 'a build does not mark usages as resolved');
  });

  await run('symbol_index_info returns a compact summary by default', async () => {
    const { error, result } = await callTool('symbol_index_info', { name: 'Add' }, { cwd: TEST_ROOT });
    assert(error === undefined, `symbol_index_info failed: ${error?.message}`);
    const text = result.content[0].text as string;
    const payload = JSON.parse(text);
    const add = payload.symbols.find((s: any) => s.name === 'Add');
    assert(add !== undefined, 'Add returned');
    assert(add.functionBody === undefined, 'body is opt-in');
    assert(add.usages === undefined, 'references are opt-in');
    assert(add.incomingCalls === undefined && add.outgoingCalls === undefined, 'calls are opt-in');
    assert(add.selection === undefined && add.enrichedAt === undefined, 'internal fields are omitted');
    assertEq(text, JSON.stringify(payload), 'tool output is compact JSON');
    const index = await readIndex(TEST_ROOT);
    const stored = (index!.files['pkg/math/math.go'].symbols as any[]).find((s: any) => s.name === 'Add');
    assert(stored.enrichedAt === undefined, 'summary does not resolve references');
  });

  await run('symbol_index_info includes bodies only on request', async () => {
    const { error, result } = await callTool('symbol_index_info', { name: 'Add', body: true }, { cwd: TEST_ROOT });
    assert(error === undefined, `symbol_index_info failed: ${error?.message}`);
    const payload = JSON.parse(result.content[0].text);
    assert(payload.symbols[0].functionBody.includes('func Add'), 'requested body is returned');
    assert(payload.symbols[0].usages === undefined, 'references remain opt-in');
  });

  // -- Test 6: usages come from symbol_index_info, resolved on demand --
  await run('symbol_index_info resolves usages through the language server', async () => {
    const { error, result } = await callTool('symbol_index_info', { name: 'Add', references: true }, { cwd: TEST_ROOT });
    assert(error === undefined, `symbol_index_info failed: ${error?.message}`);
    const payload = JSON.parse(result.content[0].text);
    const add = payload.symbols.find((s: any) => s.name === 'Add');
    assert(add !== undefined, 'Add returned');
    assert(payload.projectRoot === TEST_ROOT, `projectRoot is ${payload.projectRoot}`);
    assert(add.functionBody === undefined, 'body remains opt-in');
    assert(add.usages.length > 0, `Add should have usages, got ${JSON.stringify(add.usages)} and notes ${JSON.stringify(payload.notes)}`);
    for (const usage of add.usages) {
      assert(usage.file.endsWith('main.go'), `Add usage file ${usage.file} does not end in main.go`);
      assert(usage.range[0] > 0, 'usage line > 0');
    }
  });

  // -- Test 7: call hierarchy comes from the same enrichment pass --
  await run('symbol_index_info resolves incoming calls', async () => {
    const { error, result } = await callTool('symbol_index_info', { name: 'Multiply', calls: true }, { cwd: TEST_ROOT });
    assert(error === undefined, `symbol_index_info failed: ${error?.message}`);
    const payload = JSON.parse(result.content[0].text);
    const mul = payload.symbols.find((s: any) => s.name === 'Multiply');
    assert(mul.functionBody === undefined && mul.usages === undefined, 'unrequested payloads are omitted');
    assert(Array.isArray(mul.incomingCalls), 'incomingCalls is an array');
    const incomingFiles = mul.incomingCalls.map((c: any) => c.file);
    assert(incomingFiles.some((f: string) => f.includes('main.go')), `Multiply incoming calls should include main.go: ${JSON.stringify(incomingFiles)}`);
  });

  // -- Test 8: enrichment is cached in the index --
  await run('enriched usages are cached instead of re-resolved', async () => {
    const before = await readIndex(TEST_ROOT);
    const cachedAdd = (before!.files['pkg/math/math.go'].symbols as any[]).find((s: any) => s.name === 'Add');
    assert(typeof cachedAdd.enrichedAt === 'string', 'Add carries enrichedAt after the lookup');

    const { result } = await callTool('symbol_index_info', { name: 'Add', references: true }, { cwd: TEST_ROOT });
    const payload = JSON.parse(result.content[0].text);
    assert((payload.notes ?? []).every((n: string) => !n.includes('Resolved usages')), `second lookup should hit the cache: ${JSON.stringify(payload.notes)}`);
    assert(payload.symbols[0].usages.length > 0, 'cached usages still returned');
  });

  // -- Test 9: src/main.go symbols --
  await run('src/main.go has Calculator struct and Calculator.Run method', async () => {
    const index = await readIndex(TEST_ROOT);
    const syms = index!.files['src/main.go'].symbols;
    const names = (syms as any[]).map((s: any) => s.name);
    assert(names.includes('Calculator'), `main.go symbols: ${JSON.stringify(names)}`);
    const calc = (syms as any[]).find((s: any) => s.name === 'Calculator');
    const calcKind = (calc as any).kind;
    assert(["struct", "interface"].includes(calcKind), `Calculator kind is ${calcKind}, expected struct/interface`);
  });

  // -- Test 10: block hashing --
  await run('block hashes are consistent SHA256 across reads', async () => {
    const index = await readIndex(TEST_ROOT);
    assert(index!.blocks.length > 0, 'index has blocks');
    for (const block of index!.blocks as any[]) {
      assertEq(typeof block.hash, 'string', `${block.file}: hash is string`);
      assert(block.hash.length >= 64, `${block.file}: hash is SHA256`);
      assertEq(typeof block.startLine, 'number', `${block.file}: startLine is number`);
      assertEq(typeof block.endLine, 'number', `${block.file}: endLine is number`);
      assertEq(typeof block.shortId, 'string', `${block.file}: shortId is string`);
      assert(block.shortId.length === 6, `${block.file}: shortId is 6 chars`);
      assert(/^[0-9a-z]{6}$/.test(block.shortId), `${block.file}: shortId is lowercase alphanumeric (may have leading zeros)`);
      const textLines = (await fs.readFile(path.join(TEST_ROOT, block.file), 'utf-8')).split('\n');
      const blockText = textLines.slice(block.startLine - 1, block.endLine).join('\n') + '\n';
      const currentHash = sha256(blockText);
      assertEq(currentHash, block.hash, `${block.file} block hash matches current file`);
    }
  });

  // -- Test 11: index rebuild produces consistent structure --
  await run('rebuilding index produces consistent structure', async () => {
    const before = await readIndex(TEST_ROOT);
    await buildIndex(TEST_ROOT, __dirname);
    const after = await readIndex(TEST_ROOT);
    assertEq(Object.keys(before!.files).sort(), Object.keys(after!.files).sort(), 'Files structure matches rebuild');
    assert(before!.blocks.length === after!.blocks.length, 'Block count matches rebuild');
    assert(after!.buildTs !== undefined, 'rebuild sets new buildTs');
  });

  // -- Test 12: hash mismatch detection --
  await run('hash mismatch detection on external modification', async () => {
    const mathGo = path.join(TEST_ROOT, 'pkg/math/math.go');
    const orig = await fs.readFile(mathGo, 'utf-8');
    const modified = orig.replace(/\n/g, '\n// external\n');
    await fs.writeFile(mathGo, modified);
    const index = await readIndex(TEST_ROOT);
    const mathBlocks = index!.blocks.filter((b: any) => b.file.includes('math.go'));
    for (const block of mathBlocks) {
      const textLines = (await fs.readFile(mathGo, 'utf-8')).split('\n');
      const blockText = textLines.slice((block as any).startLine - 1, (block as any).endLine - 1).join('\n') + '\n';
      const currentHash = sha256(blockText);
      assert(currentHash !== (block.hash as string), `Hash should differ for ${block.file}:${(block as any).startLine}`);
    }
    await fs.writeFile(mathGo, orig);
    const textLines = (await fs.readFile(mathGo, 'utf-8')).split('\n');
    const blockText = textLines.slice(2, 4).join('\n') + '\n';
    const currentHash = sha256(blockText);
    assert(currentHash.length >= 64, 'after restore hash is valid');
  });

  // -- Test 13: no unknown symbol kinds --
  await run('no unknown symbol kinds in index', async () => {
    await buildIndex(TEST_ROOT, __dirname);
    const index = await readIndex(TEST_ROOT);
    let anyUnknown = false;
    for (const key of Object.keys(index!.files)) {
      for (const s of index!.files[key].symbols as any[]) {
        if (s.kind === 'unknown') anyUnknown = true;
      }
    }
    assert(!anyUnknown, 'no unknown symbol kinds');
  });

  await run('symbol and block listings filter and paginate', async () => {
    const first = await callTool('symbol_index_symbols', { kind: 'function', limit: 1 }, { cwd: TEST_ROOT });
    assert(first.error === undefined, `symbol listing failed: ${first.error?.message}`);
    const firstPayload = JSON.parse(first.result.content[0].text);
    assertEq(firstPayload.symbols.length, 1, 'symbol page size');
    assert(firstPayload.total >= 2, 'symbol listing has multiple functions');
    assertEq(firstPayload.nextOffset, 1, 'symbol next offset');
    const second = await callTool('symbol_index_symbols', { kind: 'function', limit: 1, offset: firstPayload.nextOffset }, { cwd: TEST_ROOT });
    assert(second.error === undefined, `second symbol page failed: ${second.error?.message}`);
    const secondPayload = JSON.parse(second.result.content[0].text);
    assertEq(secondPayload.symbols.length, 1, 'second symbol page size');
    assert(secondPayload.symbols[0].name !== firstPayload.symbols[0].name, 'pages contain different symbols');

    const filtered = await callTool('symbol_index_symbols', { file: 'pkg/math/math.go', kind: 'function', query: 'add' }, { cwd: TEST_ROOT });
    assert(filtered.error === undefined, `filtered symbol listing failed: ${filtered.error?.message}`);
    const filteredPayload = JSON.parse(filtered.result.content[0].text);
    assertEq(filteredPayload.total, 1, 'file, kind, and query filters combine');
    assertEq(filteredPayload.symbols[0].name, 'Add', 'query finds Add');
    assert(Array.isArray(filteredPayload.symbols[0].lineRange), 'symbol locations are returned');

    const blocks = await callTool('symbol_index_list_blocks', { file: 'pkg/math/math.go', limit: 1 }, { cwd: TEST_ROOT });
    assert(blocks.error === undefined, `block listing failed: ${blocks.error?.message}`);
    const blockPayload = JSON.parse(blocks.result.content[0].text);
    assertEq(blockPayload.blocks.length, 1, 'block page size');
    assert(blockPayload.total >= 2, 'block listing has multiple blocks');
    assertEq(blockPayload.nextOffset, 1, 'block next offset');
    const nextBlocks = await callTool('symbol_index_list_blocks', { file: 'pkg/math/math.go', limit: 1, offset: blockPayload.nextOffset }, { cwd: TEST_ROOT });
    assert(nextBlocks.error === undefined, `second block page failed: ${nextBlocks.error?.message}`);
    const nextPayload = JSON.parse(nextBlocks.result.content[0].text);
    assertEq(nextPayload.blocks.length, 1, 'second block page size');
    assert(nextPayload.blocks[0].lineRange !== blockPayload.blocks[0].lineRange, 'pages contain different blocks');

    const duplicates = await callTool('symbol_index_detect_duplicates', { limit: 1 }, { cwd: TEST_ROOT });
    assert(duplicates.error === undefined, `duplicate listing failed: ${duplicates.error?.message}`);
    const duplicateText = duplicates.result.content[0].text as string;
    const duplicatePayload = JSON.parse(duplicateText);
    assert(Array.isArray(duplicatePayload.duplicates), 'duplicate groups are returned');
    assertEq(duplicateText, JSON.stringify(duplicatePayload), 'duplicate output is compact JSON');
    for (const group of duplicatePayload.duplicates) {
      assert(Array.isArray(group), 'duplicate group contains locations');
      for (const location of group) {
        assert(typeof location === 'string' && !/^[a-f0-9]{64}$/.test(location), 'internal hashes are omitted');
      }
    }
  });

  // -- Test 14: TypeScript index via compiler API --
  await run('buildIndex produces valid TypeScript project index', async () => {
    await buildIndex(tsRoot, __dirname);
    const idxPath = path.join(tsRoot, INDEX_DIR, 'symbols.json');
    assert(await fs.access(idxPath).then(() => true), 'TS symbols.json should exist');
    const index = JSON.parse(await fs.readFile(idxPath, 'utf-8'));
    assertEq(index.version, 1, 'TS version');
    assertEq(index.languages, ['typescript-language-server'], 'TS language');
    assert(Object.keys(index.files).length > 0, 'TS files present');
  });

  // -- Test 15: TypeScript symbols extracted --
  await run('TypeScript symbols extracted from index.ts', async () => {
    const index = await readIndex(tsRoot);
    let syms: any[] = [];
    for (const file of Object.keys(index!.files)) {
      if (index!.files[file].symbols.some((s: any) => s.name === 'User')) {
        syms = index!.files[file].symbols;
        break;
      }
    }
    const names = syms.map((s: any) => s.name);
    assert(names.includes('User'), `TS symbols: ${JSON.stringify(names)}`);
    assert(names.includes('greet'), `TS symbols: ${JSON.stringify(names)}`);
    assert(names.includes('UserService'), `TS symbols: ${JSON.stringify(names)}`);
  });

  // -- Test 16: config-driven detection works --
  await run('config-driven language detection picks correct language', async () => {
    const goIndex = await readIndex(TEST_ROOT);
    const tsIndex = await readIndex(tsRoot);
    assertEq(goIndex!.languages, ['gopls'], 'Go detected via config');
    assertEq(tsIndex!.languages, ['typescript-language-server'], 'TS detected via config');
  });

  // -- Test 17: config file exists in extension directory --
  await run('config file exists in extension directory', async () => {
    const configPath = path.join(__dirname, 'pi-symbol-index.json');
    assert(await fs.access(configPath).then(() => true), 'pi-symbol-index.json exists');
    const config = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    assert(Object.keys(config.languages).length >= 5, 'config has at least 5 languages');
    assert('go' in config.languages, 'go config present');
    assertEq(config.languages.go.roots, ['go.mod'], 'go declares its nested module marker');
  });
  await run('Python uses the Pyright language server executable', testPythonLanguageServerConfig);

  // -- Test 18: per-file mtime tracking --
  await run('per-file mtime tracking', testPerFileMtime);
  await run('symbol name lookup matches Go receiver names', testSymbolNameMatches);
  await run('identifier column skips longer words and receivers', testFindIdentifierColumn);
  await run('symbol_index_build rejects a directory with no language markers', testBuildRejectsNoLanguage);
  await run('stale index refresh rejects when language markers were removed', testRefreshRejectsWhenMarkersGone);
  await run('TypeScript compiler resolver prefers the indexed project copy', testTypeScriptResolver);

  // -- Issue 31: the session cwd decides the root, not the process cwd --
  await run('tools index the project at the session cwd, not the process cwd', testSessionCwdWins);
  await run('a parent with one marked child narrows to that child', testNarrowToOnlyChild);
  await run('a parent with several marked children names the candidates', testAmbiguousParent);
  await run('the walk skips VCS, vendor and dependency trees', testWalkSkipsNoiseTrees);

  // -- Issue 31: a stalled or dying server can never hang the build --
  await run('nested members are indexed with their container', testNestedMembers);
  await run('package-level variables and constants get their mapped kind', testGoVarAndConstKinds);
  await run('TypeScript declarations get their mapped kind and container', () => testTypeScriptKinds(tsRoot));
  await run('a relative file argument resolves against the project root', testRelativeFileParam);
  await run('symbol_index_replace_block rewrites a block and rehashes it', testReplaceBlock);
  await run('a file argument outside the project root is refused', testFileOutsideRoot);
  await run('the file cap truncates the index and is remembered', testFileCap);

  await run('a server that never answers fails the build instead of hanging', testSilentServerTimesOut);
  await run('a server that stalls mid-build stops after the timeout limit', testStalledServerStops);
  await run('a server that exits mid-build rejects the pending request', testDyingServerRejects);
  await run('an aborted build stops promptly and writes no index', testAbortedBuild);

  // -- Tear down --
  await cleanup();

  // -- Summary --
  console.log();
  console.log(`== ${passed} passed, ${failed} failed ==`);
  if (failures.length > 0) {
    console.log();
    for (const f of failures) console.log(`  ✗ ${f}`);
  }
  if (failed > 0) {
    console.log('\nTests FAILED');
    process.exit(1);
  } else {
    console.log('\nAll tests passed');
  }
}

await main();

// Test 18: per-file mtime tracking
async function testPerFileMtime() {
  const testDir = await makeGoProject('mtime');
  try {
    await buildIndex(testDir, __dirname);
    const index = await readIndex(testDir);
    assert(index !== null, 'index exists');
    assert(Object.keys(index!.buildMtimes).length > 0, 'buildMtimes populated');
  } finally {
    await fs.rm(testDir, { recursive: true, force: true });
  }
}

// Test 19: Go methods are stored as "(*Recv).Name"; queries may use the bare name or "Recv.Name"
async function testSymbolNameMatches() {
  assert(symbolNameMatches('(*Calculator).Run', 'Run'), 'bare name matches method');
  assert(symbolNameMatches('(*Calculator).Run', 'Calculator.Run'), 'Recv.Name matches method');
  assert(symbolNameMatches('(*Calculator).Run', '(*Calculator).Run'), 'stored name matches itself');
  assert(symbolNameMatches('Run', 'Run'), 'plain function matches');
  assert(!symbolNameMatches('(*Calculator).Run', 'Calculator'), 'receiver alone does not match method');
  assert(!symbolNameMatches('(*Calculator).Run', 'Ru'), 'partial name does not match');
  assert(!symbolNameMatches('RunAll', 'Run'), 'longer name does not match');
  assert(!symbolNameMatches('(*Runner).Run', 'Calculator.Run'), 'other receiver does not match');
}

// Test 20: reference position must point at the identifier, not the start of the line
async function testFindIdentifierColumn() {
  assertEq(findIdentifierColumn('func (r *Runner) Run(x int) int {', 'Run'), 17, 'method name after receiver');
  assertEq(findIdentifierColumn('func Run() {', 'Run'), 5, 'plain function name');
  assertEq(findIdentifierColumn('func RunAll() {', 'Run'), -1, 'longer word is not a match');
  assertEq(findIdentifierColumn('func (r *Runner) Stop() {', 'Run'), -1, 'receiver prefix is not a match');
}

async function testPythonLanguageServerConfig() {
  const shipped = await loadConfig(__dirname);
  assertEq(shipped.languages.python.server, 'pyright-langserver', 'shipped Python server');
  assertEq(shipped.languages.python.args, ['--stdio'], 'shipped Python args');

  const fallbackDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_python_config_'));
  try {
    const fallback = await loadConfig(fallbackDir);
    assertEq(fallback.languages.python.server, 'pyright-langserver', 'fallback Python server');
    assertEq(fallback.languages.python.args, ['--stdio'], 'fallback Python args');
  } finally {
    await fs.rm(fallbackDir, { recursive: true, force: true });
  }
}

// Test 21: an explicit build of an unsupported directory must not report success
async function testBuildRejectsNoLanguage() {
  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_nolang_build_'));
  try {
    await fs.mkdir(path.join(emptyDir, 'src'), { recursive: true });
    const { error, result } = await callTool('symbol_index_build', { target: emptyDir });
    assert(error !== undefined, `symbol_index_build should reject, got: ${JSON.stringify(result?.content)}`);
    assert(/No supported language detected/.test(error.message), `clear message, got: ${error.message}`);
    assert(error.message.includes(emptyDir), `message names the directory, got: ${error.message}`);
    assert(!(error instanceof TypeError), `Error, not ${error.constructor.name}: ${error.message}`);
  } finally {
    await fs.rm(emptyDir, { recursive: true, force: true });
  }
}

// Test 22: refreshing an index whose project markers vanished must not dereference a null language config
async function testRefreshRejectsWhenMarkersGone() {
  const dir = await makeGoProject('nolang_refresh');
  try {
    await buildIndex(dir, __dirname);
    assert((await readIndex(dir)) !== null, 'index built while go.mod exists');

    // Make main.go newer than the index, then remove the only language marker. The existing index
    // keeps the root resolvable, so the failure has to come from the staleness check.
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(path.join(dir, 'main.go'), future, future);
    await fs.rm(path.join(dir, 'go.mod'));

    const { error } = await callTool('symbol_index_symbols', {}, { cwd: dir });
    assert(error !== undefined, 'symbol_index_symbols should reject when the markers are gone');
    assert(/No supported language detected/.test(error.message), `clear message, got: ${error.message}`);
    assert(!(error instanceof TypeError), `Error, not ${error.constructor.name}: ${error.message}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// The extension used to resolve the compiler with a bare directory specifier, which ESM rejects, so
// it always landed on its own typescript devDependency. A major bump there then changed indexing for
// every project. These cases pin the resolution order and the skip of a compiler without the legacy
// JS API.
async function testTypeScriptResolver() {
  const stamp = Date.now();
  const ownVersion = JSON.parse(
    await fs.readFile(path.join(__dirname, 'node_modules', 'typescript', 'package.json'), 'utf-8'),
  ).version as string;

  const writePkg = async (root: string, main: string) => {
    const pkgDir = path.join(root, 'node_modules', 'typescript');
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'consumer' }));
    await fs.writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'typescript', version: '0.0.0-fake', main }),
    );
    return pkgDir;
  };

  // 1. A project copy that exposes createProgram wins over the extension's own.
  const localRoot = path.join(os.tmpdir(), `sym_test_tsres_local_${stamp}`);
  const localPkg = await writePkg(localRoot, 'index.js');
  await fs.writeFile(path.join(localPkg, 'index.js'), 'module.exports = { createProgram: () => "project-local" };');
  const local = await loadTypeScriptModule(localRoot);
  assertEq(typeof local?.createProgram, 'function', 'project copy loaded');
  assertEq(local.createProgram(), 'project-local', 'project copy beats the extension copy');

  // 2. A project copy without the legacy JS API (typescript 7 ships a version shim) is skipped.
  const shimRoot = path.join(os.tmpdir(), `sym_test_tsres_shim_${stamp}`);
  const shimPkg = await writePkg(shimRoot, 'shim.js');
  await fs.writeFile(path.join(shimPkg, 'shim.js'), 'module.exports = { version: "7.0.0" };');
  const afterShim = await loadTypeScriptModule(shimRoot);
  assertEq(
    typeof afterShim?.createProgram,
    'function',
    'fallback compiler has createProgram: the extension copy must expose the legacy JS API, typescript 7 does not',
  );
  assertEq(afterShim.version, ownVersion, 'shim skipped, extension copy used');

  // 3. No project copy at all: the extension's own dependency is used.
  const bareRoot = path.join(os.tmpdir(), `sym_test_tsres_bare_${stamp}`);
  await fs.mkdir(bareRoot, { recursive: true });
  await fs.writeFile(path.join(bareRoot, 'package.json'), JSON.stringify({ name: 'bare' }));
  const bare = await loadTypeScriptModule(bareRoot);
  assertEq(typeof bare?.createProgram, 'function', 'extension copy loaded for a project without one');
  assertEq(bare.version, ownVersion, 'extension copy version matches its package.json');

  for (const dir of [localRoot, shimRoot, bareRoot]) await fs.rm(dir, { recursive: true, force: true });
}

// Issue 31: the session cwd is the project the tools work on, whatever the Pi process started in.
async function testSessionCwdWins() {
  const project = await makeGoProject('sessioncwd');
  const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_elsewhere_'));
  try {
    const { error, result } = await callTool('symbol_index_build', {}, { cwd: project });
    assert(error === undefined, `build from the session cwd failed: ${error?.message}`);
    const text = result.content[0].text as string;
    assert(text.includes(project), `result should name the project root: ${text}`);
    const index = await readIndex(project);
    assert(index !== null, `index written to ${project}`);
    assert(await fs.access(path.join(elsewhere, INDEX_DIR)).then(() => false, () => true), 'nothing written to the unrelated directory');
  } finally {
    await fs.rm(project, { recursive: true, force: true });
    await fs.rm(elsewhere, { recursive: true, force: true });
  }
}

// A parent holding exactly one marked project is the launch-directory case from the issue.
async function testNarrowToOnlyChild() {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_narrow_'));
  const child = path.join(parent, 'the-project');
  try {
    await fs.mkdir(child, { recursive: true });
    await fs.writeFile(path.join(child, 'go.mod'), 'module narrowed\n\ngo 1.21\n');
    await fs.writeFile(path.join(child, 'main.go'), 'package main\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n');

    const { error, result } = await callTool('symbol_index_build', {}, { cwd: parent });
    assert(error === undefined, `build from the parent failed: ${error?.message}`);
    const text = result.content[0].text as string;
    assert(text.includes(child), `result should name the resolved child: ${text}`);
    assert((await readIndex(child)) !== null, 'index written inside the child project');
    assert(
      await fs.access(path.join(parent, INDEX_DIR)).then(() => false, () => true),
      'no index written at the parent',
    );
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
}

async function testAmbiguousParent() {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_ambiguous_'));
  try {
    for (const name of ['alpha', 'beta']) {
      const dir = path.join(parent, name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'go.mod'), `module ${name}\n\ngo 1.21\n`);
      await fs.writeFile(path.join(dir, 'main.go'), `package ${name}\n\nfunc Run() {}\n`);
    }
    const { error, result } = await callTool('symbol_index_build', {}, { cwd: parent });
    assert(error !== undefined, `ambiguous parent should reject, got: ${JSON.stringify(result?.content)}`);
    assert(/contains 2 projects/.test(error.message), `names the count, got: ${error.message}`);
    assert(error.message.includes('alpha') && error.message.includes('beta'), `names both candidates, got: ${error.message}`);
    assert(/pass target/i.test(error.message), `tells the caller what to do, got: ${error.message}`);
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
}

async function testWalkSkipsNoiseTrees() {
  const dir = await makeGoProject('walkbounds');
  try {
    for (const ignored of ['.git', 'vendor', 'node_modules']) {
      await fs.mkdir(path.join(dir, ignored), { recursive: true });
      await fs.writeFile(path.join(dir, ignored, 'noise.go'), 'package noise\n\nfunc Noise() {}\n');
    }
    const report = await buildIndex(dir, __dirname);
    const index = await readIndex(dir);
    assert(index !== null, 'index exists');
    assertEq(Object.keys(index!.files), ['main.go'], 'only the project source is indexed');
    const skipped = report.skipped.map((entry) => entry.dir).sort();
    assertEq(skipped, ['.git', 'node_modules', 'vendor'], 'skipped directories are reported');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// A server that nests members under their parent must not lose them: the index is flat, so children
// are collected with the parent name as container.
async function testNestedMembers() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_nested_'));
  try {
    await fs.writeFile(path.join(dir, 'go.mod'), 'module nested\n\ngo 1.21\n');
    await fs.writeFile(
      path.join(dir, 'main.go'),
      'package nested\n\ntype Point struct {\n\tX int\n\tY int\n}\n\nfunc (p Point) Sum() int {\n\treturn p.X + p.Y\n}\n',
    );
    await buildIndex(dir, __dirname);
    const index = await readIndex(dir);
    assert(index !== null, 'index exists');
    const symbols = index!.files['main.go'].symbols;
    const byName = new Map(symbols.map((symbol) => [symbol.name, symbol]));
    assert(byName.has('Point'), `Point indexed: ${JSON.stringify([...byName.keys()])}`);
    const x = byName.get('X');
    assert(x !== undefined, `struct field X indexed: ${JSON.stringify([...byName.keys()])}`);
    assertEq(x!.kind, 'field', 'X is a field');
    assertEq(x!.container, 'Point', 'X carries its struct as container');
    const sum = byName.get('(Point).Sum');
    assert(sum !== undefined, `method indexed with its receiver: ${JSON.stringify([...byName.keys()])}`);
    assertEq(sum!.kind, 'method', 'Sum is a method');
    assert(symbolNameMatches('(Point).Sum', 'Sum'), 'the bare name still matches the method');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// SymbolKind names are Variable and Constant; the Go config spells them "var" and "const", which the
// lowercase lookup alone does not find.
async function testGoVarAndConstKinds() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_kinds_'));
  try {
    await fs.writeFile(path.join(dir, 'go.mod'), 'module kinds\n\ngo 1.21\n');
    await fs.writeFile(
      path.join(dir, 'main.go'),
      'package kinds\n\nvar GlobalCounter = 1\n\nconst Limit = 2\n\nfunc Touch() int {\n\treturn GlobalCounter + Limit\n}\n',
    );
    await buildIndex(dir, __dirname);
    const index = await readIndex(dir);
    assert(index !== null, 'index exists');
    const byName = new Map(index!.files['main.go'].symbols.map((symbol) => [symbol.name, symbol]));
    assertEq(byName.get('GlobalCounter')?.kind, 'variable', 'var maps to variable');
    assertEq(byName.get('Limit')?.kind, 'constant', 'const maps to constant');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// The TypeScript path used to look up SyntaxKind names in a map keyed by language terms, so every
// declaration came out as "unknown" and symbol_index_symbols filtered them all out.
async function testTypeScriptKinds(tsRoot: string) {
  const index = await readIndex(tsRoot);
  assert(index !== null, 'index exists');
  const symbols = Object.values(index!.files).flatMap((entry) => entry.symbols);
  const byName = new Map(symbols.map((symbol) => [symbol.name, symbol]));
  assertEq(byName.get('greet')?.kind, 'function', 'greet is a function');
  assertEq(byName.get('User')?.kind, 'interface', 'User is an interface');
  assertEq(byName.get('UserService')?.kind, 'class', 'UserService is a class');
  assertEq(byName.get('add')?.kind, 'method', 'UserService.add is a method');
  assertEq(byName.get('add')?.container, 'UserService', 'the method carries its class as container');
  assert(!symbols.some((symbol) => symbol.kind === 'unknown'), `no unknown kinds: ${JSON.stringify(symbols.filter((symbol) => symbol.kind === 'unknown').map((symbol) => symbol.name))}`);
}

// A session started in a parent directory narrows to the child; a relative file path is relative to
// that child, not to the session directory.
async function testRelativeFileParam() {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'sym_test_relfile_'));
  const child = path.join(parent, 'proj');
  try {
    await fs.mkdir(child, { recursive: true });
    await fs.writeFile(path.join(child, 'go.mod'), 'module relfile\n\ngo 1.21\n');
    await fs.writeFile(path.join(child, 'main.go'), 'package relfile\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n');

    const { error, result } = await callTool('symbol_index_info', { name: 'Add', file: 'main.go' }, { cwd: parent });
    assert(error === undefined, `lookup failed: ${error?.message}`);
    const payload = JSON.parse(result.content[0].text);
    assertEq(payload.projectRoot, child, 'narrowed root reported');
    assert(payload.symbols.length > 0, 'Add found through the relative file argument');
  } finally {
    await fs.rm(parent, { recursive: true, force: true });
  }
}

async function testReplaceBlock() {
  const dir = await makeGoProject('replace');
  try {
    const listed = await callTool('symbol_index_list_blocks', {}, { cwd: dir });
    assert(listed.error === undefined, `list_blocks failed: ${listed.error?.message}`);
    const blocks = JSON.parse(listed.result.content[0].text).blocks;
    const block = blocks.find((entry: any) => entry.file === 'main.go');
    assert(block !== undefined, `main.go has a block: ${JSON.stringify(blocks)}`);

    const newText = 'func Add(a, b int) int {\n\treturn a + b + 1\n}';
    const replaced = await callTool('symbol_index_replace_block', { file: 'main.go', shortId: block.shortId, newText }, { cwd: dir });
    assert(replaced.error === undefined, `replace_block failed: ${replaced.error?.message}`);

    const content = await fs.readFile(path.join(dir, 'main.go'), 'utf-8');
    assert(content.includes('a + b + 1'), `file rewritten: ${content}`);

    const index = await readIndex(dir);
    const updated = index!.blocks.find((entry) => entry.file === 'main.go');
    assert(updated !== undefined, 'block still indexed');
    assertEq(updated!.hash, sha256(newText + '\n'), 'block hash matches the new text');

    // The replacement rehashes the block, so the shortId from before no longer names anything.
    const stale = await callTool('symbol_index_replace_block', { file: 'main.go', shortId: block.shortId, newText }, { cwd: dir });
    assert(stale.error !== undefined, 'the old shortId must be refused after the file changed');
    assert(/not found/i.test(stale.error.message), `names the missing block, got: ${stale.error.message}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testFileOutsideRoot() {
  const dir = await makeGoProject('outsideroot');
  try {
    await buildIndex(dir, __dirname);
    const { error } = await callTool('symbol_index_info', { name: 'Add', file: '../../etc/hosts' }, { cwd: dir });
    assert(error !== undefined, 'a path outside the project must be refused');
    assert(/outside the project root/.test(error.message), `clear message, got: ${error.message}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// A truncated index must stay truncated on the next call instead of rebuilding every time.
async function testFileCap() {
  const dir = await makeGoProject('filecap');
  const config = JSON.parse(await fs.readFile(path.join(__dirname, 'pi-symbol-index.json'), 'utf-8'));
  try {
    for (const name of ['a', 'b', 'c']) {
      await fs.writeFile(path.join(dir, `${name}.go`), `package main\n\nfunc ${name.toUpperCase()}() {}\n`);
    }
    config.limits = { ...config.limits, maxFiles: 2 };
    const project = await detectProject(dir, config);
    assert(project !== null, 'project detected');

    const report = await ensureIndex(project!, undefined, { config });
    assert(report !== null, 'first call builds');
    assertEq(report!.truncated, true, 'cap reported');
    assertEq(Object.keys((await readIndex(dir))!.files).length, 2, 'cap respected');

    const again = await ensureIndex(project!, undefined, { config });
    assertEq(again, null, 'a truncated index is not rebuilt on every call');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testSilentServerTimesOut() {
  const { extensionDir, pidFile } = await makeStubServer('silent');
  const project = await makeStubProject(1);
  try {
    const started = Date.now();
    let error: any;
    try {
      await buildIndex(project, extensionDir);
    } catch (thrown) {
      error = thrown;
    }
    const elapsed = Date.now() - started;
    assert(error !== undefined, 'a server that never answers must fail the build');
    assert(/initialize/i.test(error.message), `names the handshake, got: ${error.message}`);
    assert(elapsed < 5000, `build returned in ${elapsed} ms, expected under 5000`);
    assert(
      await fs.access(path.join(project, INDEX_DIR)).then(() => false, () => true),
      'no index written when the server never answered',
    );

    const pid = await readPid(pidFile);
    assert(pid !== undefined, 'stub server started');
    assert(await processIsGone(pid!), 'the stalled server process was killed');
  } finally {
    await fs.rm(project, { recursive: true, force: true });
    await fs.rm(extensionDir, { recursive: true, force: true });
  }
}

async function testStalledServerStops() {
  const { extensionDir } = await makeStubServer('silent-after-init');
  const project = await makeStubProject(20);
  try {
    const started = Date.now();
    let error: any;
    try {
      await buildIndex(project, extensionDir);
    } catch (thrown) {
      error = thrown;
    }
    const elapsed = Date.now() - started;
    assert(error !== undefined, 'a stalled server must fail the build');
    assert(elapsed < 5000, `build returned in ${elapsed} ms, expected under 5000 for 20 files`);
    assert(/timed out|No symbols/i.test(error.message), `names the timeout, got: ${error.message}`);
  } finally {
    await fs.rm(project, { recursive: true, force: true });
    await fs.rm(extensionDir, { recursive: true, force: true });
  }
}

async function testDyingServerRejects() {
  const { extensionDir } = await makeStubServer('die-after-init');
  const project = await makeStubProject(5);
  try {
    const started = Date.now();
    let error: any;
    try {
      await buildIndex(project, extensionDir);
    } catch (thrown) {
      error = thrown;
    }
    const elapsed = Date.now() - started;
    assert(error !== undefined, 'a server that exits must fail the build');
    assert(/exited/i.test(error.message), `names the exit, got: ${error.message}`);
    assert(elapsed < 3000, `build returned in ${elapsed} ms, expected well under 3000`);
  } finally {
    await fs.rm(project, { recursive: true, force: true });
    await fs.rm(extensionDir, { recursive: true, force: true });
  }
}

async function testAbortedBuild() {
  const { extensionDir, pidFile } = await makeStubServer('silent-after-init');
  const project = await makeStubProject(20);
  const controller = new AbortController();
  try {
    setTimeout(() => controller.abort(), 120);
    const started = Date.now();
    let error: any;
    try {
      await buildIndex(project, extensionDir, undefined, { signal: controller.signal });
    } catch (thrown) {
      error = thrown;
    }
    const elapsed = Date.now() - started;
    assert(error !== undefined, 'an aborted build must reject');
    assert(error instanceof AbortedError, `abort error, got: ${error?.constructor?.name} ${error?.message}`);
    assert(elapsed < 3000, `build returned in ${elapsed} ms, expected under 3000`);
    assert(
      await fs.access(path.join(project, INDEX_DIR)).then(() => false, () => true),
      'no index written for an aborted build',
    );
    const pid = await readPid(pidFile);
    assert(pid !== undefined, 'stub server started');
    assert(await processIsGone(pid!), 'the server of an aborted build was killed');
  } finally {
    await fs.rm(project, { recursive: true, force: true });
    await fs.rm(extensionDir, { recursive: true, force: true });
  }
}
