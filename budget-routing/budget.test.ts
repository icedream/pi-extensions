// Unit tests for budget-routing. Run from budget-routing/: node --test budget.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { utimes } from "node:fs/promises";
import {
	advisorySection,
	advisoryStates,
	advisoryUpdate,
	applyDivert,
	attributeRefusal,
	ATTRIBUTED_REFUSAL_TTL_MS,
	balanceLiveFigure,
	billingFor,
	buildRoutes,
	costTable,
	DEFAULT_SEAT,
	DEFAULT_THRESHOLDS,
	effectiveCapUsd,
	figureUsable,
	billsExternally,
	hetznerLiveFigure,
	parseAdvisoryStates,
	parseHetznerPage,
	pickHetznerToken,
	formatCost,
	localConfigPath,
	loadConfig,
	mergeConfigRaw,
	menuModelRefs,
	monthSpend,
	monthSpendAll,
	monthStartMs,
	parseAgentOverrideModels,
	parseBalanceFigure,
	parseConfig,
	parseQuotaUsage,
	parseSeatFigure,
	preSwitchCompactionStep,
	providerForModelRef,
	providerStatus,
	registeredProviders,
	registeredRefs,
	seatLiveFigure,
	rejectReason,
	requestedProviders,
	classifyExhaustion,
	exhaustionActive,
	formatTokens,
	spendByWindow,
	spendSince,
	statusLabel,
	tierFor,
	trackedProviders,
	usageProject,
	usageReport,
	usageSince,
	windowLabel,
	type ProviderStatus,
	type Tier,
} from "./budget.ts";
import { pickGitHubToken } from "./credential.ts";

const line = (provider: string, role: string, timestamp: number, cost: number) =>
	JSON.stringify({ type: "message", message: { role, provider, timestamp, usage: { cost: { total: cost } } } });

// A full usage record, the shape Pi writes for every assistant message.
const usageLine = (provider: string, model: string, timestamp: number, u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number }) =>
	JSON.stringify({
		type: "message",
		message: { role: "assistant", provider, model, timestamp, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...u, cost: { total: u.cost ?? 0 } } },
	});

async function tmpSessions(): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), "budget-routing-test-"));
}

test("monthStartMs is local midnight on the first of the month", () => {
	const now = new Date(2026, 9, 15, 13, 30); // 15 Oct 2026, local
	assert.equal(monthStartMs(now), new Date(2026, 9, 1).getTime());
});

test("spendSince sums only in-window assistant messages from the given provider", async () => {
	const dir = await tmpSessions();
	const since = monthStartMs();
	const now = Date.now();
	const lastMonth = since - 86_400_000;

	await fs.mkdir(path.join(dir, "proj"));
	await fs.writeFile(
		path.join(dir, "proj", "current.jsonl"),
		[
			line("github-copilot", "assistant", now, 2.5),
			line("github-copilot", "user", now, 99), // user message: ignored
			line("google", "assistant", now, 9), // other provider: ignored
			line("github-copilot", "assistant", now, 1.25),
			'{"role":"assistant" broken', // invalid JSON: skipped
			line("github-copilot", "assistant", lastMonth, 40), // previous month: ignored
		].join("\n"),
	);
	// A file untouched since before the window must be skipped entirely.
	const old = path.join(dir, "proj", "stale.jsonl");
	await fs.writeFile(old, line("github-copilot", "assistant", now, 500));
	const longAgo = new Date(since - 10 * 86_400_000);
	await utimes(old, longAgo, longAgo);

	assert.equal(await spendSince(dir, "github-copilot", since), 3.75);
});

test("spendSince skips subagent transcripts that duplicate child sessions", async () => {
	const dir = await tmpSessions();
	const now = Date.now();
	await fs.mkdir(path.join(dir, "proj", "run-0"), { recursive: true });
	await fs.mkdir(path.join(dir, "subagent-artifacts"));
	// The same child message appears in the child session and in its transcript.
	await fs.writeFile(path.join(dir, "proj", "run-0", "session.jsonl"), line("github-copilot", "assistant", now, 2));
	await fs.writeFile(path.join(dir, "subagent-artifacts", "x_transcript.jsonl"), line("github-copilot", "assistant", now, 2));
	assert.equal(await spendSince(dir, "github-copilot", monthStartMs()), 2);
});

test("spendSince returns 0 for a missing sessions directory", async () => {
	assert.equal(await spendSince(path.join(os.tmpdir(), "does-not-exist-budget"), "github-copilot", 0), 0);
});

test("usageSince breaks one provider down by model, largest cost first", async () => {
	const dir = await tmpSessions();
	const now = Date.now();
	const since = now - 3_600_000;
	await fs.mkdir(path.join(dir, "proj"));
	await fs.writeFile(
		path.join(dir, "proj", "s.jsonl"),
		[
			usageLine("anthropic", "claude-haiku-5-5", now, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: 0.5 }),
			usageLine("anthropic", "claude-sonnet-5-5", now, { input: 100, output: 200, cacheRead: 300, cacheWrite: 400, cost: 2.5 }),
			usageLine("anthropic", "claude-haiku-5-5", now, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.25 }),
			usageLine("mistral", "magistral-medium-latest", now, { input: 5, output: 6, cost: 9 }), // other provider: ignored
			usageLine("anthropic", "claude-haiku-5-5", since - 1000, { input: 999, cost: 99 }), // before the window: ignored
		].join("\n") + "\n",
	);
	const rows = await usageSince(dir, "anthropic", since);
	assert.deepEqual(rows.map((r) => r.model), ["claude-sonnet-5-5", "claude-haiku-5-5"]);
	assert.deepEqual(rows[0], { model: "claude-sonnet-5-5", messages: 1, input: 100, output: 200, cacheRead: 300, cacheWrite: 400, cost: 2.5 });
	assert.deepEqual(rows[1], { model: "claude-haiku-5-5", messages: 2, input: 11, output: 22, cacheRead: 33, cacheWrite: 44, cost: 0.75 });
});

test("usageSince returns nothing for a provider with no logged messages", async () => {
	const dir = await tmpSessions();
	assert.deepEqual(await usageSince(dir, "anthropic", 0), []);
	assert.deepEqual(await usageSince(path.join(os.tmpdir(), "does-not-exist-usage"), "anthropic", 0), []);
});

test("formatTokens keeps the report columns narrow", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(812), "812");
	assert.equal(formatTokens(14_400), "14k");
	assert.equal(formatTokens(2_440_000), "2.4M");
	assert.equal(formatTokens(3_500_000_000), "3.5B");
});

test("windowLabel names the zone the window starts in", () => {
	assert.equal(windowLabel(Date.UTC(2026, 10, 1), "utc"), "since 2026-11-01 00:00 UTC");
	assert.equal(windowLabel(new Date(2026, 10, 1).getTime(), "local"), "since 2026-11-01 00:00 local");
});

test("usageReport shows the cap state, the per-model table, and a total row", () => {
	const rows = [
		{ model: "claude-sonnet-5-5", messages: 2, input: 100, output: 200, cacheRead: 300, cacheWrite: 400, cost: 2.5 },
		{ model: "claude-haiku-5-5", messages: 1, input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: 0.5 },
	];
	const status: ProviderStatus = {
		provider: "anthropic",
		billing: "metered",
		capUsd: 60,
		spend: 3,
		pct: 5,
		tier: "ok",
		source: "meter",
		observationIgnored: false,
	};
	const out = usageReport("anthropic", rows, "since 2026-11-01 00:00 UTC", status);
	assert.match(out, /^anthropic: metered, cap \$60\.00, 5% used, spent \$3\.00 \(meter\), since 2026-11-01 00:00 UTC/);
	assert.match(out, /model +msgs +input +output +cache r +cache w +cost/);
	assert.match(out, /claude-sonnet-5-5 +2 +100 +200 +300 +400 +\$2\.50/);
	assert.match(out, /total +3 +110 +220 +330 +440 +\$3\.00/);
	// A meter figure already is the logged total, so there is nothing to reconcile.
	assert.ok(!/logged by pi/.test(out));
});

test("usageReport explains why a fetched figure and the logged total differ", () => {
	const rows = [{ model: "claude-sonnet-5.5", messages: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1.5 }];
	const status: ProviderStatus = {
		provider: "github-copilot",
		billing: "credits",
		capUsd: 150,
		spend: 136.5,
		pct: 91,
		tier: "warn",
		source: "live",
		observationIgnored: false,
	};
	const out = usageReport("github-copilot", rows, "since 2026-11-01 00:00 local", status);
	assert.match(out, /spent \$136\.50 \(live\)/);
	assert.match(out, /logged by pi: \$1\.50/);
});

test("usageReport handles an untracked provider and an empty window", () => {
	const rows = [{ model: "qwen3.8-flash-next-iq3_s", messages: 4, input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, cost: 0 }];
	const untracked = usageReport("strata", rows, "since 2026-11-01 00:00 local");
	assert.match(untracked, /^strata: not in budget-routing\.json, usage only, logged \$0\.00/);
	assert.match(untracked, /qwen3\.8-flash-next-iq3_s +4 +1k +500 +0 +0 +\$0\.00/);

	const empty = usageReport("freellmapi", [], "since 2026-11-01 00:00 local");
	assert.match(empty, /no assistant messages logged for this window/);
});

test("tierFor maps fractions to tiers at the threshold boundaries", () => {
	const t = DEFAULT_THRESHOLDS;
	assert.equal(tierFor(0.69, t), "ok");
	assert.equal(tierFor(0.7, t), "nudge");
	assert.equal(tierFor(0.8, t), "warn");
	assert.equal(tierFor(0.95, t), "prepare");
	assert.equal(tierFor(0.999, t), "prepare");
	assert.equal(tierFor(1, t), "divert");
	assert.equal(tierFor(1.2, t), "divert");
});

const COPILOT = "github-copilot";
const LOCAL = "llama-server=http://icedream-homepc:11180/qwen3.8-27b";

// Registry fixture for divert tests: provider names with and without slashes, ids with colons.
const LOCAL_REF = "icedream-homepc/strata/qwen3.8-flash-next-iq3_s";
const REGISTRY = [
	{ provider: COPILOT, id: "claude-sonnet-5.5" },
	{ provider: "freellmapi", id: "auto" },
	{ provider: "freellmapi", id: "openai/gpt-oss-120b:free" },
	{ provider: "hetzner", id: "Aleph-Alpha/Kolibri-1" },
	{ provider: "kubeai", id: "claude-sonnet-5.5" },
	{ provider: "icedream-homepc/strata", id: "qwen3.8-flash-next-iq3_s" },
];

const st = (tier: Tier, provider = COPILOT, capUsd = 150): ProviderStatus => ({
	provider,
	billing: "credits",
	capUsd,
	spend: 0,
	tier,
	source: "meter",
	observationIgnored: false,
});

// Simulate one crossing: each agent_end feeds its returned flag back in, exactly like index.ts,
// and each provider keeps its own flag.
function crossing(steps: Array<[Tier | undefined, string | undefined]>): boolean[] {
	const flags = new Map<string, boolean>();
	const compact: boolean[] = [];
	for (const [tier, sessionProvider] of steps) {
		const mine = tier !== undefined && sessionProvider === COPILOT ? st(tier) : undefined;
		const step = preSwitchCompactionStep(mine, flags.get(sessionProvider ?? "") ?? false);
		if (step.compacted) flags.set(sessionProvider ?? "", true);
		else flags.delete(sessionProvider ?? "");
		compact.push(step.compact);
	}
	return compact;
}

test("preSwitchCompactionStep compacts only at prepare/divert for the provider being spent", () => {
	assert.deepEqual(preSwitchCompactionStep(st("prepare"), false), { compact: true, compacted: true });
	assert.deepEqual(preSwitchCompactionStep(st("divert"), false), { compact: true, compacted: true });
	for (const tier of ["ok", "nudge", "warn"] as const) {
		assert.deepEqual(preSwitchCompactionStep(st(tier), false), { compact: false, compacted: false });
	}
	// A session on a provider that is not tracked at all neither compacts nor consumes the flag.
	assert.deepEqual(preSwitchCompactionStep(undefined, false), { compact: false, compacted: false });
	assert.deepEqual(preSwitchCompactionStep(undefined, true), { compact: false, compacted: true });
});

test("preSwitchCompactionStep skips an untracked session model without consuming the once-per-crossing flag", () => {
	assert.deepEqual(preSwitchCompactionStep(undefined, false), { compact: false, compacted: false });
	assert.deepEqual(preSwitchCompactionStep(undefined, true), { compact: false, compacted: true });
});

