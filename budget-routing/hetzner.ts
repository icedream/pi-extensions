/**
 * Lists the inference tokens of a Hetzner Cloud project, which carry month-to-date usage and the
 * monthly cap. The host is fixed: the project API token is never sent anywhere else, and it is never
 * logged or written to a config file. The inference key itself is not sent at all.
 */
import { execSync } from "node:child_process";
import { DEFAULT_HETZNER, parseHetznerPage, type HetznerConfig } from "./budget.ts";

const ENDPOINT = "https://api.hetzner.cloud/v1/inference_tokens";
const TIMEOUT_MS = 10_000;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;

/** Every inference token in the project the API token belongs to, as raw objects, following pagination. */
export async function fetchHetznerTokens(projectToken: string): Promise<unknown[]> {
	const out: unknown[] = [];
	let page = 1;
	for (let n = 0; n < MAX_PAGES; n++) {
		let res: Response;
		try {
			res = await fetch(`${ENDPOINT}?page=${page}&per_page=${PAGE_SIZE}`, {
				headers: { authorization: `Bearer ${projectToken}`, accept: "application/json" },
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch (err) {
			throw new Error(`hetzner fetch failed: ${(err as Error).message}`);
		}
		if (res.status === 401 || res.status === 403) {
			throw new Error(`hetzner fetch rejected the project API token (HTTP ${res.status}): it must be a valid Cloud project API token with read access`);
		}
		if (!res.ok) throw new Error(`hetzner fetch failed: HTTP ${res.status}`);

		let body: unknown;
		try {
			body = await res.json();
		} catch {
			throw new Error("hetzner fetch returned invalid JSON");
		}
		const parsed = parseHetznerPage(body);
		out.push(...parsed.tokens);
		if (parsed.nextPage === undefined || parsed.nextPage <= page) return out;
		page = parsed.nextPage;
	}
	throw new Error(`hetzner fetch stopped after ${MAX_PAGES} pages`);
}

/** One of: a usable token, a fail-open miss (this machine never configured the token), or an unreadable source. */
export type ProjectToken = { ok: true; token: string } | { ok: false; failOpen?: true; why: string };

/**
 * Resolves the project API token out of the entry's config. `projectToken` uses the value syntax
 * models.json documents for apiKey: `!command` runs through the shell and uses stdout, `$VAR` and
 * `${VAR}` interpolate the environment, `$$` and `$!` escape literals. `projectTokenEnv` is the
 * plain form: an unset default variable fails open, an explicitly configured source that yields
 * nothing is an unreadable figure.
 */
export function resolveProjectToken(cfg: HetznerConfig): ProjectToken {
	if (cfg.projectToken !== undefined) {
		if (cfg.projectToken.startsWith("!")) return runTokenCommand(cfg.projectToken.slice(1));
		return resolveTokenTemplate(cfg.projectToken);
	}
	const name = cfg.projectTokenEnv;
	const token = process.env[name];
	if (token) return { ok: true, token };
	const why = `${name} is not set`;
	if (name === DEFAULT_HETZNER.projectTokenEnv) return { ok: false, failOpen: true, why };
	return { ok: false, why };
}

/** `$VAR` and `${VAR}` interpolate the environment, `$$` and `$!` escape, anything else is literal. */
function resolveTokenTemplate(spec: string): ProjectToken {
	let out = "";
	let i = 0;
	while (i < spec.length) {
		const at = spec.indexOf("$", i);
		if (at < 0) {
			out += spec.slice(i);
			break;
		}
		out += spec.slice(i, at);
		const next = spec[at + 1];
		if (next === "$" || next === "!") {
			out += next;
			i = at + 2;
			continue;
		}
		if (next === "{") {
			const end = spec.indexOf("}", at + 2);
			if (end < 0) {
				out += "$";
				i = at + 1;
				continue;
			}
			const name = spec.slice(at + 2, end);
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
				out += spec.slice(at, end + 1);
				i = end + 1;
				continue;
			}
			const value = process.env[name];
			if (value === undefined) return { ok: false, why: `${name} in the hetzner projectToken is not set` };
			out += value;
			i = end + 1;
			continue;
		}
		const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(spec.slice(at + 1))?.[0];
		if (name) {
			const value = process.env[name];
			if (value === undefined) return { ok: false, why: `${name} in the hetzner projectToken is not set` };
			out += value;
			i = at + 1 + name.length;
			continue;
		}
		out += "$";
		i = at + 1;
	}
	const token = out.trim();
	if (!token) return { ok: false, why: "the hetzner projectToken resolved to nothing" };
	return { ok: true, token };
}

function runTokenCommand(command: string): ProjectToken {
	try {
		// sh is what a config-run command can rely on. stderr is dropped, never logged: a failing
		// credential command must not leak into a notification, and the exit code names the failure.
		const res = execSync(command, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
		const token = res.trim();
		if (!token) return { ok: false, why: "the hetzner projectToken command produced no output" };
		return { ok: true, token };
	} catch (err) {
		const status = (err as { status?: number }).status;
		return { ok: false, why: `the hetzner projectToken command failed${typeof status === "number" ? ` (exit ${status})` : ""}` };
	}
}
