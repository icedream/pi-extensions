// LSP transport for pi-symbol-index.
//
// vscode-jsonrpc's sendRequest never rejects on its own: a server that is still loading, or one that
// died without sending an error, leaves the promise pending forever. Every request here races the
// JSON-RPC promise against a timeout, the session deadline, the caller's abort signal and process
// death, so no code path above this module can wait unbounded.

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { StreamMessageReader, StreamMessageWriter, createMessageConnection } from "vscode-jsonrpc/node";
import type { MessageConnection } from "vscode-jsonrpc";
import type { Limits } from "./config.ts";

/** Raised when the caller's abort signal fired. Never written to an index. */
export class AbortedError extends Error {
  constructor(what: string) {
    super(`${what} was cancelled.`);
    this.name = "AbortedError";
  }
}

/** Raised when a build or enrichment exceeded its wall-clock budget. */
export class BudgetExceededError extends Error {
  constructor(what: string, budgetMs: number) {
    super(`${what} exceeded its ${budgetMs} ms budget.`);
    this.name = "BudgetExceededError";
  }
}

/** Raised when the language server could not be started, or stopped answering. */
export class LspFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LspFailureError";
  }
}

/** A point in time after which no further work is allowed. */
export class Deadline {
  readonly budgetMs: number;
  private readonly at: number;

  constructor(budgetMs: number) {
    this.budgetMs = budgetMs;
    this.at = Date.now() + budgetMs;
  }
  get remaining(): number {
    return this.at - Date.now();
  }
  get expired(): boolean {
    return this.remaining <= 0;
  }
}

export function throwIfAborted(signal: AbortSignal | undefined, what: string): void {
  if (signal?.aborted) throw new AbortedError(what);
}

export function throwIfExpired(deadline: Deadline, what: string): void {
  if (deadline.expired) throw new BudgetExceededError(what, deadline.budgetMs);
}

/** Smallest of the caller's per-request limit and what is left of the session budget. */
function requestBudget(limits: Limits, deadline: Deadline): number {
  return Math.min(limits.requestTimeoutMs, deadline.remaining);
}

export function fileUri(absolutePath: string): string {
  return pathToFileURL(absolutePath).href;
}