test("a local-model agent_end does not block a later Copilot compaction in the same crossing", () => {
	assert.deepEqual(crossing([["prepare", LOCAL], ["prepare", COPILOT], ["prepare", COPILOT]]), [false, true, false]);
});

test("dropping below prepare resets the flag so the next crossing compacts again", () => {
	assert.deepEqual(crossing([["prepare", COPILOT], ["warn", COPILOT], ["prepare", COPILOT]]), [true, false, true]);
});

test("divert does not compact again after prepare already compacted in the same crossing", () => {
	assert.deepEqual(crossing([["prepare", COPILOT], ["divert", COPILOT]]), [true, false]);
});

test("an over-cap provider elsewhere does not compact a session spending a healthy one", () => {
	const anthropic = st("ok", "anthropic", 60);
	assert.deepEqual(preSwitchCompactionStep(anthropic, false), { compact: false, compacted: false });
});

test("each provider gets its own once-per-crossing flag", () => {
	const flags = new Map<string, boolean>();
	const seen: boolean[] = [];
	for (const [tier, provider] of [["divert", COPILOT], ["divert", "anthropic"], ["divert", COPILOT]] as [Tier, string][]) {
		const step = preSwitchCompactionStep(st(tier, provider, 150), flags.get(provider) ?? false);
		flags.set(provider, step.compacted);
		seen.push(step.compact);
	}
	assert.deepEqual(seen, [true, true, false]);
});

test("applyDivert in rewrite mode rewrites local-eligible launches and rejects the rest", () => {
	const ref = "llama-server=http://x:1/qwen";
	const opts = { mode: "rewrite" as const, localSubagents: ["scout", "Plan"], subagentRef: ref, tiers: { [COPILOT]: "divert" as Tier }, sessionProvider: COPILOT };

	const single = { agent: "scout", task: "find X" };
	assert.deepEqual(applyDivert(single, opts), { rewritten: 1, rejected: [], passed: [] });
	assert.equal((single as { model?: string }).model, ref);

	const rejectedSingle = { agent: "worker", task: "implement" };
	assert.deepEqual(applyDivert(rejectedSingle, opts), { rewritten: 0, rejected: [{ label: "worker", provider: COPILOT }], passed: [] });
	assert.equal((rejectedSingle as { model?: string }).model, undefined);

	const batch = { tasks: [{ agent: "Plan", task: "a" }, { agent: "reviewer", task: "b" }, { task: "no agent" }] };
	const r = applyDivert(batch, opts);
	assert.deepEqual(r.rewritten, 1);
	assert.deepEqual(r.rejected, [{ label: "reviewer", provider: COPILOT }, { label: "(no agent)", provider: COPILOT }]);
	assert.equal((batch.tasks[0] as { model?: string }).model, ref);
	assert.equal((batch.tasks[1] as { model?: string }).model, undefined);
});

test("applyDivert in reject mode rewrites nothing and reports every over-cap launch", () => {
	const opts = { mode: "reject" as const, localSubagents: ["scout"], subagentRef: LOCAL_REF, tiers: { [COPILOT]: "divert" as Tier } };
	const scout = { agent: "scout", task: "look" };
	assert.deepEqual(applyDivert(scout, opts), { rewritten: 0, rejected: [{ label: "scout", provider: undefined }], passed: [] });
	assert.equal((scout as { model?: string }).model, undefined);
});

test("applyDivert in off mode touches nothing even at divert", () => {
	const opts = { mode: "off" as const, localSubagents: ["scout"], subagentRef: LOCAL_REF, tiers: { [COPILOT]: "divert" as Tier } };
	assert.deepEqual(applyDivert({ agent: "scout", task: "look" }, opts), { rewritten: 0, rejected: [], passed: [] });
});

test("applyDivert leaves management actions untouched", () => {
	const status = { action: "status", id: "abc" };
	assert.deepEqual(
		applyDivert(status, { mode: "reject", localSubagents: ["scout"], subagentRef: "ref", tiers: { [COPILOT]: "divert" } }),
		{ rewritten: 0, rejected: [], passed: [] },
	);
	assert.equal((status as { model?: string }).model, undefined);
});

test("applyDivert does not touch launches aimed at another provider", () => {
	const opts = { mode: "rewrite" as const, localSubagents: ["scout"], subagentRef: LOCAL_REF, tiers: { [COPILOT]: "divert" as Tier }, models: REGISTRY };

	// The reported bug: a non-local agent explicitly on freellmapi is neither rejected nor rewritten.
	const researcher = { agent: "researcher", model: "freellmapi/auto", task: "critique the plan" };
	assert.deepEqual(applyDivert(researcher, opts), { rewritten: 0, rejected: [], passed: ["researcher"] });
	assert.equal(researcher.model, "freellmapi/auto");

	const advisor = { agent: "advisor", model: "hetzner/Aleph-Alpha/Kolibri-1:xhigh", task: "critique" };
	assert.deepEqual(applyDivert(advisor, opts), { rewritten: 0, rejected: [], passed: ["advisor"] });

	// A local-eligible agent that already names another provider keeps that model.
	const scout = { agent: "scout", model: "hetzner/Aleph-Alpha/Kolibri-1", task: "look" };
	assert.deepEqual(applyDivert(scout, opts), { rewritten: 0, rejected: [], passed: ["scout"] });
	assert.equal(scout.model, "hetzner/Aleph-Alpha/Kolibri-1");

	// Mixed batch: only the copilot launch is a candidate.
	const batch = {
		tasks: [
			{ agent: "worker", model: "github-copilot/claude-sonnet-5.5", task: "a" },
			{ agent: "delegate", model: LOCAL_REF, task: "b" },
			{ agent: "scout", task: "c" },
		],
	};
	assert.deepEqual(applyDivert(batch, opts), { rewritten: 1, rejected: [{ label: "worker", provider: COPILOT }], passed: ["delegate"] });
	assert.equal((batch.tasks[2] as { model?: string }).model, LOCAL_REF);
});

test("applyDivert treats an unattributable model as the worst tier among the capped providers", () => {
	const opts = {
		mode: "reject" as const,
		localSubagents: ["scout"],
		subagentRef: LOCAL_REF,
		tiers: { [COPILOT]: "ok", anthropic: "divert" } as Record<string, Tier>,
		models: REGISTRY,
		sessionProvider: COPILOT,
	};
	// The session sits on a healthy provider, but the alias could resolve to the diverting one.
	const unknown = { agent: "worker", model: "not-a-provider/whatever", task: "a" };
	assert.deepEqual(applyDivert(unknown, opts), { rewritten: 0, rejected: [{ label: "worker", provider: undefined }], passed: [] });
	const ambiguous = { agent: "worker", model: "claude-sonnet-5.5", task: "a" };
	assert.deepEqual(applyDivert(ambiguous, opts), { rewritten: 0, rejected: [{ label: "worker", provider: undefined }], passed: [] });
});

test("applyDivert ignores a provider that is only at prepare", () => {
	const opts = { mode: "reject" as const, localSubagents: ["scout"], subagentRef: LOCAL_REF, tiers: { [COPILOT]: "prepare" as Tier } };
	assert.deepEqual(applyDivert({ agent: "worker", model: "github-copilot/claude-sonnet-5.5", task: "a" }, opts), {
		rewritten: 0,
		rejected: [],
		passed: ["worker"],
	});
});

test("applyDivert uses the session provider when a launch names no model", () => {
	const local = {
		mode: "rewrite" as const,
		localSubagents: ["scout"],
		subagentRef: LOCAL_REF,
		tiers: { [COPILOT]: "divert" as Tier },
		sessionProvider: "freellmapi",
	};
	assert.deepEqual(applyDivert({ agent: "worker", task: "a" }, local), { rewritten: 0, rejected: [], passed: ["worker"] });
	assert.deepEqual(applyDivert({ agent: "scout", task: "a" }, local), { rewritten: 0, rejected: [], passed: ["scout"] });

	const capped = { mode: "rewrite" as const, localSubagents: ["scout"], subagentRef: LOCAL_REF, tiers: { [COPILOT]: "divert" as Tier }, sessionProvider: COPILOT };
	assert.deepEqual(applyDivert({ agent: "worker", task: "a" }, capped), { rewritten: 0, rejected: [{ label: "worker", provider: COPILOT }], passed: [] });
	assert.deepEqual(applyDivert({ agent: "scout", task: "a" }, capped), { rewritten: 1, rejected: [], passed: [] });
});

test("providerForModelRef resolves full ids, bare ids, and thinking suffixes", () => {
	assert.equal(providerForModelRef("freellmapi/auto", REGISTRY), "freellmapi");
	// Provider names may contain slashes: the full id, not the first slash, decides.
	assert.equal(providerForModelRef(LOCAL_REF, REGISTRY), "icedream-homepc/strata");
	assert.equal(providerForModelRef("hetzner/Aleph-Alpha/Kolibri-1:xhigh", REGISTRY), "hetzner");
	assert.equal(providerForModelRef("openai/gpt-oss-120b:free", REGISTRY), "freellmapi");
	assert.equal(providerForModelRef("Aleph-Alpha/Kolibri-1", REGISTRY), "hetzner");
	// A bare id without a slash resolves too.
	assert.equal(providerForModelRef("auto", REGISTRY), "freellmapi");
	assert.equal(providerForModelRef("claude-sonnet-5.5", REGISTRY), undefined); // ambiguous
	assert.equal(providerForModelRef("nope/nope", REGISTRY), undefined);
	assert.equal(providerForModelRef("", REGISTRY), undefined);
});

const validRaw = {
	provider: "github-copilot",
	monthlyCapUsd: 150,
	localModel: { provider: "llama-server=http://x:1", modelId: "qwen", subagentRef: "llama-server=http://x:1/qwen" },
	localSubagents: ["scout"],
};

test("parseConfig applies default thresholds and reads a v1 file as one provider", () => {
	const c = parseConfig(validRaw);
	assert.deepEqual(c.thresholds, DEFAULT_THRESHOLDS);
	assert.equal(c.providers.length, 1);
	assert.equal(c.providers[0].monthlyCapUsd, 150);
	assert.equal(c.enforce, "reject");
	assert.equal(c.footer, true);
});

test("parseConfig accepts footer false and rejects a non-boolean", () => {
	assert.equal(parseConfig({ ...validRaw, footer: false }).footer, false);
	assert.throws(() => parseConfig({ ...validRaw, footer: "off" }), /footer must be a boolean/);
});

const arrayRaw = {
	localModel: validRaw.localModel,
	localSubagents: validRaw.localSubagents,
	providers: [{ provider: "github-copilot", monthlyCapUsd: 150 }],
};

test("a provider entry may override the footer default, and the top level alone stays untouched", () => {
	assert.equal(parseConfig({ ...arrayRaw, providers: [{ provider: "github-copilot", monthlyCapUsd: 150, footer: false }] }).providers[0].footer, false);
	assert.equal(parseConfig({ ...arrayRaw, footer: false }).providers[0].footer, undefined);
	assert.equal(parseConfig({ ...arrayRaw, footer: false }).footer, false);
	assert.throws(
		() => parseConfig({ ...arrayRaw, providers: [{ provider: "github-copilot", footer: "off" }] }),
		/github-copilot\.footer must be a boolean/,
	);
});

test("parseConfig rejects bad values with a clear message", () => {
	assert.throws(() => parseConfig({ ...validRaw, monthlyCapUsd: 0 }), /monthlyCapUsd must be positive/);
	assert.throws(() => parseConfig({ ...validRaw, thresholds: { warn: 0.9, prepare: 0.5 } }), /non-decreasing/);
	assert.throws(() => parseConfig({ ...validRaw, localSubagents: [] }), /localSubagents/);
	assert.throws(() => parseConfig({ ...validRaw, localModel: undefined }), /localModel is required/);
	assert.throws(() => parseConfig({ ...validRaw, enforce: "yolo" }), /enforce must be one of/);
	assert.throws(() => parseConfig(null), /JSON object/);
});

test("parseConfig validates the observed calibration and defaults usdPerCredit", () => {
	const ok = parseConfig({ ...validRaw, observed: { creditsUsed: 8216, asOf: "2026-10-01T00:00:00Z" } });
	assert.equal(ok.providers[0].observed?.usdPerCredit, 0.01);
	assert.equal(ok.providers[0].observed?.asOfMs, Date.parse("2026-10-01T00:00:00Z"));
	assert.throws(() => parseConfig({ ...validRaw, observed: { creditsUsed: -1, asOf: "2026-10-01T00:00:00Z" } }), /creditsUsed must be >= 0/);
	assert.throws(() => parseConfig({ ...validRaw, observed: { creditsUsed: 1, asOf: "not a date" } }), /asOf must be an ISO date/);
	assert.throws(() => parseConfig({ ...validRaw, observed: { creditsUsed: 1, usdPerCredit: 0, asOf: "2026-10-01T00:00:00Z" } }), /usdPerCredit must be positive/);
});

test("monthSpend: calibrated baseline plus Pi spend since asOf only", async () => {
	const dir = await tmpSessions();
	const now = new Date();
	const asOf = Math.max(monthStartMs(now) + 1000, now.getTime() - 3_600_000);
	await fs.mkdir(path.join(dir, "proj"));
	await fs.writeFile(
		path.join(dir, "proj", "s.jsonl"),
		[
			line("github-copilot", "assistant", asOf - 1000, 50), // before asOf: already in the seat figure
			line("github-copilot", "assistant", now.getTime(), 1.5), // after asOf: added on top
		].join("\n"),
	);
	const cfg = parseConfig({ ...validRaw, observed: { creditsUsed: 8216, asOf: new Date(asOf).toISOString() } });
	const r = await monthSpend(cfg.providers[0], dir, now);
	assert.equal(r.source, "calibrated");
	assert.equal(r.observationIgnored, false);
	assert.ok(Math.abs(r.spend - (82.16 + 1.5)) < 1e-9, `got ${r.spend}`);
});

test("monthSpend: ignores an observation from a previous month", async () => {
	const dir = await tmpSessions();
	const cfg = parseConfig({ ...validRaw, observed: { creditsUsed: 8216, asOf: "2000-01-01T00:00:00Z" } });
	const r = await monthSpend(cfg.providers[0], dir, new Date());
	assert.equal(r.source, "meter");
	assert.equal(r.observationIgnored, true);
});

// Trimmed from a real copilot_internal/user response.
const seatPayload = {
	login: "icedream",
	quota_reset_date_utc: "2026-11-01T00:00:00.000Z",
	token_based_billing: true,
	quota_snapshots: {
		chat: { credits_used: 0, unlimited: true },
		completions: { credits_used: 0, unlimited: true },
		premium_interactions: {
			credits_used: 15640,
			entitlement: 17000,
			remaining: 1361,
			percent_remaining: 8,
			timestamp_utc: "2026-10-14T08:04:32.173-07:00",
			token_based_billing: true,
		},
	},
};

test("parseSeatFigure reads the premium_interactions snapshot", () => {
	const f = parseSeatFigure(seatPayload);
	assert.equal(f.login, "icedream");
	assert.equal(f.creditsUsed, 15640);
	assert.equal(f.entitlement, 17000);
	assert.equal(f.remaining, 1361);
	assert.equal(f.resetDateMs, Date.parse("2026-11-01T00:00:00.000Z"));
	assert.equal(f.tokenBasedBilling, true);
	// the UTC offset in the payload must survive
	assert.equal(new Date(f.asOfMs).toISOString(), "2026-10-14T15:04:32.173Z");
});

test("parseSeatFigure rejects payloads that are not the seat shape", () => {
	assert.throws(() => parseSeatFigure(null), /must be a JSON object/);
	assert.throws(() => parseSeatFigure({}), /no quota_snapshots.premium_interactions/);
	assert.throws(() => parseSeatFigure({ quota_snapshots: { chat: {} } }), /no quota_snapshots.premium_interactions/);
	assert.throws(
		() => parseSeatFigure({ quota_snapshots: { premium_interactions: { entitlement: 17000 } } }),
		/credits_used/,
	);
	assert.throws(
		() => parseSeatFigure({ quota_snapshots: { premium_interactions: { credits_used: 1, entitlement: 0 } } }),
		/not on credit-based billing/,
	);
	assert.throws(
		() => parseSeatFigure({ quota_snapshots: { premium_interactions: { credits_used: 1, entitlement: 100 } } }),
		/timestamp_utc is not a date/,
	);
});

test("pickGitHubToken uses a GitHub token and never the Copilot proxy token", () => {
	assert.equal(pickGitHubToken({ access: "tid=abc123", refresh: "ghu_B6bwEXAMPLE" }), "ghu_B6bwEXAMPLE");
	assert.equal(pickGitHubToken({ access: "gho_plain", refresh: "ghu_other" }), "gho_plain");
	assert.equal(pickGitHubToken({ access: "github_pat_11ABCDEFG" }), "github_pat_11ABCDEFG");
	assert.equal(pickGitHubToken({ access: "tid=abc" }), undefined);
	assert.equal(pickGitHubToken({ refresh: "ghr_notabearer" }), undefined);
	assert.equal(pickGitHubToken(undefined), undefined);
	assert.equal(pickGitHubToken("nope"), undefined);
});

test("parseConfig leaves seat off by default and validates the block", () => {
	assert.equal(parseConfig(validRaw).providers[0].seat, undefined);
	assert.deepEqual(parseConfig({ ...validRaw, seat: {} }).providers[0].seat, DEFAULT_SEAT);
	assert.deepEqual(parseConfig({ ...validRaw, seat: { refreshMinutes: 60, credential: "gh" } }).providers[0].seat, {
		refreshMinutes: 60,
		credential: "gh",
	});
	assert.throws(() => parseConfig({ ...validRaw, seat: { refreshMinutes: 0 } }), /refreshMinutes must be >= 1/);
	assert.throws(() => parseConfig({ ...validRaw, seat: { credential: "browser" } }), /credential must be one of/);
	assert.throws(() => parseConfig({ ...validRaw, seat: 5 }), /seat must be an object/);
});

test("monthSpend: a live seat figure wins over the hand-written observed", async () => {
	const dir = await tmpSessions();
	await fs.writeFile(path.join(dir, "s.jsonl"), [line("github-copilot", "assistant", Date.now(), 2.5)].join("\n") + "\n");
	const now = new Date();
	const cfg = parseConfig({ ...validRaw, observed: { creditsUsed: 999_999, asOf: new Date(now).toISOString() } });
	const live = seatLiveFigure({ ...parseSeatFigure(seatPayload), asOfMs: now.getTime() - 60_000 }, 0.01, "local");

	const r = await monthSpend(cfg.providers[0], dir, now, live);
	assert.equal(r.source, "live");
	assert.equal(r.observationIgnored, false);
	// 15640 credits at the default 0.01, plus the 2.50 logged after the snapshot
	assert.ok(Math.abs(r.spend - (156.4 + 2.5)) < 1e-9, `got ${r.spend}`);
});

test("monthSpend: live figure adds Pi spend since the snapshot, and usdPerCredit still applies", async () => {
	const dir = await tmpSessions();
	const now = new Date();
	await fs.writeFile(path.join(dir, "s.jsonl"), [
		line("github-copilot", "assistant", now.getTime() - 10 * 60_000, 3), // before the snapshot: excluded
		line("github-copilot", "assistant", now.getTime() - 60_000, 1.5), // after it: counted
	].join("\n") + "\n");
	const cfg = parseConfig({ ...validRaw, observed: { creditsUsed: 1, asOf: new Date(now).toISOString(), usdPerCredit: 0.02 } });
	const live = seatLiveFigure({ ...parseSeatFigure(seatPayload), asOfMs: now.getTime() - 5 * 60_000 }, 0.02, "local");

	const r = await monthSpend(cfg.providers[0], dir, now, live);
	assert.equal(r.source, "live");
	assert.ok(Math.abs(r.spend - (15640 * 0.02 + 1.5)) < 1e-9, `got ${r.spend}`);
});

test("monthSpend: a live figure from another month falls back to the meter", async () => {
	const dir = await tmpSessions();
	await fs.writeFile(path.join(dir, "s.jsonl"), [line("github-copilot", "assistant", Date.now(), 4)].join("\n") + "\n");
	const cfg = parseConfig(validRaw);
	const stale = seatLiveFigure({ ...parseSeatFigure(seatPayload), asOfMs: new Date(2000, 0, 1).getTime() }, 0.01, "local");
	const r = await monthSpend(cfg.providers[0], dir, new Date(), stale);
	assert.equal(r.source, "meter");
	assert.equal(r.observationIgnored, true);
	assert.ok(Math.abs(r.spend - 4) < 1e-9, `got ${r.spend}`);
});

test("statusLabel is compact, coloured by tier, marks estimates, and shows spend when uncapped", () => {
	const mk = (provider: string, pct: number, tier: Tier, source: ProviderStatus["source"], capUsd = 150): ProviderStatus => ({
		provider,
		billing: "credits",
		capUsd,
		spend: (capUsd * pct) / 100,
		pct,
		tier,
		source,
		observationIgnored: false,
	});
	assert.deepEqual(statusLabel(mk("github-copilot", 42, "ok", "live")), { text: "copilot 42%", color: "dim" });
	assert.deepEqual(statusLabel(mk("github-copilot", 74, "nudge", "calibrated")), { text: "copilot 74%", color: "accent" });
	assert.deepEqual(statusLabel(mk("github-copilot", 96, "prepare", "live")), { text: "copilot 96% !", color: "warning" });
	assert.deepEqual(statusLabel(mk("github-copilot", 103, "divert", "live")), { text: "copilot 103% over", color: "error" });
	assert.deepEqual(statusLabel(mk("litellm", 70, "warn", "meter")), { text: "litellm ~70%", color: "warning" });
	assert.deepEqual(statusLabel({ ...mk("mistral", 0, "ok", "meter"), capUsd: undefined, spend: 6.46 }), { text: "mistral $6.46", color: "dim" });
});

// Today's on-disk config, verbatim, must keep parsing.
const v1OnDisk = {
	provider: "github-copilot",
	monthlyCapUsd: 150,
	thresholds: { nudge: 0.7, warn: 0.8, prepare: 0.95, divert: 1.0 },
	localModel: { provider: "strata", modelId: "qwen3.8-flash-next-iq3_s", subagentRef: "strata/qwen3.8-flash-next-iq3_s" },
	localSubagents: ["scout", "delegate", "Plan", "Explore"],
	seat: { refreshMinutes: 15, credential: "auto" },
};

const v2Raw = {
	localModel: { provider: "strata", modelId: "qwen3.8-flash-next-iq3_s", subagentRef: "strata/qwen3.8-flash-next-iq3_s" },
	localSubagents: ["scout"],
	thresholds: { nudge: 0.7, warn: 0.8, prepare: 0.95, divert: 1.0 },
	providers: [
		{ provider: "github-copilot", monthlyCapUsd: 150, seat: { refreshMinutes: 15 } },
		{ provider: "anthropic", reset: "utc" },
		{ provider: "mistral", monthlyCapUsd: 20 },
	],
};

test("parseConfig reads the current on-disk v1 file as a one-entry provider list", () => {
	const c = parseConfig(v1OnDisk);
	assert.deepEqual(c.providers.map((p) => p.provider), [COPILOT]);
	assert.equal(c.providers[0].monthlyCapUsd, 150);
	assert.deepEqual(c.providers[0].seat, { refreshMinutes: 15, credential: "auto" });
	assert.deepEqual(c.localSubagents, ["scout", "delegate", "Plan", "Explore"]);
});

test("parseConfig reads a providers array, an optional cap, and a reset zone", () => {
	const c = parseConfig(v2Raw);
	assert.deepEqual(c.providers.map((p) => p.provider), [COPILOT, "anthropic", "mistral"]);
	assert.equal(c.providers[1].monthlyCapUsd, undefined);
	assert.equal(c.providers[1].reset, "utc");
	assert.equal(c.providers[0].reset, "local");
	assert.equal(c.providers[2].monthlyCapUsd, 20);
	// every entry shares the one threshold set
	assert.deepEqual(c.providers[2].thresholds, DEFAULT_THRESHOLDS);
});

test("parseConfig rejects mixing v1 and v2 keys, duplicates, and a non-positive cap", () => {
	assert.throws(() => parseConfig({ ...v1OnDisk, providers: [{ provider: "mistral" }] }), /either provider or providers, not both/);
	assert.throws(
		() => parseConfig({ ...v2Raw, providers: [{ provider: "mistral" }, { provider: "mistral", monthlyCapUsd: 5 }] }),
		/duplicate provider mistral/,
	);
	assert.throws(() => parseConfig({ ...v2Raw, providers: [{ provider: "mistral", monthlyCapUsd: 0 }] }), /mistral.monthlyCapUsd must be positive/);
	assert.throws(() => parseConfig({ ...v2Raw, providers: [] }), /providers must be a non-empty array/);
	assert.throws(() => parseConfig({ localModel: v2Raw.localModel, localSubagents: ["scout"] }), /providers must be a non-empty array/);
});