export function uriToPath(uri: string): string {
  try {
    return fileURLToPath(uri);
  } catch {
    return uri.replace(/^file:\/\//, "");
  }
}

export interface LspSessionOptions {
  serverPath: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  limits: Limits;
  deadline: Deadline;
  signal?: AbortSignal;
  /** Stderr is captured for error messages, and forwarded to the console when set. */
  logStderr?: boolean;
}

/**
 * One language server process and its JSON-RPC connection.
 *
 * `request()` is the only way to talk to it, and it always settles: either with the server's answer
 * or with an error naming why it did not arrive.
 */
export class LspSession {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;
  private readonly opts: LspSessionOptions;
  private closed = false;
  private failure: string | undefined;
  private consecutiveTimeouts = 0;
  private stderrTail: string[] = [];
  private exitWaiters = new Set<() => void>();

  private constructor(proc: ChildProcessWithoutNullStreams, connection: MessageConnection, opts: LspSessionOptions) {
    this.proc = proc;
    this.connection = connection;
    this.opts = opts;
  }

  static async open(opts: LspSessionOptions): Promise<LspSession> {
    throwIfAborted(opts.signal, "Starting the language server");
    throwIfExpired(opts.deadline, "Starting the language server");

    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(opts.serverPath, opts.args, {
        env: { ...process.env, ...opts.env },
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error: any) {
      throw new LspFailureError(`Could not start ${opts.serverPath}: ${error?.message ?? error}`);
    }

    const session = new LspSession(
      proc,
      createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin)),
      opts,
    );
    session.wire();

    try {
      await session.request("initialize", {
        processId: null,
        rootUri: fileUri(opts.cwd),
        capabilities: {
          textDocument: {
            // Without hierarchical support a server answers documentSymbol with SymbolInformation,
            // which carries no selectionRange, so the identifier position has to be guessed.
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            references: {},
            callHierarchy: {},
          },
          workspace: { symbol: {} },
        },
      }, { timeoutMs: opts.limits.initializeTimeoutMs, phase: "initialize" });
      session.notify("initialized", {});
    } catch (error) {
      await session.close();
      throw error instanceof LspFailureError || error instanceof AbortedError || error instanceof BudgetExceededError
        ? error
        : new LspFailureError(`${path.basename(opts.serverPath)} did not initialise: ${(error as Error).message}${session.stderrSuffix()}`);
    }
    return session;
  }

  /** Last lines the server wrote to stderr, for error messages. */
  stderrSuffix(): string {
    return this.stderrTail.length > 0 ? ` (stderr: ${this.stderrTail.slice(-3).join(" | ")})` : "";
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private wire(): void {
    this.connection.listen();

    // EPIPE on a dead child is otherwise an uncaught exception that takes the Pi process down.
    this.proc.stdin.on("error", () => {});
    this.proc.stdout.on("error", () => {});
    this.proc.stderr.on("error", () => {});

    this.proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (!text) return;
      for (const line of text.split("\n")) {
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
      if (this.opts.logStderr) console.error(`[${path.basename(this.opts.serverPath)}] ${text}`);
    });

    this.proc.on("error", (error) => {
      this.fail(`the server process failed: ${error.message}`);
    });
    this.proc.on("exit", (code, signal) => {
      this.fail(`the server exited (code ${code ?? "null"}, signal ${signal ?? "none"})${this.stderrSuffix()}`);
    });

    this.connection.onNotification("window/showMessage", () => {});
    this.connection.onNotification("window/logMessage", () => {});
    this.connection.onNotification("textDocument/publishDiagnostics", () => {});
    this.connection.onClose(() => {
      if (this.closed) return;
      // The stdio streams can close a moment before the child is reaped, and the exit reason is the
      // one worth reporting, so let the exit handler go first.
      setTimeout(() => this.fail(this.failureReason("the JSON-RPC connection closed")), 25);
    });
  }

  /** The most informative reason available: an exit code beats a generic stream close. */
  private failureReason(fallback: string): string {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      return `the server exited (code ${this.proc.exitCode ?? "null"}, signal ${this.proc.signalCode ?? "none"})${this.stderrSuffix()}`;
    }
    return fallback;
  }

  /** Marks the session unusable and kills the process. Later requests fail fast with `reason`. */
  fail(reason: string): void {
    if (this.closed) return;
    this.failure = reason;
    this.closed = true;
    for (const waiter of this.exitWaiters) waiter();
    this.exitWaiters.clear();
    try { this.proc.kill("SIGKILL"); } catch {}
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    try { this.connection.sendNotification(method, params); } catch {}
  }

  /**
   * Sends one request and always settles.
   *
   * On timeout the request is abandoned rather than killing the session: one slow file should not
   * cost the whole build. `maxConsecutiveTimeouts` in a row is treated as a wedged server. Deadline
   * expiry, abort and process death end the session, because after those the connection state is
   * unknown.
   */
  async request<T>(method: string, params: unknown): Promise<T>;
  async request<T>(method: string, params: unknown, override: { timeoutMs: number; phase: string }): Promise<T>;
  async request<T>(method: string, params: unknown, override?: { timeoutMs: number; phase?: string }): Promise<T> {
    const phase = override?.phase ?? method;
    if (this.closed) throw new LspFailureError(this.failure ?? "the language server is no longer running");
    throwIfAborted(this.opts.signal, phase);
    throwIfExpired(this.opts.deadline, phase);

    const timeoutMs = override ? Math.min(override.timeoutMs, this.opts.deadline.remaining) : requestBudget(this.opts.limits, this.opts.deadline);
    if (timeoutMs <= 0) throw new BudgetExceededError(phase, this.opts.deadline.budgetMs);

    const pending = this.connection.sendRequest(method, params) as Promise<T>;

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let onDeath: (() => void) | undefined;
    let abandoned = false;

    // The sender owns the promise; an abandoned request that later rejects must not surface as an
    // unhandled rejection.
    pending.catch(() => {});

    const death = new Promise<never>((_, reject) => {
      onDeath = () => reject(new LspFailureError(this.failure ?? "the language server stopped"));
      if (this.closed) onDeath();
      else this.exitWaiters.add(onDeath);
    });

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abandoned = true;
        reject(new LspFailureError(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });

    const aborted = new Promise<never>((_, reject) => {
      if (!this.opts.signal) return;
      onAbort = () => reject(new AbortedError(phase));
      if (this.opts.signal.aborted) onAbort();
      else this.opts.signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      const result = await Promise.race([pending, death, timeout, aborted]);
      this.consecutiveTimeouts = 0;
      return result;
    } catch (error) {
      if (error instanceof AbortedError || error instanceof BudgetExceededError) {
        this.fail(error.message);
      } else if (abandoned) {
        this.consecutiveTimeouts++;
        if (this.consecutiveTimeouts >= this.opts.limits.maxConsecutiveTimeouts) {
          this.fail(`${method} timed out ${this.consecutiveTimeouts} times in a row`);
        }
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && this.opts.signal) this.opts.signal.removeEventListener("abort", onAbort);
      if (onDeath) this.exitWaiters.delete(onDeath);
    }
  }

  /** Best-effort clean shutdown, then SIGTERM, then SIGKILL. Always resolves. */
  async close(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      this.closed = true;
      this.destroyStreams();
      return;
    }
    if (!this.closed) {
      const shutdownBudget = Math.min(500, Math.max(50, this.opts.deadline.remaining));
      try {
        await this.request("shutdown", null, { timeoutMs: shutdownBudget, phase: "shutdown" });
      } catch {}
      this.notify("exit", null);
    }

    const exited = this.waitForExit(500);
    try { this.proc.kill("SIGTERM"); } catch {}
    if (!(await exited)) {
      try { this.proc.kill("SIGKILL"); } catch {}
      await this.waitForExit(500);
    }
    this.closed = true;
    this.destroyStreams();
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.proc.off("exit", done);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.proc.off("exit", done);
        resolve(false);
      }, ms);
      this.proc.once("exit", done);
    });
  }

  private destroyStreams(): void {
    for (const stream of [this.proc.stdin, this.proc.stdout, this.proc.stderr]) {
      try { stream?.destroy(); } catch {}
    }
    try { this.connection.dispose(); } catch {}
  }
}

/** Resolves a server binary from the workspace bin directory, then from PATH. */
export async function findServer(serverName: string, workspaceFolder: string): Promise<string | null> {
  const isExecutable = async (candidate: string): Promise<boolean> => {
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) return false;
      await fs.access(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  // An absolute path is a direct instruction; a test stub and a wrapper script both arrive this way.
  if (path.isAbsolute(serverName)) return (await isExecutable(serverName)) ? serverName : null;

  const localBin = path.join(workspaceFolder, "node_modules", ".bin", serverName);
  for (const candidate of [localBin, `${localBin}.cmd`]) {
    if (await isExecutable(candidate)) return candidate;
  }

  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const candidate of [path.join(dir, serverName), path.join(dir, `${serverName}.cmd`), path.join(dir, `${serverName}.exe`)]) {
      if (await isExecutable(candidate)) return candidate;
    }
  }
  return null;
}