test("monthStartMs in utc reads utc components, even when the local month differs", () => {
	for (const iso of ["2026-11-01T00:30:00Z", "2026-10-31T23:30:00Z", "2026-01-01T00:00:00Z", "2026-12-15T12:00:00Z"]) {
		const d = new Date(iso);
		assert.equal(monthStartMs(d, "utc"), Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), iso);
	}
	// A date that is November in UTC but still October locally must not pick the local month.
	const boundary = new Date(Date.UTC(2026, 10, 1, 0, 30));
	const localMonth = new Date(boundary).getMonth();
	if (localMonth !== 10) {
		assert.notEqual(monthStartMs(boundary, "utc"), new Date(boundary.getFullYear(), localMonth, 1).getTime());
		assert.equal(monthStartMs(boundary, "utc"), Date.UTC(2026, 10, 1));
	}
});

test("spendByWindow sums several providers and windows in one walk", async () => {
	const dir = await tmpSessions();
	const now = Date.now();
	const monthAgo = now - 20 * 86_400_000;
	await fs.writeFile(
		path.join(dir, "s.jsonl"),
		[
			line(COPILOT, "assistant", monthAgo, 40),
			line(COPILOT, "assistant", now, 3),
			line("anthropic", "assistant", monthAgo, 4),
			line("anthropic", "assistant", now, 2),
			line("mistral", "assistant", now, 0.5),
		].join("\n") + "\n",
	);
	const m = await spendByWindow(dir, [
		{ key: "copilot:month", provider: COPILOT, sinceMs: monthAgo },
		{ key: "copilot:tail", provider: COPILOT, sinceMs: now - 60_000 },
		{ key: "anthropic", provider: "anthropic", sinceMs: monthAgo },
		{ key: "mistral", provider: "mistral", sinceMs: monthAgo },
	]);
	assert.equal(m.get("copilot:month"), 43);
	assert.equal(m.get("copilot:tail"), 3);
	assert.equal(m.get("anthropic"), 6);
	assert.equal(m.get("mistral"), 0.5);
});

test("monthSpendAll mixes a fetched baseline with plain meters in one walk", async () => {
	const dir = await tmpSessions();
	const now = new Date();
	await fs.writeFile(
		path.join(dir, "s.jsonl"),
		[
			line(COPILOT, "assistant", now.getTime() - 10 * 60_000, 3), // before the snapshot: already counted
			line(COPILOT, "assistant", now.getTime() - 60_000, 1.5), // after it: counted again
			line("anthropic", "assistant", now.getTime() - 60_000, 6.25),
			line("mistral", "assistant", now.getTime() - 60_000, 0.2),
		].join("\n") + "\n",
	);
	const cfg = parseConfig(v2Raw);
	const live = new Map([[COPILOT, seatLiveFigure({ ...parseSeatFigure(seatPayload), asOfMs: now.getTime() - 5 * 60_000 }, 0.01, "local")]]);
	const m = await monthSpendAll(cfg, dir, now, live);
	assert.equal(m.get(COPILOT)?.source, "live");
	assert.ok(Math.abs((m.get(COPILOT)?.spend ?? 0) - (156.4 + 1.5)) < 1e-9, `got ${m.get(COPILOT)?.spend}`);
	assert.equal(m.get("anthropic")?.source, "meter");
	assert.ok(Math.abs((m.get("anthropic")?.spend ?? 0) - 6.25) < 1e-9);
	assert.ok(Math.abs((m.get("mistral")?.spend ?? 0) - 0.2) < 1e-9);
});

test("an entry without a cap is tracked but never tiered", () => {
	const c = parseConfig(v2Raw);
	const s = providerStatus(c.providers[1], { spend: 6.46, source: "meter", observationIgnored: false }, "metered");
	assert.equal(s.capUsd, undefined);
	assert.equal(s.pct, undefined);
	assert.equal(s.tier, "ok");
	assert.equal(s.headroomUsd, undefined);
	assert.equal(s.spend, 6.46);
});

test("billingFor derives the shape from the provider and the registry, and config wins", () => {
	const models = [
		{ provider: COPILOT, id: "claude-sonnet-5.5", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
		{ provider: "strata", id: "qwen3.8-flash-next-iq3_s", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		{ provider: "mistral", id: "magistral-medium-latest", cost: { input: 2, output: 5, cacheRead: 0, cacheWrite: 0.6 } },
	];
	assert.equal(billingFor({ provider: COPILOT, thresholds: DEFAULT_THRESHOLDS, reset: "local" }, models), "credits");
	assert.equal(billingFor({ provider: "strata", thresholds: DEFAULT_THRESHOLDS, reset: "local" }, models), "free");
	assert.equal(billingFor({ provider: "mistral", thresholds: DEFAULT_THRESHOLDS, reset: "local" }, models), "metered");
	assert.equal(billingFor({ provider: "strata", thresholds: DEFAULT_THRESHOLDS, reset: "local", billing: "metered" }, models), "metered");
});

test("formatCost labels the three registry shapes apart", () => {
	assert.equal(formatCost({ provider: "mistral", id: "m", cost: { input: 2, output: 5, cacheRead: 0, cacheWrite: 0.6 } }), "$2/$5 per Mtok, cache r0/w0.6");
	assert.equal(formatCost({ provider: "strata", id: "s", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }), "no per-token charge");
	assert.equal(formatCost({ provider: "x", id: "x" }), "no per-token charge");
	assert.equal(formatCost(undefined), "price unknown");
});

test("advisorySection carries tiers, not numbers, and only changes at a tier change", () => {
	const statuses = [providerStatus({ provider: COPILOT, monthlyCapUsd: 150, thresholds: DEFAULT_THRESHOLDS, reset: "local" }, { spend: 100, source: "live", observationIgnored: false }, "credits")];
	const later = providerStatus({ provider: COPILOT, monthlyCapUsd: 150, thresholds: DEFAULT_THRESHOLDS, reset: "local" }, { spend: 104, source: "live", observationIgnored: false }, "credits");
	const a = advisorySection(statuses, "strata/qwen", "budget");
	const b = advisorySection([later], "strata/qwen", "budget");
	assert.equal(a, b, "spend moved 18 USD inside one tier band and the text must not change");
	assert.ok(!/%\)/.test(a) && !/\d+\.\d+/.test(a), `no live numbers expected: ${a}`);
	const crossed = advisorySection(
		[providerStatus({ provider: COPILOT, monthlyCapUsd: 150, thresholds: DEFAULT_THRESHOLDS, reset: "local" }, { spend: 151, source: "live", observationIgnored: false }, "credits")],
		"strata/qwen",
		"budget",
	);
	assert.notEqual(a, crossed);
	assert.match(crossed, /copilot credits, over cap/);
	assert.match(crossed, /budget/);
});

test("costTable shows every provider and prices the routes, seat providers by their seat", () => {
	const cfg = parseConfig(v2Raw);
	const statuses = [
		providerStatus(cfg.providers[0], { spend: 151, source: "live", observationIgnored: false }, "credits"),
		providerStatus(cfg.providers[1], { spend: 6.46, source: "meter", observationIgnored: false }, "metered"),
		providerStatus(cfg.providers[2], { spend: 19.9, source: "meter", observationIgnored: false }, "metered"),
	];
	const models = [
		{ provider: COPILOT, id: "claude-sonnet-5.5", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 1_000_000 },
		{ provider: "anthropic", id: "claude-sonnet-5-5", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 1_000_000 },
		{ provider: "mistral", id: "magistral-medium-latest", cost: { input: 2, output: 5, cacheRead: 0, cacheWrite: 0.6 }, contextWindow: 128_000 },
		{ provider: "strata", id: "qwen3.8-flash-next-iq3_s", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 393_216 },
	];
	const routes = buildRoutes(["strata/qwen3.8-flash-next-iq3_s", "anthropic/claude-sonnet-5-5", "mistral/magistral-medium-latest", "github-copilot/claude-sonnet-5.5"], models, statuses, "strata/qwen3.8-flash-next-iq3_s");
	const table = costTable(statuses, routes);
	assert.match(table, /copilot *credits *\$150\.00 *\$151\.00 *101% *over cap *live/);
	assert.match(table, /anthropic *metered *none *\$6\.46 *- *no cap/);
	assert.match(table, /mistral\/magistral-medium-latest *metered *2\/5 *0\/0\.6 *128k/);
	// the local route comes before a route that is over its cap, which is listed last
	assert.ok(table.indexOf("anthropic/claude-sonnet-5-5") < table.indexOf("strata/qwen3.8-flash-next-iq3_s"));
	assert.ok(table.indexOf("strata/qwen3.8-flash-next-iq3_s") < table.indexOf("github-copilot/claude-sonnet-5.5"));
	assert.match(table, /last resort/);
});

test("buildRoutes keeps a reference the registry does not know, priced as unknown", () => {
	const models = [{ provider: "anthropic", id: "claude-sonnet-5-5", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }];
	const routes = buildRoutes(["anthropic/claude-sonnet-5-5", "anthropic/claud-sonnet-5-5"], models, [], "anthropic/claud-sonnet-5-5");
	assert.equal(routes.length, 2);
	const typo = routes.find((r) => r.ref === "anthropic/claud-sonnet-5-5");
	assert.equal(typo?.price, "price unknown");
	assert.match(costTable([], routes), /not in the model registry/);
});

test("registeredProviders lists what this machine can launch on", () => {
	const models = [{ provider: "github-copilot", id: "claude-sonnet-5.5" }, { provider: "icedream-homepc/strata", id: "qwen" }, { provider: "github-copilot", id: "gpt-5.6-terra" }];
	assert.deepEqual([...registeredProviders(models)].sort(), ["github-copilot", "icedream-homepc/strata"]);
	// A `discoverModels` provider whose catalog has not loaded yet has no models and is still this machine's.
	assert.deepEqual([...registeredProviders(models, ["litellm", "github-copilot"])].sort(), ["github-copilot", "icedream-homepc/strata", "litellm"]);
});

test("registeredRefs drops refs for providers this machine does not have", () => {
	const registered = registeredProviders([
		{ provider: "github-copilot", id: "claude-sonnet-5.5" },
		{ provider: "icedream-homepc/strata", id: "qwen3.8-flash-next" },
		{ provider: "strata", id: "qwen3.8-27b" },
	]);
	// The longest matching provider name wins, so a nested provider name is not mistaken for its prefix.
	assert.deepEqual(
		registeredRefs(
			["icedream-homepc/strata/qwen3.8-flash-next", "strata/qwen3.8-27b:high", "github-copilot/claude-sonnet-5.5", "opper/aws/claude-haiku-5-5-eu", "deepseek/deepseek-chat"],
			registered,
		),
		["icedream-homepc/strata/qwen3.8-flash-next", "strata/qwen3.8-27b:high", "github-copilot/claude-sonnet-5.5"],
	);
});

test("a local model this machine cannot launch on is left out of the routing advice", () => {
	const statuses = [providerStatus({ provider: COPILOT, monthlyCapUsd: 150, thresholds: DEFAULT_THRESHOLDS, reset: "local" }, { spend: 151, source: "live", observationIgnored: false }, "credits")];
	const section = advisorySection(statuses, undefined, "budget");
	assert.match(section, /copilot credits, over cap/);
	assert.match(section, /re-queue the same task on one of them\.$/);

	const models = [{ provider: "github-copilot", id: "claude-sonnet-5.5", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }];
	const plan = applyDivert({ agent: "worker", model: "github-copilot/claude-sonnet-5.5", task: "a" }, {
		mode: "reject",
		localSubagents: ["scout"],
		subagentRef: "strata/qwen3.8-flash-next",
		tiers: { [COPILOT]: "divert" },
		models,
	});
	const reason = rejectReason(plan, statuses, buildRoutes(["github-copilot/claude-sonnet-5.5"], models, statuses, "strata/qwen3.8-flash-next"), undefined);
	assert.match(reason, /No local fallback is registered on this machine\./);
	assert.ok(!reason.includes("strata/"), reason);
});

test("rejectReason names the cap and lists open routes so the task can be re-queued", () => {
	const cfg = parseConfig(v2Raw);
	const statuses = [
		providerStatus(cfg.providers[0], { spend: 151, source: "live", observationIgnored: false }, "credits"),
		providerStatus(cfg.providers[1], { spend: 6.46, source: "meter", observationIgnored: false }, "metered"),
	];
	const models = [
		{ provider: "anthropic", id: "claude-sonnet-5-5", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
		{ provider: COPILOT, id: "claude-sonnet-5.5", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
	];
	const routes = buildRoutes(["anthropic/claude-sonnet-5-5", "strata/qwen3.8-flash-next-iq3_s"], models, statuses, "strata/qwen3.8-flash-next-iq3_s");
	const plan = applyDivert({ agent: "worker", model: "github-copilot/claude-sonnet-5.5", task: "a" }, {
		mode: "reject",
		localSubagents: ["scout"],
		subagentRef: "strata/qwen3.8-flash-next-iq3_s",
		tiers: { [COPILOT]: "divert", anthropic: "ok" },
		models,
	});
	const reason = rejectReason(plan, statuses, routes, "strata/qwen3.8-flash-next-iq3_s");
	assert.match(reason, /over the monthly cap on copilot 101%/);
	assert.match(reason, /worker -> github-copilot/);
	assert.match(reason, /anthropic\/claude-sonnet-5-5 \(\$3\/\$15 per Mtok/);
	assert.match(reason, /Local fallback: strata\/qwen3\.8-flash-next-iq3_s/);
	assert.ok(reason.split("\n").length <= 3, "reason stays one paragraph");
});

test("menuModelRefs prefers the configured list, else the agent settings, and dedupes", () => {
	const cfg = parseConfig(v2Raw);
	const overrides = parseAgentOverrideModels({ subagents: { agentOverrides: { oracle: { model: "github-copilot/claude-sonnet-5.5" }, scout: { model: "strata/qwen3.8-flash-next-iq3_s" }, broken: {} } } });
	assert.deepEqual(overrides, ["github-copilot/claude-sonnet-5.5", "strata/qwen3.8-flash-next-iq3_s"]);
	assert.deepEqual(parseAgentOverrideModels(undefined), []);
	assert.deepEqual(parseAgentOverrideModels({ subagents: "nope" }), []);

	const refs = menuModelRefs(cfg, overrides, "strata/qwen3.8-flash-next-iq3_s:xhigh");
	assert.deepEqual(refs, ["strata/qwen3.8-flash-next-iq3_s", "github-copilot/claude-sonnet-5.5"]);

	const pinned = parseConfig({ ...v2Raw, advisory: { models: ["mistral/magistral-medium-latest", "anthropic/claude-sonnet-5-5", "mistral/other"] } });
	assert.deepEqual(menuModelRefs(pinned, overrides, undefined), ["mistral/magistral-medium-latest", "anthropic/claude-sonnet-5-5", "mistral/other"]);
	const tight = parseConfig({ ...v2Raw, advisory: { models: ["a/x", "b/y", "c/z"], maxModels: 2 } });
	assert.deepEqual(menuModelRefs(tight, [], undefined), ["a/x", "b/y"]);
});

// --- out-of-budget detection -------------------------------------------------------------------

const ANTHROPIC_SPEND_LIMIT =
	'400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}';
const ANTHROPIC_USAGE_LIMIT =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."}}';

test("classifyExhaustion recognises spend and credit refusals, not rate limits", () => {
	const now = new Date("2026-11-14T12:00:00Z");
	const spend = classifyExhaustion(ANTHROPIC_USAGE_LIMIT, now);
	assert.equal(spend?.reason, "spend limit reached");
	assert.equal(spend?.atMs, now.getTime());
	assert.equal(spend?.untilMs, Date.parse("2026-12-01T00:00:00Z"));

	assert.equal(classifyExhaustion(ANTHROPIC_SPEND_LIMIT, now)?.reason, "credit balance exhausted");
	assert.equal(classifyExhaustion('{"error":{"code":"insufficient_quota"}}', now)?.reason, "quota exhausted");
	assert.equal(classifyExhaustion("429 rate_limit_error: too many requests, retry in 12s", now), undefined);
	assert.equal(classifyExhaustion("Connection error.", now), undefined);
	assert.equal(classifyExhaustion("", now), undefined);
});

test("classifyExhaustion reads an ISO reset instant when the message carries one", () => {
	const ex = classifyExhaustion('{"message":"quota exceeded, resets 2026-12-01T00:00:00Z"}', new Date("2026-11-14T12:00:00Z"));
	assert.equal(ex?.untilMs, Date.parse("2026-12-01T00:00:00Z"));
});

test("exhaustionActive expires at the stated reset, else at the next month boundary", () => {
	const now = new Date("2026-11-14T12:00:00Z");
	const stated = { atMs: now.getTime(), untilMs: Date.parse("2026-12-01T00:00:00Z"), reason: "spend limit reached" };
	assert.equal(exhaustionActive(stated, "utc", new Date("2026-11-30T23:59:00Z")), true);
	assert.equal(exhaustionActive(stated, "utc", new Date("2026-12-01T00:00:01Z")), false);

	// No stated reset: a monthly allowance, so it holds until the next month in that zone.
	const unstated = { atMs: Date.parse("2026-11-14T12:00:00Z"), reason: "quota exhausted" };
	assert.equal(exhaustionActive(unstated, "utc", new Date("2026-11-30T23:00:00Z")), true);
	assert.equal(exhaustionActive(unstated, "utc", new Date("2026-12-01T00:30:00Z")), false);
});

test("an out-of-budget provider is forced to divert even with no cap configured", () => {
	const pb = { provider: "anthropic", thresholds: DEFAULT_THRESHOLDS, reset: "utc" as const };
	const m = { spend: 5.89, source: "meter" as const, observationIgnored: false };
	const now = new Date("2026-11-14T12:00:00Z");
	const ex = classifyExhaustion(ANTHROPIC_USAGE_LIMIT, now);

	const plain = providerStatus(pb, m, "metered", undefined, now);
	assert.equal(plain.tier, "ok");
	assert.equal(plain.exhausted, undefined);

	const hit = providerStatus(pb, m, "metered", ex, now);
	assert.equal(hit.tier, "divert", "a refusal outranks the meter, which still reads 5.89 spent");
	assert.equal(hit.exhausted?.reason, "spend limit reached");
	assert.deepEqual(statusLabel(hit), { text: "anthropic out of budget", color: "error" });
	assert.match(costTable([hit], []), /anthropic +metered +none +\$5\.89 +- +out of budget +meter/);
	assert.match(advisorySection([hit], "strata/local", "budget"), /anthropic metered, out of budget \(spend limit reached\)/);
});

test("a refusal that has expired stops forcing divert", () => {
	const pb = { provider: "anthropic", thresholds: DEFAULT_THRESHOLDS, reset: "utc" as const };
	const m = { spend: 1, source: "meter" as const, observationIgnored: false };
	const ex = { atMs: Date.parse("2026-11-14T12:00:00Z"), untilMs: Date.parse("2026-12-01T00:00:00Z"), reason: "spend limit reached" };
	const after = new Date("2026-12-02T00:00:00Z");
	assert.equal(providerStatus(pb, m, "metered", ex, after).tier, "ok");
});

test("rejectReason says out of budget when the provider refused, and names the reset", () => {
	const now = new Date("2026-11-14T12:00:00Z");
	const pb = { provider: "anthropic", thresholds: DEFAULT_THRESHOLDS, reset: "utc" as const };
	const status = providerStatus(pb, { spend: 5.89, source: "meter", observationIgnored: false }, "metered", classifyExhaustion(ANTHROPIC_USAGE_LIMIT, now), now);
	const plan = applyDivert({ agent: "worker", model: "anthropic/claude-sonnet-5-5", task: "a" }, {
		mode: "reject",
		localSubagents: ["scout"],
		subagentRef: "strata/local",
		tiers: { anthropic: "divert" },
		models: [{ provider: "anthropic", id: "claude-sonnet-5-5" }],
	});
	const reason = rejectReason(plan, [status], [], "strata/local");
	assert.match(reason, /out of budget on anthropic \(spend limit reached\)/);
	assert.match(reason, /worker -> anthropic/);
	assert.match(reason, /Local fallback: strata\/local/);
});

test("usageReport states the refusal above the table", () => {
	const now = new Date("2026-11-14T12:00:00Z");
	const ex = classifyExhaustion(ANTHROPIC_USAGE_LIMIT, now);
	const rows = [{ model: "claude-haiku-5-5", messages: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.1 }];
	const out = usageReport("anthropic", rows, "since 2026-11-01 00:00 UTC", undefined, ex);
	assert.match(out, /OUT OF BUDGET: spend limit reached since 2026-11-14T12:00:00\.000Z\. Calls to this provider fail until 2026-12-01T00:00:00\.000Z\./);
});

/** A /v3/me answer for an account with $8.77 left and $1.22 billed in the period. */
const mePayload = {
	object: "me",
	organization: { name: "acme", plan: "gateway" },
	project: { name: "default" },
	visibility: { organization_finance: true },
	balance: { balance_cents: 877, balance_dollars: 8.77, currency: "usd" },
	spend: {
		currency: "usd",
		spent_cents: 122,
		spent_dollars: 1.22,
		limit_cents: null,
		limit_scope: null,
		budget_period: "month",
		period_start: "2026-11-01T00:00:00Z",
		period_end: "2026-12-01T00:00:00Z",
	},
	project_spend: { spent_cents: 122 },
	blocked: false,
};

const opperCfg = (monthlyCapUsd?: number) =>
	parseConfig({
		localModel: { provider: "strata", modelId: "q", subagentRef: "strata/q" },
		localSubagents: ["scout"],
		thresholds: { nudge: 0.7, warn: 0.8, prepare: 0.95, divert: 1.0 },
		providers: [{ provider: "opper", reset: "utc", balance: { refreshMinutes: 15 }, ...(monthlyCapUsd === undefined ? {} : { monthlyCapUsd }) }],
	});

test("parseBalanceFigure reads the wallet in dollars and keeps the period", () => {
	const f = parseBalanceFigure(mePayload);
	assert.equal(f.spendUsd, 1.22);
	assert.equal(f.balanceUsd, 8.77);
	assert.equal(f.limitUsd, undefined);
	assert.equal(f.blocked, false);
	assert.equal(new Date(f.periodEndMs).toISOString(), "2026-12-01T00:00:00.000Z");
	// A spend-limit rule becomes a ceiling of its own.
	const capped = parseBalanceFigure({ ...mePayload, spend: { ...mePayload.spend, limit_cents: 5000 } });
	assert.equal(capped.limitUsd, 50);
	// A `total` budget has no period end, which is not the same as a broken date.
	const total = parseBalanceFigure({ ...mePayload, spend: { ...mePayload.spend, budget_period: "total", period_end: null } });
	assert.equal(total.periodEndMs, Number.POSITIVE_INFINITY);
});

test("parseBalanceFigure refuses a payload it cannot read as the organization's wallet", () => {
	assert.throws(() => parseBalanceFigure({ ...mePayload, visibility: { organization_finance: false } }), /billing:read/);
	assert.throws(() => parseBalanceFigure({ ...mePayload, spend: undefined }), /no organization spend block/);
	assert.throws(() => parseBalanceFigure({ ...mePayload, balance: undefined }), /no organization balance block/);
	assert.throws(() => parseBalanceFigure({ ...mePayload, spend: { ...mePayload.spend, period_start: "soon" } }), /period_start is not a date/);
	assert.throws(() => parseBalanceFigure(null), /must be a JSON object/);
});

test("the wallet sets the cap when the entry sets none, and the lower ceiling wins", () => {
	const now = new Date("2026-11-15T12:00:00Z");
	const live = balanceLiveFigure(parseBalanceFigure(mePayload), 15, now);
	assert.equal(effectiveCapUsd(opperCfg().providers[0], live, now), 9.99);
	assert.equal(effectiveCapUsd(opperCfg(8).providers[0], live, now), 8);
	const limited = balanceLiveFigure(parseBalanceFigure({ ...mePayload, spend: { ...mePayload.spend, limit_cents: 500 } }), 15, now);
	assert.equal(effectiveCapUsd(opperCfg(8).providers[0], limited, now), 5);
	// A figure that is not usable caps nothing: the entry's own number is all that is left.
	assert.equal(effectiveCapUsd(opperCfg(8).providers[0], live, new Date("2027-01-01T00:00:00Z")), 8);
	assert.equal(effectiveCapUsd(opperCfg().providers[0], live, new Date("2027-01-01T00:00:00Z")), undefined);
});

test("a wallet is tiered by the money in the account, and Pi's own calls come off the balance", () => {
	const now = new Date("2026-11-15T12:00:00Z");
	const pb = opperCfg().providers[0];
	const live = balanceLiveFigure(parseBalanceFigure(mePayload), 15, now);
	const at = providerStatus(pb, { spend: 1.22, source: "live", observationIgnored: false }, "metered", undefined, now, live);
	assert.equal(at.capUsd, 9.99);
	assert.equal(at.pct, 12);
	assert.equal(at.tier, "ok");
	// 3.00 billed after the snapshot: the denominator stays where the fetch left it.
	const after = providerStatus(pb, { spend: 4.22, source: "live", observationIgnored: false }, "metered", undefined, now, live);
	assert.equal(after.pct, 42);
	assert.ok(Math.abs((after.headroomUsd ?? 0) - (9.99 - 4.22)) < 1e-9, `got ${after.headroomUsd}`);
	assert.equal(statusLabel(after).text, "opper 42% $8.77 left");
});

test("an empty account is divert rather than a NaN percentage", () => {
	const now = new Date("2026-11-15T12:00:00Z");
	const pb = opperCfg().providers[0];
	const empty = balanceLiveFigure(
		parseBalanceFigure({ ...mePayload, balance: { balance_cents: 0 }, spend: { ...mePayload.spend, spent_cents: 0 } }),
		15,
		now,
	);
	const s = providerStatus(pb, { spend: 0, source: "live", observationIgnored: false }, "metered", undefined, now, empty);
	assert.equal(s.tier, "divert");
	assert.equal(s.pct, 100);
	assert.equal(Number.isFinite(s.frac ?? Number.NaN), false);
	assert.equal(s.headroomUsd, 0);
	// A negative balance is an account already over, so the cap clamps at what it has billed.
	const over = balanceLiveFigure(parseBalanceFigure({ ...mePayload, balance: { balance_cents: -50 } }), 15, now);
	const t = providerStatus(pb, { spend: 1.22, source: "live", observationIgnored: false }, "metered", undefined, now, over);
	assert.equal(t.capUsd, 1.22);
	assert.equal(t.tier, "divert");
});

test("a top-up raises the cap, so the same spend reads lower", () => {
	const now = new Date("2026-11-15T12:00:00Z");
	const pb = opperCfg().providers[0];
	const low = balanceLiveFigure(parseBalanceFigure({ ...mePayload, spend: { ...mePayload.spend, spent_cents: 955 }, balance: { balance_cents: 50 } }), 15, now);
	const topped = balanceLiveFigure(parseBalanceFigure({ ...mePayload, spend: { ...mePayload.spend, spent_cents: 955 }, balance: { balance_cents: 1050 } }), 15, now);
	assert.equal(providerStatus(pb, { spend: 9.55, source: "live", observationIgnored: false }, "metered", undefined, now, low).tier, "prepare");
	assert.equal(providerStatus(pb, { spend: 9.55, source: "live", observationIgnored: false }, "metered", undefined, now, topped).tier, "ok");
});

test("a figure outside its period or too old stops capping and says so", () => {
	const pb = opperCfg(8).providers[0];
	const live = balanceLiveFigure(parseBalanceFigure(mePayload), 15, new Date("2026-11-30T23:00:00Z"));
	const stale = providerStatus(pb, { spend: 7, source: "meter", observationIgnored: true }, "metered", undefined, new Date("2026-12-02T00:30:00Z"), live);
	assert.equal(stale.figureStale, true);
	assert.equal(stale.capUsd, 8);
	assert.equal(statusLabel(stale).text, "opper ? balance unknown");
	// Inside the period but fetched four refresh intervals ago is stale as well.
	const old = balanceLiveFigure(parseBalanceFigure(mePayload), 15, new Date("2026-11-15T10:00:00Z"));
	assert.equal(figureUsable(old, new Date("2026-11-15T11:30:00Z")), false);
	assert.equal(figureUsable(old, new Date("2026-11-15T10:30:00Z")), true);
});

test("a blocked account is out of budget from the figure alone", () => {
	const now = new Date("2026-11-15T12:00:00Z");
	const pb = opperCfg().providers[0];
	const blocked = balanceLiveFigure(parseBalanceFigure({ ...mePayload, blocked: true, block_reason: "org_spend_cap_hit" }), 15, now);
	const s = providerStatus(pb, { spend: 1.22, source: "live", observationIgnored: false }, "metered", undefined, now, blocked);
	assert.equal(s.tier, "divert");
	assert.equal(s.exhausted?.reason, "org_spend_cap_hit");
	assert.equal(new Date(s.exhausted?.untilMs ?? 0).toISOString(), "2026-12-01T00:00:00.000Z");
	// An empty wallet has no period to wait out: it clears when a later fetch says it is fine again.
	const dry = balanceLiveFigure(
		parseBalanceFigure({ ...mePayload, blocked: true, block_reason: "balance_exhausted", balance: { balance_cents: 0 } }),
		15,
		now,
	);
	const d = providerStatus(pb, { spend: 1.22, source: "live", observationIgnored: false }, "metered", undefined, now, dry);
	assert.equal(d.exhausted?.untilMs, undefined);
	assert.match(usageReport("opper", [], "since 2026-11-01 00:00 UTC", d), /fail until the account has money again/);
});

test("Opper ids with colons and thinking suffixes resolve to the opper provider", () => {
	const models = [{ provider: "opper", id: "anthropic:priority/claude-opus-5-5" }, { provider: "opper", id: "azure:eu/gpt-6.1-sol" }];
	assert.equal(providerForModelRef("opper/anthropic:priority/claude-opus-5-5:high", models), "opper");
	assert.equal(providerForModelRef("opper/azure:eu/gpt-6.1-sol", models), "opper");
});

test("a 402 from a prepaid gateway counts as out of budget, a 429 does not", () => {
	assert.equal(classifyExhaustion('Error: 402 {"error":{"code":"balance_exhausted","message":"no credit left"}}')?.reason, "credit balance exhausted");
	assert.equal(classifyExhaustion('402 project_spend_cap_hit')?.reason, "spend limit reached");
	assert.equal(classifyExhaustion("429 rate_limit_error: Your requests have been rate limited"), undefined);
});

test("a session on a blocked provider is not asked to compact", () => {
	const blocked: ProviderStatus = {
		provider: "opper",
		billing: "metered",
		capUsd: 9.99,
		spend: 9.99,
		frac: 1,
		pct: 100,
		tier: "divert",
		source: "live",
		observationIgnored: false,
		exhausted: { atMs: 1, reason: "balance_exhausted" },
	};
	assert.deepEqual(preSwitchCompactionStep(blocked, false), { compact: false, compacted: false });
});

test("a machine-local file merges over the shared one", () => {
	const shared = {
		localModel: { provider: "strata", modelId: "qwen", subagentRef: "strata/qwen" },
		localSubagents: ["scout"],
		thresholds: { nudge: 0.7, warn: 0.8 },
		advisory: { models: ["strata/qwen", "github-copilot/haiku"] },
		providers: [
			{ provider: "github-copilot", monthlyCapUsd: 150 },
			{ provider: "google", reset: "utc" },
		],
	};
	const local = {
		thresholds: { warn: 0.9 },
		advisory: { models: ["github-copilot/haiku", "litellm/qwen"], maxModels: 12 },
		providers: [{ provider: "google", usage: { source: "gcp-quota", project: "my-playground" } }, { provider: "litellm", monthlyCapUsd: 4 }],
	};
	const merged = mergeConfigRaw(shared, local);
	// Shared order is kept, a named entry merges rather than replaces, an unnamed one appends.
	assert.deepEqual((merged.providers as Array<Record<string, unknown>>).map((p) => p.provider), ["github-copilot", "google", "litellm"]);
	const google = (merged.providers as Array<Record<string, unknown>>)[1];
	assert.equal(google.reset, "utc", "keys the local file does not name stay");
	assert.equal((google.usage as Record<string, unknown>).project, "my-playground");
	assert.deepEqual((merged.advisory as Record<string, unknown>).models, ["strata/qwen", "github-copilot/haiku", "litellm/qwen"]);
	assert.deepEqual(merged.thresholds, { nudge: 0.7, warn: 0.9 });
	assert.equal(localConfigPath("/x/budget-routing.json"), "/x/budget-routing.local.json");
	assert.throws(
		() => mergeConfigRaw({ provider: "github-copilot", monthlyCapUsd: 150, localModel: shared.localModel, localSubagents: ["scout"] }, { providers: [{ provider: "google" }] }),
		/give the shared file a providers array/,
	);
});

test("a machine-local sidecar is read by loadConfig when it exists", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "budget-local-"));
	const sharedPath = path.join(dir, "budget-routing.json");
	await fs.writeFile(
		sharedPath,
		JSON.stringify({
			localModel: { provider: "strata", modelId: "qwen", subagentRef: "strata/qwen" },
			localSubagents: ["scout"],
			providers: [{ provider: "google", reset: "utc" }],
		}),
	);
	assert.equal((await loadConfig(sharedPath)).providers[0].usage, undefined);
	await fs.writeFile(path.join(dir, "budget-routing.local.json"), JSON.stringify({ providers: [{ provider: "google", usage: { source: "gcp-quota", project: "my-playground" } }] }));
	const cfg = await loadConfig(sharedPath);
	assert.equal(cfg.providers.length, 1, "the local entry merges into the shared one instead of appending");
	assert.equal(cfg.providers[0].usage?.project, "my-playground");
	await fs.rm(dir, { recursive: true, force: true });
});

test("trackedProviders keeps only providers this machine can authenticate to", () => {
	const entries = [{ provider: "github-copilot" }, { provider: "anthropic" }, { provider: "mistral" }, { provider: "strata" }];
	// Pi registers the built-in anthropic and mistral catalog on every install. Without a credential
	// nothing here bills on them, so the catalog alone must not make them tracked.
	assert.deepEqual(trackedProviders(entries, ["github-copilot", "strata"]).map((e) => e.provider), ["github-copilot", "strata"]);
});

test("registeredRefs drops a ref whose provider has no credential here", () => {
	const registered = registeredProviders([{ provider: "anthropic", id: "claude-sonnet-5-5" }, { provider: "strata", id: "qwen" }]);
	assert.deepEqual(registeredRefs(["anthropic/claude-sonnet-5-5", "strata/qwen"], registered, (p) => p === "strata"), ["strata/qwen"]);
});

test("parseQuotaUsage sums the tracked month per method and ignores everything else", () => {
	const periodStartMs = Date.UTC(2026, 10, 1);
	const opts = { quotaMetric: "generativelanguage.googleapis.com/api_requests", periodStartMs, asOfMs: Date.UTC(2026, 10, 6) };
	const raw = {
		timeSeries: [
			{
				metric: { type: "serviceruntime.googleapis.com/quota/rate/net_usage", labels: { quota_metric: "generativelanguage.googleapis.com/api_requests", method: "GenerateContent" } },
				points: [
					{ interval: { startTime: "2026-11-02T00:00:00Z" }, value: { int64Value: "120" } },
					{ interval: { startTime: "2026-11-03T00:00:00Z" }, value: { int64Value: "30" } },
					// Before the month: the fetch window reaches back this far at every refresh.
					{ interval: { startTime: "2026-10-30T00:00:00Z" }, value: { int64Value: "999" } },
				],
			},
			{
				metric: { type: "serviceruntime.googleapis.com/quota/rate/net_usage", labels: { quota_metric: "generativelanguage.googleapis.com/api_requests", method: "StreamGenerateContent" } },
				points: [{ interval: { startTime: "2026-11-04T00:00:00Z" }, value: { int64Value: "7" } }],
			},
			{
				metric: { type: "serviceruntime.googleapis.com/quota/rate/net_usage", labels: { quota_metric: "storage.googleapis.com/api_requests" } },
				points: [{ interval: { startTime: "2026-11-05T00:00:00Z" }, value: { int64Value: "500" } }],
			},
		],
	};
	const fig = parseQuotaUsage(raw, opts);
	assert.equal(fig.requests, 157);
	assert.deepEqual(fig.byMethod, [{ method: "GenerateContent", requests: 150 }, { method: "StreamGenerateContent", requests: 7 }]);
	// A project with no calls this month answers with no timeSeries at all, which is a zero and not a failure.
	assert.equal(parseQuotaUsage({}, opts).requests, 0);
	assert.throws(() => parseQuotaUsage({ timeSeries: {} }, opts), /no timeSeries array/);
});

test("parseConfig reads a usage block, defaulting its metric and cadence", () => {
	const c = parseConfig({ ...validRaw, provider: "google", usage: { source: "gcp-quota", project: "my-playground" } });
	const usage = c.providers[0].usage;
	assert.equal(usage?.project, "my-playground");
	assert.equal(usage?.quotaMetric, "generativelanguage.googleapis.com/api_requests");
	assert.equal(usage?.refreshMinutes, 15);
	// A config file shared between machines names the variable instead of the project.
	assert.equal(parseConfig({ ...validRaw, usage: { source: "gcp-quota", projectEnv: "BUDGET_GOOGLE_PROJECT" } }).providers[0].usage?.projectEnv, "BUDGET_GOOGLE_PROJECT");
	assert.throws(() => parseConfig({ ...validRaw, usage: { source: "gcp-quota" } }), /needs project or projectEnv/);
	assert.throws(() => parseConfig({ ...validRaw, usage: { source: "datadog", project: "p" } }), /usage.source must be one of gcp-quota/);
});

test("usageProject resolves a literal before the named variable", () => {
	const literal = { source: "gcp-quota" as const, refreshMinutes: 15, quotaMetric: "m", project: "a" };
	const viaEnv = { source: "gcp-quota" as const, refreshMinutes: 15, quotaMetric: "m", projectEnv: "BUDGET_GOOGLE_PROJECT" };
	assert.equal(usageProject(literal, { BUDGET_GOOGLE_PROJECT: "b" }), "a");
	assert.equal(usageProject(viaEnv, { BUDGET_GOOGLE_PROJECT: "b" }), "b");
	// An unset variable is not a project: the caller reports why the counter is missing.
	assert.equal(usageProject(viaEnv, {}), undefined);
});

test("costTable reports a counter as requests, not as money", () => {
	const status: ProviderStatus = {
		provider: "google",
		billing: "metered",
		spend: 0,
		tier: "ok",
		source: "meter",
		observationIgnored: false,
		usage: { requests: 157, byMethod: [{ method: "GenerateContent", requests: 157 }], periodStartMs: Date.UTC(2026, 10, 1), asOfMs: Date.UTC(2026, 10, 6) },
	};
	const table = costTable([status], []);
	assert.match(table, /requests this month/);
	assert.match(table, /google\s+metered\s+none\s+\$0\.00/);
	assert.match(table, /157/);
});

test("monthSpendAll: a seat that was wanted here but cannot be read marks the cap unknown", async () => {
	const dir = await tmpSessions();
	await fs.writeFile(path.join(dir, "s.jsonl"), [line("github-copilot", "assistant", Date.now(), 40)].join("\n") + "\n");
	const cfg = parseConfig(validRaw);
	const stale = seatLiveFigure({ ...parseSeatFigure(seatPayload), asOfMs: Date.now() - 3 * 3600_000 }, 0.01, "local");

	const aged = await monthSpendAll(cfg, dir, new Date(), new Map([["github-copilot", stale]]), new Set(["github-copilot"]));
	assert.equal(aged.get("github-copilot")?.source, "meter");
	assert.equal(aged.get("github-copilot")?.capUnknown, true);

	// Nothing was ever fetched on this machine, so the local tally is the figure it has always shown.
	const never = await monthSpendAll(cfg, dir, new Date());
	assert.equal(never.get("github-copilot")?.capUnknown, undefined);

	assert.equal((await monthSpend(cfg.providers[0], dir, new Date(), stale, true)).capUnknown, true);
	assert.equal((await monthSpend(cfg.providers[0], dir, new Date(), stale)).capUnknown, undefined);
});

test("an unreadable cap is divert, and every surface says the cap is unknown rather than a percentage", () => {
	const cfg = parseConfig(validRaw);
	const s = providerStatus(
		cfg.providers[0],
		{ spend: 90.97, source: "meter", observationIgnored: true, capUnknown: true },
		"credits",
		undefined,
		new Date(),
		undefined,
		undefined,
		"seat fetch rejected the credential (HTTP 401)",
	);
	assert.equal(s.capUnknown, true);
	assert.equal(s.tier, "divert");
	assert.deepEqual(statusLabel(s), { text: "copilot ? cap unknown", color: "warning" });
	assert.match(costTable([s], []), /cap unknown +meter \(figure unreadable: seat fetch rejected the credential \(HTTP 401\)\)/);
	assert.match(advisorySection([s], LOCAL_REF, "budget"), /copilot credits, cap unreadable/);

	const plan = applyDivert(
		{ agent: "worker", task: "x", model: "github-copilot/claude-sonnet-5.5" },
		{ mode: "reject", localSubagents: ["scout"], subagentRef: LOCAL_REF, tiers: { [COPILOT]: s.tier }, sessionProvider: LOCAL, models: REGISTRY },
	);
	assert.match(rejectReason(plan, [s], [], LOCAL_REF), /unable to read the cap on copilot \(cap unreadable\)/);
});

test("attributeRefusal only names a provider the call can be pinned to", () => {
	const now = new Date("2026-11-24T17:00:00Z");
	const hit = attributeRefusal("Error: 429 quota exceeded", [COPILOT], now);
	assert.equal(hit?.provider, COPILOT);
	assert.equal(hit?.exhaustion.reason, "quota exhausted");
	assert.equal(hit?.exhaustion.untilMs, now.getTime() + ATTRIBUTED_REFUSAL_TTL_MS);

	// A batch across two providers cannot say which leg failed, so nothing is refused.
	assert.equal(attributeRefusal("Error: 429 quota exceeded", [COPILOT, "google"], now), undefined);
	assert.equal(attributeRefusal("no refusal here", [COPILOT], now), undefined);
	assert.equal(attributeRefusal("google: insufficient_quota", [COPILOT, "google"], now)?.provider, "google");

	// A refusal that states when access returns keeps that instant instead of the short default window.
	const stated = attributeRefusal("quota exceeded, access returns 2026-12-01T00:00:00Z", [COPILOT], now);
	assert.ok((stated?.exhaustion.untilMs ?? 0) > now.getTime() + ATTRIBUTED_REFUSAL_TTL_MS, JSON.stringify(stated));
});

test("requestedProviders names what a launch spends, inherited launches included", () => {
	assert.deepEqual(requestedProviders({ agent: "worker", model: "github-copilot/claude-sonnet-5.5" }, REGISTRY, LOCAL), [COPILOT]);
	assert.deepEqual(requestedProviders({ tasks: [{ agent: "a", model: "github-copilot/claude-sonnet-5.5" }, { agent: "b" }] }, REGISTRY, COPILOT), [COPILOT, COPILOT]);
	// An unresolvable reference is not attributed to anyone rather than guessed at.
	assert.deepEqual(requestedProviders({ agent: "a", model: "nope/nope" }, REGISTRY, COPILOT), []);
});

// Hetzner inference token figure. The payload shape is the verified live one (2026-12-04): money is
// a decimal string, `usage` carries `net` and `gross` and no currency, `cost_cap` is a decimal string
// or null.
const HZ_KEY = "hit_0123456789abcdef0123456789abcdef";
const hzToken = (over: Record<string, unknown> = {}) => ({
	id: 7,
	name: "pi-main",
	key_prefix: "hit_0123",
	usage: { net: "12.34", gross: "14.69" },
	cost_cap: "100.00",
	...over,
});
const { provider: _p, monthlyCapUsd: _m, ...hzBase } = validRaw;
const hzProviderRaw = { provider: "hetzner", billing: "metered", reset: "utc", usdPerEur: 1.0827, hetzner: { refreshMinutes: 15, projectTokenEnv: "HCLOUD_TOKEN" } };
const hzRaw = { ...hzBase, providers: [hzProviderRaw] };

test("parseConfig reads the hetzner block, defaults it, and keeps it opt-in", () => {
	const withBlock = parseConfig(hzRaw).providers[0];
	assert.deepEqual(withBlock.hetzner, { refreshMinutes: 15, projectTokenEnv: "HCLOUD_TOKEN" });
	assert.equal(withBlock.usdPerEur, 1.0827);
	const bare = parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: {} }] }).providers[0];
	assert.deepEqual(bare.hetzner, { refreshMinutes: 15, projectTokenEnv: "HCLOUD_TOKEN" });
	assert.equal(parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectTokenEnv: "" } }] }).providers[0].hetzner?.projectTokenEnv, "HCLOUD_TOKEN");
	assert.equal(parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectTokenEnv: "MY_HZ" } }] }).providers[0].hetzner?.projectTokenEnv, "MY_HZ");
	assert.equal(parseConfig({ ...hzBase, providers: [{ provider: "hetzner" }] }).providers[0].hetzner, undefined);
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { refreshMinutes: 0 } }] }), /hetzner.refreshMinutes must be >= 1/);
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: "tok_literal" }] }), /hetzner must be an object/);
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectTokenEnv: 5 } }] }), /projectTokenEnv must be a variable name/);
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectToken: 5 } }] }), /projectToken must be a non-empty config value/);
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectToken: "" } }] }), /projectToken must be a non-empty config value/);
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectToken: "!echo x", projectTokenEnv: "X" } }] }), /alternatives, not both/);
	const withToken = parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectToken: "!echo x" } }] }).providers[0];
	assert.deepEqual(withToken.hetzner, { refreshMinutes: 15, projectTokenEnv: "HCLOUD_TOKEN", projectToken: "!echo x" });
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", hetzner: { projectToken: "!echo x", projectTokenEnv: "" } }] }), /alternatives, not both/);
	assert.throws(() => parseConfig({ ...hzBase, providers: [{ provider: "hetzner", usdPerEur: 0 }] }), /usdPerEur must be positive/);
});

test("a machine-local hetzner block replaces the shared one whole", () => {
	const merged = mergeConfigRaw(hzRaw, { providers: [{ provider: "hetzner", hetzner: { projectTokenEnv: "OTHER" } }] });
	const entry = (merged.providers as Array<Record<string, unknown>>)[0];
	assert.deepEqual(entry.hetzner, { projectTokenEnv: "OTHER" });
	assert.equal(entry.usdPerEur, 1.0827, "keys the local entry does not name stay");
	assert.equal(parseConfig(merged).providers[0].hetzner?.refreshMinutes, 15);
});

test("parseHetznerPage returns the tokens and the next page number", () => {
	assert.deepEqual(parseHetznerPage({ inference_tokens: [hzToken()], meta: { pagination: { page: 1, next_page: 2 } } }), { tokens: [hzToken()], nextPage: 2 });
	assert.deepEqual(parseHetznerPage({ inference_tokens: [], meta: { pagination: { page: 2, next_page: null } } }), { tokens: [] });
	assert.deepEqual(parseHetznerPage({ inference_tokens: [] }), { tokens: [] });
	assert.throws(() => parseHetznerPage({ tokens: [] }), /no inference_tokens list/);
	assert.throws(() => parseHetznerPage(null), /JSON object/);
});

test("pickHetznerToken matches on the key prefix and reads decimal strings", () => {
	const t = pickHetznerToken([hzToken({ key_prefix: "hit_ffff", name: "other" }), hzToken()], HZ_KEY, "HCLOUD_TOKEN");
	assert.deepEqual(t, { name: "pi-main", usageNet: 12.34, currency: undefined, capNet: 100 });
	// A decimal string with many digits parses as a string, not through a number-only check.
	assert.equal(pickHetznerToken([hzToken({ cost_cap: "0.0001", usage: { net: "0.10", currency: "EUR" } })], HZ_KEY, "X").capNet, 0.0001);
	assert.equal(pickHetznerToken([hzToken({ usage: { net: 3.5, currency: "EUR" } })], HZ_KEY, "X").usageNet, 3.5);
	assert.throws(() => pickHetznerToken([hzToken({ usage: { net: "twelve", currency: "EUR" } })], HZ_KEY, "X"), /usage.net is not a decimal amount/);
	// No currency in the payload is not an error here; the figure builder resolves it from usdPerEur.
	assert.equal(pickHetznerToken([hzToken({ usage: { net: "1.0" } })], HZ_KEY, "X").currency, undefined);
	assert.throws(() => pickHetznerToken([hzToken({ usage: null })], HZ_KEY, "X"), /no usage/);
});

test("pickHetznerToken reads a missing, null, zero and object cost_cap apart", () => {
	const cap = (over: Record<string, unknown>) => pickHetznerToken([hzToken(over)], HZ_KEY, "X").capNet;
	assert.equal(cap({ cost_cap: null }), undefined);
	assert.equal(cap({ cost_cap: undefined }), undefined);
	// Zero is a cap of zero, not "no cap".
	assert.equal(cap({ cost_cap: "0" }), 0);
	assert.equal(cap({ cost_cap: "0.00" }), 0);
	assert.equal(cap({ cost_cap: "250.50" }), 250.5);
	// A cap currency is only compared where the payload reports one at all.
	assert.equal(cap({ cost_cap: { net: "75.00", currency: "EUR" } }), 75);
	assert.throws(() => cap({ usage: { net: "12.34", currency: "EUR" }, cost_cap: { net: "75.00", currency: "USD" } }), /different currencies/);
	assert.throws(() => cap({ cost_cap: "a lot" }), /cost_cap is not a decimal amount/);
});

test("pickHetznerToken guards the key and the prefix, and never prints either", () => {
	// Not a Hetzner key at all.
	assert.throws(() => pickHetznerToken([hzToken()], "sk-live-0123456789", "HCLOUD_TOKEN"), /not a Hetzner inference key/);
	// Empty and short prefixes cannot match everything.
	assert.throws(() => pickHetznerToken([hzToken({ key_prefix: "" })], HZ_KEY, "HCLOUD_TOKEN"), /different project/);
	assert.throws(() => pickHetznerToken([hzToken({ key_prefix: "hit" })], HZ_KEY, "HCLOUD_TOKEN"), /different project/);
	assert.throws(() => pickHetznerToken([hzToken({ key_prefix: null }), hzToken({ key_prefix: 5 })], HZ_KEY, "HCLOUD_TOKEN"), /different project/);
	// Zero tokens and no match are the same permanent error, with the fixable variable named.
	assert.throws(() => pickHetznerToken([], HZ_KEY, "HCLOUD_TOKEN"), /HCLOUD_TOKEN is from a different project than the inference key/);
	assert.throws(() => pickHetznerToken([hzToken({ key_prefix: "hit_aaaa" })], HZ_KEY, "HCLOUD_TOKEN"), /different project/);
	// Several matches are ambiguous.
	assert.throws(() => pickHetznerToken([hzToken(), hzToken({ id: 8, key_prefix: "hit_01234" })], HZ_KEY, "HCLOUD_TOKEN"), /2 inference tokens .* match Pi's key, so the figure is ambiguous/);
	for (const [tokens, key] of [
		[[], HZ_KEY],
		[[hzToken(), hzToken({ id: 8 })], HZ_KEY],
		[[hzToken()], "sk-live-0123456789"],
	] as const) {
		try {
			pickHetznerToken(tokens, key, "HCLOUD_TOKEN");
			assert.fail("expected an error");
		} catch (err) {
			const msg = (err as Error).message;
			assert.ok(!msg.includes(key) && !msg.includes("hit_0123") && !msg.includes("0123456789"), msg);
		}
	}
});

test("hetznerLiveFigure converts EUR with usdPerEur, keeps USD, and refuses other currencies", () => {
	const now = new Date("2026-12-10T08:30:00Z");
	const base = { reset: "utc" as const, refreshMinutes: 15, now };
	const f = hetznerLiveFigure({ name: "pi-main", usageNet: 12.34, currency: "EUR", capNet: 100 }, { ...base, usdPerEur: 1.0827 });
	assert.ok(Math.abs(f.spendUsd - 12.34 * 1.0827) < 1e-9);
	assert.ok(Math.abs((f.limitUsd ?? 0) - 108.27) < 1e-9);
	// The ceiling the provider enforces goes in limitUsd; no wallet or allowance slot is set.
	assert.equal(f.hardCapUsd, undefined);
	assert.equal(f.balanceUsd, undefined);
	assert.equal(f.caps, true);
	assert.equal(f.label, "hetzner");
	assert.equal(f.asOfMs, now.getTime());
	assert.match(f.detail, /pi-main: 12.34 EUR used this month \(net\), cap 100.00 EUR/);

	const usdFigure = hetznerLiveFigure({ name: "t", usageNet: 2, currency: "USD", capNet: 10 }, base);
	assert.equal(usdFigure.spendUsd, 2);
	assert.equal(usdFigure.limitUsd, 10);
	assert.equal("limitUsd" in hetznerLiveFigure({ name: "t", usageNet: 2, currency: "USD" }, base), false);

	assert.throws(() => hetznerLiveFigure({ name: "t", usageNet: 1, currency: "EUR" }, base), /set usdPerEur/);
	assert.throws(() => hetznerLiveFigure({ name: "t", usageNet: 1, currency: "CHF" }, { ...base, usdPerEur: 1.08 }), /only EUR and USD are converted/);
	// No currency in the payload: usdPerEur declares EUR, and without it there is no guess.
	const noCurrency = hetznerLiveFigure({ name: "t", usageNet: 2, currency: undefined, capNet: 10 }, { ...base, usdPerEur: 1.0827 });
	assert.ok(Math.abs(noCurrency.spendUsd - 2 * 1.0827) < 1e-9);
	assert.match(noCurrency.detail, /2\.00 EUR used this month \(net\), cap 10\.00 EUR/);
	assert.throws(() => hetznerLiveFigure({ name: "t", usageNet: 1, currency: undefined }, base), /payload reports no currency/);
});

test("hetznerLiveFigure maps the month around the fetch time in the entry's reset zone", () => {
	const opts = { usdPerEur: 1, refreshMinutes: 15 };
	// 23:30 UTC on the last day: local time may already be the next month, utc is not.
	const now = new Date("2026-12-31T23:30:00Z");
	const utc = hetznerLiveFigure({ name: "t", usageNet: 1, currency: "EUR" }, { ...opts, reset: "utc", now });
	assert.equal(new Date(utc.validFromMs).toISOString(), "2026-12-01T00:00:00.000Z");
	assert.equal(new Date(utc.validUntilMs).toISOString(), "2027-01-01T00:00:00.000Z");
	assert.equal(utc.staleAfterMs, 60 * 60_000);
	assert.equal(figureUsable(utc, new Date("2026-12-31T23:40:00Z")), true);
	// The rollover window: past validUntilMs the figure stops counting before the next fetch.
	assert.equal(figureUsable(utc, new Date("2027-01-01T00:01:00Z")), false);
	// And an old figure inside the month ages out after 4 x refreshMinutes.
	assert.equal(figureUsable(utc, new Date("2026-12-31T23:59:00Z")), true);
	const early = hetznerLiveFigure({ name: "t", usageNet: 1, currency: "EUR" }, { ...opts, reset: "utc", now: new Date("2026-12-10T08:00:00Z") });
	assert.equal(figureUsable(early, new Date("2026-12-10T09:01:00Z")), false);
});

test("a hetzner figure sets the cap, reads as live (hetzner), and has no balance wording", () => {
	const pb = parseConfig(hzRaw).providers[0];
	const live = hetznerLiveFigure({ name: "pi-main", usageNet: 10, currency: "EUR", capNet: 100 }, { usdPerEur: 1.0827, reset: "utc", refreshMinutes: 15 });
	const s = providerStatus(pb, { spend: live.spendUsd, source: "live", observationIgnored: false }, "metered", undefined, new Date(), live);
	assert.equal(s.figureKind, "hetzner");
	assert.ok(Math.abs((s.capUsd ?? 0) - 108.27) < 1e-9);
	assert.equal(s.pct, 10);
	assert.equal(s.balanceUsd, undefined);
	// No `~`: this is the provider's own number.
	assert.deepEqual(statusLabel(s), { text: "hetzner 10%", color: "dim" });
	const table = costTable([s], []);
	assert.match(table, /live \(hetzner\)/);
	assert.doesNotMatch(table, /left in|balance/);
	assert.match(table, /90% left/);
	const meter = providerStatus({ ...pb, monthlyCapUsd: 50 }, { spend: 5, source: "meter", observationIgnored: false }, "metered");
	assert.match(statusLabel(meter).text, /^hetzner ~/);

	// A cap of zero is a drained cap, not an absent one.
	const zero = hetznerLiveFigure({ name: "t", usageNet: 0, currency: "EUR", capNet: 0 }, { usdPerEur: 1.0827, reset: "utc", refreshMinutes: 15 });
	const z = providerStatus(pb, { spend: 0, source: "live", observationIgnored: false }, "metered", undefined, new Date(), zero);
	assert.equal(z.capUsd, 0);
	assert.equal(z.tier, "divert");
	// No cap on the token and none configured: tracked, never tiered.
	const open = hetznerLiveFigure({ name: "t", usageNet: 4, currency: "EUR" }, { usdPerEur: 1.0827, reset: "utc", refreshMinutes: 15 });
	const o = providerStatus(pb, { spend: open.spendUsd, source: "live", observationIgnored: false }, "metered", undefined, new Date(), open);
	assert.equal(o.capUsd, undefined);
	assert.equal(o.tier, "ok");
	assert.equal(statusLabel(o).text, "hetzner $4.33");
});

test("a hetzner entry with the block bills externally, so an unreadable figure is cap unknown", async () => {
	const withBlock = parseConfig(hzRaw).providers[0];
	const without = parseConfig({ ...hzBase, providers: [{ provider: "hetzner" }] }).providers[0];
	assert.equal(billsExternally(withBlock), true);
	assert.equal(billsExternally(without), false);

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "budget-hz-"));
	const cfg = parseConfig({ ...hzBase, providers: [hzProviderRaw, { provider: "mistral" }] });
	const m = await monthSpendAll(cfg, dir, new Date(), new Map(), new Set(["hetzner", "mistral"]));
	assert.equal(m.get("hetzner")?.capUnknown, true);
	// Only an entry that wanted the figure is unknowable.
	assert.equal(m.get("mistral")?.capUnknown, undefined);
	assert.equal((await monthSpendAll(cfg, dir, new Date(), new Map(), new Set())).get("hetzner")?.capUnknown, undefined);
});

test("billingFor stays metered for hetzner while the zero-priced embedding ids are registered", () => {
	const priced = { provider: "hetzner", id: "z-ai/glm-5.3-flash", cost: { input: 0.108, output: 0.433, cacheRead: 0.027, cacheWrite: 0 } };
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const models = [priced, { provider: "hetzner", id: "BAAI/bge-m3", cost: zero }, { provider: "hetzner", id: "baai/bge-m3", cost: zero }];
	assert.equal(billingFor(parseConfig({ ...hzBase, providers: [{ provider: "hetzner" }] }).providers[0], models), "metered");
	// The explicit entry keeps it metered even if every override fails to load.
	assert.equal(billingFor(parseConfig(hzRaw).providers[0], models.map((m) => ({ ...m, cost: zero }))), "metered");
});

test("advisoryStates round-trips through advisorySection and parseAdvisoryStates", () => {
	const base = parseConfig({ ...hzBase, providers: [{ provider: "github-copilot", monthlyCapUsd: 100 }, { provider: "anthropic" }] });
	const statuses = [
		providerStatus(base.providers[0], { spend: 105, source: "live", observationIgnored: false }, "credits"),
		providerStatus(base.providers[1], { spend: 0, source: "meter", observationIgnored: false }, "metered", { atMs: Date.now(), reason: "spend limit reached" }),
	];
	const section = advisorySection(statuses, LOCAL_REF, "budget");
	assert.deepEqual(parseAdvisoryStates(section), advisoryStates(statuses));
	assert.deepEqual(parseAdvisoryStates(`<budget>\n${section}\n</budget>`), advisoryStates(statuses));
});

test("advisoryUpdate ignores transient capUnknown once known and reports only real changes", () => {
	const base = parseConfig({ ...hzBase, providers: [{ provider: "github-copilot", monthlyCapUsd: 100 }, { provider: "mistral", monthlyCapUsd: 50 }] });
	const initial = [
		providerStatus(base.providers[0], { spend: 105, source: "live", observationIgnored: false }, "credits"),
		providerStatus(base.providers[1], { spend: 5, source: "meter", observationIgnored: false }, "metered"),
	];
	const states = advisoryStates(initial);

	// Unchanged state produces no message.
	const same = advisoryUpdate(states, initial, "budget");
	assert.equal(same.message, undefined);

	// Known over-cap provider turning transiently capUnknown does not emit a prompt update or forget over cap.
	const stale = [
		providerStatus(base.providers[0], { spend: 10, source: "meter", observationIgnored: true, capUnknown: true }, "credits"),
		initial[1],
	];
	const suppressed = advisoryUpdate(states, stale, "budget");
	assert.equal(suppressed.message, undefined);
	assert.equal(suppressed.next.get("copilot credits"), "over cap");

	// Real tier transition emits one concise update naming the change.
	const crossed = [
		initial[0],
		providerStatus(base.providers[1], { spend: 55, source: "meter", observationIgnored: false }, "metered"),
	];
	const changed = advisoryUpdate(suppressed.next, crossed, "budget");
	assert.match(changed.message ?? "", /^Budget update: mistral metered changed from under cap to over cap\./);
	assert.equal(changed.next.get("mistral metered"), "over cap");

	// Recovery from initial cap unreadable to a confirmed state is reported once.
	const unknownStart = advisoryStates([
		providerStatus(base.providers[0], { spend: 0, source: "meter", observationIgnored: true, capUnknown: true }, "credits"),
	]);
	const recovered = advisoryUpdate(unknownStart, [initial[0]], "budget");
	assert.match(recovered.message ?? "", /copilot credits changed from cap unreadable to over cap/);
	assert.equal(recovered.next.get("copilot credits"), "over cap");

	// A newly seen provider only announces if it is already past ok or exhausted.
	const newOk = advisoryUpdate(new Map(), [initial[1]], "budget");
	assert.equal(newOk.message, undefined);
	assert.equal(newOk.next.get("mistral metered"), "under cap");
	const newOver = advisoryUpdate(new Map(), [initial[0]], "budget");
	assert.match(newOver.message ?? "", /copilot credits is over cap/);
});
