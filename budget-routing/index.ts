/**
 * Budget routing for monthly spend caps on one or more paid providers at the same time.
 *
 * Tiers, by fraction of a provider's monthlyCapUsd (thresholds are configurable):
 *   nudge   - advisory prompt section: name the priced routes before work is fanned out
 *   warn    - notification
 *   prepare - compact the main session while that provider still works (between agent runs)
 *   divert  - launches that would spend that provider are rejected with the open routes listed
 *             (`enforce: "reject"`), or local-eligible launches are rewritten to the local model
 *             (`enforce: "rewrite"`), or nothing is done (`enforce: "off"`)
 *
 * A provider entry with no monthlyCapUsd is tracked and priced but never capped.
 *
 * Config: ~/.pi/agent/budget-routing.json (override with PI_BUDGET_ROUTING_CONFIG). Without a config
 * file the extension does nothing. See budget-routing.example.json and README.md.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	applyDivert,
	advisorySection,
	advisoryStates,
	advisoryUpdate,
	attributeRefusal,
	parseAdvisoryStates,
	unwrapBudgetSection,
	balanceLiveFigure,
	billsExternally,
	billingFor,
	buildRoutes,
	costTable,
	DEFAULT_BALANCE,
	DEFAULT_SEAT,
	figureUsable,
	hetznerLiveFigure,
	loadConfig,
	menuModelRefs,
	pickHetznerToken,
	monthSpendAll,
	monthStartMs,
	seatLiveFigure,
	parseAgentOverrideModels,
	preSwitchCompactionStep,
	classifyExhaustion,
	exhaustionActive,
	providerStatus,
	registeredProviders,
	registeredRefs,
	rejectReason,
	requestedProviders,
	statusLabel,
	trackedProviders,
	usageReport,
	usageSince,
	windowLabel,
	type BudgetConfig,
	type BalanceFigure,
	type CredentialSource,
	type Exhaustion,
	type LiveFigure,
	type MonthSpend,
	type ProviderStatus,
	type RegistryModelLike,
	type SeatFigure,
	type Tier,
	type UsageCounter,
} from "./budget.ts";
import { fetchGcpQuotaUsage } from "./usage.ts";
import { fetchCopilotSeat, isCopilotProvider } from "./seat.ts";
import { fetchOpperBalance, isOpperProvider } from "./balance.ts";
import { fetchHetznerTokens, resolveProjectToken } from "./hetzner.ts";
import { resolveGitHubToken } from "./credential.ts";

const AGENT_DIR = process.env.PI_BUDGET_ROUTING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const SESSIONS_DIR = join(AGENT_DIR, "sessions");
const CONFIG_PATH = process.env.PI_BUDGET_ROUTING_CONFIG ?? join(AGENT_DIR, "budget-routing.json");
const CACHE_MS = 120_000;
const STATUS_PREFIX = "budget-routing";
const SECTION_TAG = "budget";
const UPDATE_MESSAGE_TYPE = "budget-update";
const TOOL_NAME = "budget";

/** Seeds the pinned `<budget>` section and last-known prompt states from the active session branch. */
function seedPromptState(entries: readonly unknown[] | undefined): { section: string; states: Map<string, string> } | undefined {
	if (!Array.isArray(entries)) return undefined;
	let states: Map<string, string> | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as {
			type?: string;
			customType?: string;
			details?: { states?: Record<string, string> };
			message?: { role?: string; sections?: Record<string, string> };
		};
		if (entry?.type === "compaction") return undefined;
		if (states === undefined && entry?.type === "custom_message" && entry.customType === UPDATE_MESSAGE_TYPE && entry.details?.states) {
			states = new Map(Object.entries(entry.details.states));
			continue;
		}
		const section = entry?.type === "message" && entry.message?.role === "system" ? entry.message.sections?.[SECTION_TAG] : undefined;
		if (typeof section === "string" && section.length > 0) {
			const unwrapped = unwrapBudgetSection(section);
			return { section: unwrapped, states: states ?? parseAdvisoryStates(unwrapped) };
		}
	}
	return undefined;
}

interface Snapshot {
	cfg: BudgetConfig;
	statuses: ProviderStatus[];
	/** Configured providers this machine has no models or credentials for, so they are not tracked here. */
	skipped: string[];
}

interface HetznerRefreshOptions {
	/** Fetch regardless of age. */
	force?: boolean;
	/** Replaces the entry's refresh interval as the minimum age. */
	minGapMs?: number;
	/** Only this provider. */
	provider?: string;
}

interface FigureResult {
	ok: boolean;
	figure?: LiveFigure;
	source?: Exclude<CredentialSource, "auto">;
	note: string;
}

/** One slot for the whole provider set: the tree is walked once, so partial caching would cost more walks. */
let cache: { at: number; key: string; spend: Map<string, MonthSpend> } | undefined;

/** Figures fetched from providers this session, normalized. In memory only: the config file is never written. */
const liveFigures = new Map<string, LiveFigure>();
const seatFetchMs = new Map<string, number>();
const balanceFetchMs = new Map<string, number>();
const hetznerFetchMs = new Map<string, number>();
/** A forced refresh after a 429 waits at least this long since the last fetch. */
const HETZNER_FORCED_MIN_GAP_MS = 60_000;
const usageFigures = new Map<string, UsageCounter>();
const usageFetchMs = new Map<string, number>();

/**
 * Why the last fetch of a provider's own figure failed. Kept between attempts because `notifyOnce`
 * says a failure exactly once: after that the surfaces are the only place the reason can be read.
 */
const figureErrors = new Map<string, string>();

/** Providers a subagent call in flight would spend, so a refusal inside its result can be attributed. */
const launchProviders = new Map<string, string[]>();

/**
 * Providers that refused a call for spend or credit reasons. In memory only: a restart forgets it and
 * the next failed call detects it again, which costs one request rather than a state file to keep sane.
 */
const exhausted = new Map<string, Exhaustion>();

function configKey(cfg: BudgetConfig): string {
	const entries = cfg.providers.map((pb) => [pb.provider, pb.monthlyCapUsd ?? null, pb.reset, pb.observed?.asOfMs ?? null, pb.observed?.creditsUsed ?? null]);
	const figures = [...liveFigures.entries()].map(([p, f]) => [p, f.spendUsd, f.balanceUsd ?? null, f.hardCapUsd ?? null, f.asOfMs]);
	return JSON.stringify([entries, figures, [...figureErrors.entries()].sort()]);
}

/**
 * Providers whose spend lives on their own account and whose figure could not be read here: a fetch that
 * failed, or one old enough that `monthSpendAll` would ignore it. Their meter tally is a local count
 * against a pooled allowance, so it cannot carry a headroom claim.
 */
function unreadableFigures(cfg: BudgetConfig, now: Date): Set<string> {
	const out = new Set<string>();
	for (const pb of cfg.providers) {
		if (!billsExternally(pb)) continue;
		const live = liveFigures.get(pb.provider);
		if (figureErrors.has(pb.provider) || (live !== undefined && !figureUsable(live, now))) out.add(pb.provider);
	}
	return out;
}

async function spendAll(cfg: BudgetConfig): Promise<Map<string, MonthSpend>> {
	const key = configKey(cfg);
	if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.spend;
	const spend = await monthSpendAll(cfg, SESSIONS_DIR, new Date(), liveFigures, unreadableFigures(cfg, new Date()));
	cache = { at: Date.now(), key, spend };
	return spend;
}

/** undefined when no config file exists. Throws when the config is invalid or logs cannot be read. */
async function currentSnapshot(
	models: readonly RegistryModelLike[],
	authConfigured: (names: readonly string[]) => readonly string[],
): Promise<Snapshot | undefined> {
	if (!existsSync(CONFIG_PATH)) return undefined;
	const cfg = await loadConfig(CONFIG_PATH);
	const names = cfg.providers.map((pb) => pb.provider);
	const tracked = trackedProviders(cfg.providers, authConfigured(names));
	const spend = await spendAll(cfg);
	const now = new Date();
	const statuses = tracked.map((pb) =>
		providerStatus(
			pb,
			spend.get(pb.provider) ?? { spend: 0, source: "meter", observationIgnored: false },
			billingFor(pb, models),
			exhausted.get(pb.provider),
			now,
			liveFigures.get(pb.provider),
			usageFigures.get(pb.provider),
			figureErrors.get(pb.provider),
		),
	);
	// The budget config is shared between machines, so it can name providers that only exist on some of
	// them. Such a provider can never be spent from here, so it stays out of every surface: the footer,
	// the prompt section, the tables and the divert decision.
	const trackedNames = new Set(tracked.map((pb) => pb.provider));
	const skipped = cfg.providers.filter((pb) => !trackedNames.has(pb.provider)).map((pb) => pb.provider);
	return { cfg, statuses, skipped };
}

/**
 * True while Pi can authenticate to that provider here. Covers a `discoverModels` provider whose
 * catalog has not loaded yet, which still bills against its cap once the endpoint answers.
 */
function hasConfiguredAuth(ctx: ExtensionContext, provider: string): boolean {
	return ctx.modelRegistry.getProviderAuthStatus?.(provider)?.configured === true;
}

/** Provider names from the config that this machine can authenticate to. */
function knownProviders(ctx: ExtensionContext, cfg: BudgetConfig): Set<string> {
	const names = [...cfg.providers.map((pb) => pb.provider), cfg.localModel.provider];
	// The model registry is not evidence of a credential: Pi registers the built-in catalog of providers
	// this machine has no key for, and those never bill here.
	return new Set(names.filter((n) => hasConfiguredAuth(ctx, n)));
}

export default function (pi: ExtensionAPI) {
	const announced = new Set<string>();
	const compacted = new Map<string, boolean>();
	let pinnedAdvisory: string | undefined;
	let promptStates: Map<string, string> | undefined;
	let seatInFlight: Promise<FigureResult[]> | undefined;
	let balanceInFlight: Promise<FigureResult[]> | undefined;
	let hetznerInFlight: Promise<FigureResult[]> | undefined;
	let usageInFlight: Promise<FigureResult[]> | undefined;
	const activeStatusKeys = new Set<string>();

	function notifyOnce(ctx: ExtensionContext, key: string, message: string, severity: "info" | "warning" | "error" = "warning") {
		if (announced.has(key)) return;
		announced.add(key);
		ctx.ui.notify(`budget-routing: ${message}`, severity);
	}

	/** One footer indicator per provider, coloured by tier. Cleared for providers no longer configured. */
	function updateStatus(ctx: ExtensionContext, snap: Snapshot | undefined): void {
		// An entry that belongs to another machine is worth one line, or it looks like the config was ignored.
		for (const p of snap?.skipped ?? []) {
			notifyOnce(ctx, `unregistered:${p}`, `${p} is configured but this machine has no models or credentials for it, so it is not tracked here`, "info");
		}
		const seen = new Set<string>();
		if (snap) {
			const drawn = new Map(snap.cfg.providers.map((p) => [p.provider, p.footer]));
			for (const s of snap.statuses) {
				if ((drawn.get(s.provider) ?? snap.cfg.footer) === false) continue;
				const key = `${STATUS_PREFIX}/${s.provider}`;
				const label = statusLabel(s);
				ctx.ui.setStatus(key, ctx.ui.theme.fg(label.color, label.text));
				seen.add(key);
			}
		}
		for (const stale of activeStatusKeys) if (!seen.has(stale)) ctx.ui.setStatus(stale, undefined);
		activeStatusKeys.clear();
		for (const k of seen) activeStatusKeys.add(k);
	}

	function refreshStatus(ctx: ExtensionContext): Promise<void> {
		return safeSnapshot(ctx).then((snap) => updateStatus(ctx, snap));
	}

	/** Fetch at most once at a time; a second caller joins the run already in flight. */
	function refreshSeats(ctx: ExtensionContext, force = false): Promise<FigureResult[]> {
		if (seatInFlight) return seatInFlight;
		seatInFlight = doRefreshSeats(ctx, force).finally(() => {
			seatInFlight = undefined;
		});
		return seatInFlight;
	}

	/**
	 * Refreshes every provider whose entry has a `seat` block. Never throws: it runs off the agent
	 * path, so each failure resolves with ok:false and a note. GitHub is contacted only for Copilot.
	 */
	async function doRefreshSeats(ctx: ExtensionContext, force: boolean): Promise<FigureResult[]> {
		if (!existsSync(CONFIG_PATH)) return [{ ok: false, note: "no config file" }];
		let cfg: BudgetConfig;
		try {
			cfg = await loadConfig(CONFIG_PATH);
		} catch (err) {
			return [{ ok: false, note: (err as Error).message }];
		}
		const out: FigureResult[] = [];
		const known = knownProviders(ctx, cfg);
		for (const pb of cfg.providers) {
			// A provider this machine cannot launch on has no seat to read for it either.
			if (!known.has(pb.provider)) continue;
			if (!isCopilotProvider(pb.provider)) {
				if (pb.seat) out.push({ ok: false, note: `${pb.provider}: the GitHub seat fetch is not used for this provider` });
				continue;
			}
			if (!pb.seat && !force) continue;
			if (!force && Date.now() - (seatFetchMs.get(pb.provider) ?? 0) < (pb.seat ?? DEFAULT_SEAT).refreshMinutes * 60_000) {
				out.push({ ok: true, note: "figure is fresh" });
				continue;
			}
			const seat = pb.seat ?? DEFAULT_SEAT;
			// Recorded before the work rather than after it succeeds: a rejected credential or a dead
			// endpoint would otherwise be retried on every settle.
			seatFetchMs.set(pb.provider, Date.now());
			let token: string;
			let source: Exclude<CredentialSource, "auto">;
			try {
				({ token, source } = await resolveGitHubToken(AGENT_DIR, seat.credential, pb.provider));
			} catch (err) {
				figureErrors.set(pb.provider, (err as Error).message);
				notifyOnce(ctx, `seat-credential:${pb.provider}`, `seat refresh skipped: ${(err as Error).message}`);
				out.push({ ok: false, note: (err as Error).message });
				continue;
			}
			let fig: SeatFigure;
			try {
				fig = await fetchCopilotSeat(token);
			} catch (err) {
				figureErrors.set(pb.provider, (err as Error).message);
				notifyOnce(ctx, `seat-fetch:${pb.provider}`, `seat refresh failed: ${(err as Error).message}`);
				out.push({ ok: false, note: (err as Error).message });
				continue;
			}
			const usdPerCredit = pb.observed?.usdPerCredit ?? 0.01;
			const live = seatLiveFigure(fig, usdPerCredit, pb.reset, seat.refreshMinutes);
			liveFigures.set(pb.provider, live);
			figureErrors.delete(pb.provider);
			cache = undefined;
			// Credit left on the seat clears a refusal the same way money left in a wallet does.
			const previousRefusal = exhausted.get(pb.provider);
			if (fig.remaining > 0 && previousRefusal && previousRefusal.atMs <= live.asOfMs) exhausted.delete(pb.provider);

			const capFromSeat = live.hardCapUsd ?? 0;
			if (pb.monthlyCapUsd !== undefined && Math.abs(capFromSeat - pb.monthlyCapUsd) > 0.005) {
				notifyOnce(
					ctx,
					`seat-cap-drift:${pb.provider}`,
					`seat entitlement is ${fig.entitlement} credits ($${capFromSeat.toFixed(2)}) but ${pb.provider}.monthlyCapUsd is $${pb.monthlyCapUsd}. Align the cap with the seat if you want it to track it.`,
				);
			}
			out.push({
				ok: true,
				figure: live,
				source,
				note: `${live.detail}, as of ${new Date(live.asOfMs).toISOString()}, credential from ${source}`,
			});
		}
		return out;
	}

	/** Wallet figures fetch at most once at a time, separately from seat fetches. */
	function refreshBalances(ctx: ExtensionContext, force = false): Promise<FigureResult[]> {
		if (balanceInFlight) return balanceInFlight;
		balanceInFlight = doRefreshBalances(ctx, force).finally(() => {
			balanceInFlight = undefined;
		});
		return balanceInFlight;
	}

	/** Refreshes every provider whose entry has a `balance` block. */
	async function doRefreshBalances(ctx: ExtensionContext, force: boolean): Promise<FigureResult[]> {
		if (!existsSync(CONFIG_PATH)) return [{ ok: false, note: "no config file" }];
		let cfg: BudgetConfig;
		try {
			cfg = await loadConfig(CONFIG_PATH);
		} catch (err) {
			return [{ ok: false, note: (err as Error).message }];
		}
		const out: FigureResult[] = [];
		const known = knownProviders(ctx, cfg);
		for (const pb of cfg.providers) {
			// No models and no credential here means no wallet to read, so asking would only warn.
			if (!known.has(pb.provider)) continue;
			if (!isOpperProvider(pb.provider)) {
				if (pb.balance) out.push({ ok: false, note: `${pb.provider}: the wallet fetch is not used for this provider` });
				continue;
			}
			if (!pb.balance && !force) continue;
			const balance = pb.balance ?? DEFAULT_BALANCE;
			if (!force && Date.now() - (balanceFetchMs.get(pb.provider) ?? 0) < balance.refreshMinutes * 60_000) {
				out.push({ ok: true, note: "figure is fresh" });
				continue;
			}
			// Recorded before the work, so a dead endpoint is not retried on every settle.
			balanceFetchMs.set(pb.provider, Date.now());
			const key = await ctx.modelRegistry.getApiKeyForProvider(pb.provider);
			if (!key) {
				figureErrors.set(pb.provider, `no API key for ${pb.provider}`);
				notifyOnce(ctx, `balance-key:${pb.provider}`, `no API key for ${pb.provider}, so its balance is not tracked`);
				out.push({ ok: false, note: `no API key for ${pb.provider}` });
				continue;
			}
			let fig: BalanceFigure;
			try {
				fig = await fetchOpperBalance(key);
			} catch (err) {
				figureErrors.set(pb.provider, (err as Error).message);
				notifyOnce(ctx, `balance-fetch:${pb.provider}`, `balance refresh failed: ${(err as Error).message}`);
				out.push({ ok: false, note: (err as Error).message });
				continue;
			}
			const live = balanceLiveFigure(fig, balance.refreshMinutes);
			liveFigures.set(pb.provider, live);
			figureErrors.delete(pb.provider);
			cache = undefined;
			// A refusal remembered from a failed call should not outlive the provider saying it is fine.
			const previous = exhausted.get(pb.provider);
			if (!fig.blocked && fig.balanceUsd > 0 && previous && previous.atMs <= live.asOfMs) exhausted.delete(pb.provider);
			const blockedNote = fig.blocked ? `, blocked: ${fig.blockReason ?? "unknown reason"}` : "";
			out.push({ ok: true, figure: live, note: `${live.detail}${blockedNote}` });
		}
		return out;
	}

	/** Hetzner token figures fetch at most once at a time, separately from the other figures. */
	function refreshHetzner(ctx: ExtensionContext, opts: HetznerRefreshOptions = {}): Promise<FigureResult[]> {
		if (hetznerInFlight) return hetznerInFlight;
		hetznerInFlight = doRefreshHetzner(ctx, opts).finally(() => {
			hetznerInFlight = undefined;
		});
		return hetznerInFlight;
	}

	/**
	 * Refreshes every provider whose entry has a `hetzner` block. Without the block nothing is fetched,
	 * not even on a forced refresh. An unset default variable means this machine never configured the
	 * token: the local meter keeps running. An unset non-default variable, a failed fetch and a
	 * configuration error leave the cap unknown.
	 */
	async function doRefreshHetzner(ctx: ExtensionContext, opts: HetznerRefreshOptions): Promise<FigureResult[]> {
		if (!existsSync(CONFIG_PATH)) return [{ ok: false, note: "no config file" }];
		let cfg: BudgetConfig;
		try {
			cfg = await loadConfig(CONFIG_PATH);
		} catch (err) {
			return [{ ok: false, note: (err as Error).message }];
		}
		const out: FigureResult[] = [];
		const known = knownProviders(ctx, cfg);
		for (const pb of cfg.providers) {
			if (!pb.hetzner || !known.has(pb.provider)) continue;
			if (opts.provider !== undefined && opts.provider !== pb.provider) continue;
			const hz = pb.hetzner;
			const age = Date.now() - (hetznerFetchMs.get(pb.provider) ?? 0);
			if (!opts.force && age < (opts.minGapMs ?? hz.refreshMinutes * 60_000)) {
				out.push({ ok: true, note: "figure is fresh" });
				continue;
			}
			const resolved = resolveProjectToken(hz);
			if (!resolved.ok) {
				if (resolved.failOpen) {
					// Never configured here: the local meter stays the figure.
					notifyOnce(ctx, `hetzner-token:${pb.provider}`, `${resolved.why}, so the ${pb.provider} usage is metered from Pi's logs only`, "info");
					out.push({ ok: false, note: `${pb.provider}: ${resolved.why}, no figure fetched` });
				} else {
					figureErrors.set(pb.provider, resolved.why);
					notifyOnce(ctx, `hetzner-token:${pb.provider}`, `${pb.provider} figure unreadable: ${resolved.why}`);
					out.push({ ok: false, note: `${pb.provider}: ${resolved.why}` });
				}
				continue;
			}
			const projectToken = resolved.token;
			const key = await ctx.modelRegistry.getApiKeyForProvider(pb.provider);
			if (!key) {
				figureErrors.set(pb.provider, `no API key for ${pb.provider}`);
				notifyOnce(ctx, `hetzner-key:${pb.provider}`, `no API key for ${pb.provider}, so its usage is not tracked`);
				out.push({ ok: false, note: `no API key for ${pb.provider}` });
				continue;
			}
			// Recorded before the fetch, so a dead endpoint is not retried on every settle.
			hetznerFetchMs.set(pb.provider, Date.now());
			let live: LiveFigure;
			try {
				const source = hz.projectToken !== undefined ? "the projectToken command" : hz.projectTokenEnv;
				const token = pickHetznerToken(await fetchHetznerTokens(projectToken), key, source);
				live = hetznerLiveFigure(token, { usdPerEur: pb.usdPerEur, reset: pb.reset, refreshMinutes: hz.refreshMinutes });
			} catch (err) {
				figureErrors.set(pb.provider, (err as Error).message);
				notifyOnce(ctx, `hetzner-fetch:${pb.provider}`, `${pb.provider} refresh failed: ${(err as Error).message}`);
				out.push({ ok: false, note: (err as Error).message });
				continue;
			}
			liveFigures.set(pb.provider, live);
			figureErrors.delete(pb.provider);
			cache = undefined;
			// A refusal remembered from a failed call should not outlive the provider saying it is fine.
			const previous = exhausted.get(pb.provider);
			if ((live.limitUsd === undefined || live.spendUsd < live.limitUsd) && previous && previous.atMs <= live.asOfMs) exhausted.delete(pb.provider);
			out.push({ ok: true, figure: live, note: `${pb.provider}: ${live.detail}` });
		}
		return out;
	}

	/** Counters fetch at most once at a time, separately from the money figures. */
	function refreshUsage(ctx: ExtensionContext, force = false): Promise<FigureResult[]> {
		if (usageInFlight) return usageInFlight;
		usageInFlight = doRefreshUsage(ctx, force).finally(() => {
			usageInFlight = undefined;
		});
		return usageInFlight;
	}

	/** Refreshes every provider whose entry has a `usage` block. A counter never caps, only displays. */
	async function doRefreshUsage(ctx: ExtensionContext, force: boolean): Promise<FigureResult[]> {
		if (!existsSync(CONFIG_PATH)) return [{ ok: false, note: "no config file" }];
		let cfg: BudgetConfig;
		try {
			cfg = await loadConfig(CONFIG_PATH);
		} catch (err) {
			return [{ ok: false, note: (err as Error).message }];
		}
		const out: FigureResult[] = [];
		const known = knownProviders(ctx, cfg);
		for (const pb of cfg.providers) {
			if (!known.has(pb.provider) || !pb.usage) continue;
			if (!force && Date.now() - (usageFetchMs.get(pb.provider) ?? 0) < pb.usage.refreshMinutes * 60_000) {
				out.push({ ok: true, note: "counter is fresh" });
				continue;
			}
			// Recorded before the work, so an unreachable project is not retried on every settle.
			usageFetchMs.set(pb.provider, Date.now());
			try {
				const fig = await fetchGcpQuotaUsage(pb.usage, monthStartMs(new Date(), pb.reset));
				usageFigures.set(pb.provider, fig);
				cache = undefined;
				out.push({ ok: true, note: `${pb.provider}: ${fig.requests.toLocaleString("en-US")} requests since ${new Date(fig.periodStartMs).toISOString().slice(0, 10)}` });
			} catch (err) {
				notifyOnce(ctx, `usage-fetch:${pb.provider}`, `usage refresh failed: ${(err as Error).message}`);
				out.push({ ok: false, note: (err as Error).message });
			}
		}
		return out;
	}

	async function safeSnapshot(ctx: ExtensionContext): Promise<Snapshot | undefined> {
		try {
			return await currentSnapshot(ctx.modelRegistry.getAll(), (names) => names.filter((n) => hasConfiguredAuth(ctx, n)));
		} catch (err) {
			if (!announced.has("error")) {
				announced.add("error");
				ctx.ui.notify(`budget-routing inactive: ${(err as Error).message}`, "error");
			}
			return undefined;
		}
	}

	/** Route menu: the configured list, or the models Pi's agent settings already point agents at. */
	async function routesFor(ctx: ExtensionContext, snap: Snapshot): Promise<ReturnType<typeof buildRoutes>> {
		let overrides: unknown;
		try {
			overrides = JSON.parse(await readFile(join(AGENT_DIR, "settings.json"), "utf8"));
		} catch {
			overrides = undefined;
		}
		const refs = menuModelRefs(snap.cfg, parseAgentOverrideModels(overrides), ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
		const models = ctx.modelRegistry.getAll();
		return buildRoutes(registeredRefs(refs, registeredProviders(models), (p) => hasConfiguredAuth(ctx, p)), models, snap.statuses, snap.cfg.localModel.subagentRef);
	}

	/** The local model only counts as a fallback while this machine can launch on it. */
	function localRefFor(ctx: ExtensionContext, snap: Snapshot): string | undefined {
		return knownProviders(ctx, snap.cfg).has(snap.cfg.localModel.provider) ? snap.cfg.localModel.subagentRef : undefined;
	}

	/** Provider names from the config, for argument completion. Empty when there is no usable config. */
	async function configuredProviders(): Promise<string[]> {
		if (!existsSync(CONFIG_PATH)) return [];
		try {
			return (await loadConfig(CONFIG_PATH)).providers.map((p) => p.provider);
		} catch {
			return [];
		}
	}

	function monthKey(): string {
		const d = new Date();
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
	}

	pi.on("session_start", async (_event, ctx) => {
		announced.clear();
		compacted.clear();
		pinnedAdvisory = undefined;
		promptStates = undefined;
		void Promise.all([refreshSeats(ctx), refreshBalances(ctx), refreshHetzner(ctx), refreshUsage(ctx)])
			.then(() => refreshStatus(ctx))
			.catch(() => undefined);
	});

	pi.on("session_compact", async () => {
		pinnedAdvisory = undefined;
		promptStates = undefined;
	});

	// /budget shows every tracked provider and its priced routes. /budget <provider> shows that provider's
	// state and per-model usage for the current window, for any provider the session logs have seen.
	pi.registerCommand("budget", {
		description: "Spend and caps for all tracked providers, or per-model usage for one: /budget [provider]",
		getArgumentCompletions: async (prefix) => {
			const names = await configuredProviders();
			const items = names.filter((n) => n.startsWith(prefix.trim())).map((n) => ({ value: n, label: n }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const argv = args.trim().split(/\s+/).filter(Boolean);
			const snap = await safeSnapshot(ctx);
			if (!snap) {
				ctx.ui.notify(`budget-routing: no config at ${CONFIG_PATH}`, "warning");
				return;
			}
			if (argv.length === 0) {
				ctx.ui.notify(costTable(snap.statuses, await routesFor(ctx, snap)), "info");
				return;
			}

			// `/budget clear <provider>` drops a remembered refusal, for a limit that was raised or lifted.
			if (argv[0] === "clear") {
				const name = argv[1];
				if (!name) {
					ctx.ui.notify("budget-routing: /budget clear <provider>", "warning");
					return;
				}
				const had = exhausted.delete(name);
				ctx.ui.notify(had ? `budget-routing: cleared the out-of-budget state for ${name}` : `budget-routing: ${name} was not marked out of budget`, "info");
				await refreshStatus(ctx);
				return;
			}

			const want = argv[0];
			const status = snap.statuses.find((s) => s.provider === want);
			const zone = snap.cfg.providers.find((p) => p.provider === want)?.reset ?? "local";
			const start = monthStartMs(new Date(), zone);
			const rows = await usageSince(SESSIONS_DIR, want, start);
			if (!status && rows.length === 0) {
				const known = [...new Set([...snap.statuses.map((s) => s.provider)])].join(", ");
				ctx.ui.notify(
					snap.skipped.includes(want)
						? `budget-routing: ${want} is configured but this machine has no models or credentials for it, so nothing is tracked for it here. Tracked: ${known}.`
						: `budget-routing: no usage logged for "${want}" this month. Tracked: ${known}. Usage comes from session logs, so a provider shows up once a session has used it.`,
					"warning",
				);
				return;
			}
			const remembered = exhausted.get(want);
			const note = remembered && exhaustionActive(remembered, zone) ? remembered : undefined;
			ctx.ui.notify(usageReport(want, rows, windowLabel(start, zone), status, note, snap.skipped.includes(want)), "info");
		},
	});

	pi.registerCommand("budget-seat", {
		description: "Fetch the GitHub Copilot seat figure now and report it",
		handler: async (_args, ctx) => {
			const results = await refreshSeats(ctx, true);
			const usable = results.filter((r) => r.note !== undefined);
			ctx.ui.notify(usable.map((r) => `${r.ok ? "ok" : "failed"}: ${r.note}`).join(" | ") || "no seat block configured", usable.some((r) => r.ok) ? "info" : "warning");
		},
	});

	pi.registerCommand("budget-balance", {
		description: "Fetch the provider wallet figures now and report them",
		handler: async (_args, ctx) => {
			const results = await refreshBalances(ctx, true);
			const usable = results.filter((r) => r.note !== undefined);
			ctx.ui.notify(usable.map((r) => `${r.ok ? "ok" : "failed"}: ${r.note}`).join(" | ") || "no balance block configured", usable.some((r) => r.ok) ? "info" : "warning");
			await refreshStatus(ctx);
		},
	});

	pi.registerCommand("budget-hetzner", {
		description: "Fetch the Hetzner inference token usage and cap now and report them",
		handler: async (_args, ctx) => {
			const results = await refreshHetzner(ctx, { force: true });
			const usable = results.filter((r) => r.note !== undefined);
			ctx.ui.notify(usable.map((r) => `${r.ok ? "ok" : "failed"}: ${r.note}`).join(" | ") || "no hetzner block configured", usable.some((r) => r.ok) ? "info" : "warning");
			await refreshStatus(ctx);
		},
	});

	pi.registerCommand("budget-usage", {
		description: "Fetch the provider-side request counters now and report them",
		handler: async (_args, ctx) => {
			const results = await refreshUsage(ctx, true);
			const usable = results.filter((r) => r.note !== undefined);
			ctx.ui.notify(usable.map((r) => `${r.ok ? "ok" : "failed"}: ${r.note}`).join(" | ") || "no usage block configured", usable.some((r) => r.ok) ? "info" : "warning");
			await refreshStatus(ctx);
		},
	});

	pi.registerTool({
		name: TOOL_NAME,
		label: "Budget",
		description:
			"Current month-to-date spend, cap state and priced route models for every provider this session is billed on. Read it before routing work to another model.",
		promptSnippet: "Look up provider cap state and the priced model routes before orchestrating subagent work onto another model.",
		promptGuidelines: [
			"Use the budget tool when choosing which provider or model a subagent should run on, or when a subagent launch was rejected for spending a provider over its cap.",
			"Do not re-read the budget tool inside one turn; its numbers only move between turns.",
		],
		parameters: Type.Object({
			action: Type.Optional(Type.String({ description: `"status" for the cap table (default), "models" for the cap table plus the priced route menu` })),
		}),
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const snap = await safeSnapshot(ctx);
			if (!snap) return { content: [{ type: "text", text: `budget-routing: no config at ${CONFIG_PATH}` }], details: undefined };
			const withRoutes = params?.action !== "status";
			const table = costTable(snap.statuses, withRoutes ? await routesFor(ctx, snap) : []);
			return { content: [{ type: "text", text: table }], details: { statuses: snap.statuses } };
		},
	});

	// Nudge the model with the quantized state, and offer the main-session switch at divert.
	pi.on("before_agent_start", async (event, ctx) => {
		// Renew stale external figures (seats, wallets, Hetzner tokens) before snapshotting so a session
		// waking from idle does not transiently report "cap unreadable" before refreshing.
		await Promise.all([refreshSeats(ctx), refreshBalances(ctx), refreshHetzner(ctx)]).catch(() => undefined);
		const snap = await safeSnapshot(ctx);
		updateStatus(ctx, snap);
		if (!snap) return;
		const month = monthKey();

		for (const s of snap.statuses) {
			if (s.observationIgnored) {
				const why = s.figureStale
					? `the wallet figure for ${s.provider} is too old or outside its period, so it is metered from Pi's logs alone. Check the balance fetch.`
					: `the figure for ${s.provider} is from another month and was ignored. Fix the seat fetch, or update observed.asOf.`;
				notifyOnce(ctx, `stale-observation:${s.provider}:${month}`, why);
			}
			if (s.tier !== "ok") {
				const severity = s.tier === "nudge" ? "info" : "warning";
				// Keyed on the cap too: a top-up raises it, and draining twice in one month is two news items.
				const state = s.capUnknown ? `${s.provider} cap unknown` : `${s.provider} budget at ${s.pct}%`;
				notifyOnce(ctx, `${s.tier}:${s.provider}:${s.capUsd ?? month}`, `${state} (${s.tier})`, severity);
			}
		}

		const localRef = localRefFor(ctx, snap);
		let updateMessage: { customType: string; content: string; display: boolean; details: { states: Record<string, string> } } | undefined;

		if (pinnedAdvisory === undefined) {
			const seeded = seedPromptState(ctx.sessionManager?.getBranch?.());
			if (seeded) {
				pinnedAdvisory = seeded.section;
				promptStates = seeded.states;
			}
		}

		if (pinnedAdvisory === undefined) {
			pinnedAdvisory = advisorySection(snap.statuses, localRef, TOOL_NAME);
			promptStates = advisoryStates(snap.statuses);
		} else {
			const diff = advisoryUpdate(promptStates ?? parseAdvisoryStates(pinnedAdvisory), snap.statuses, TOOL_NAME);
			promptStates = diff.next;
			if (diff.message) {
				updateMessage = {
					customType: UPDATE_MESSAGE_TYPE,
					content: diff.message,
					display: false,
					details: { states: Object.fromEntries(diff.next) },
				};
			}
		}

		event.systemPromptOptions.sections = {
			...(event.systemPromptOptions.sections ?? {}),
			[SECTION_TAG]: pinnedAdvisory,
		};

		const mine = snap.statuses.find((s) => s.provider === ctx.model?.provider);
		if (mine?.tier === "divert") {
			const t = snap.cfg.localModel;
			// One offer per state rather than one per prompt: while a provider stays over its cap the
			// confirm would otherwise interrupt every message. A top-up or a reset changes the key.
			const offerKey = `switch-offer:${mine.provider}:${mine.capUsd ?? month}:${mine.exhausted ? "blocked" : mine.capUnknown ? "unknown" : "cap"}`;
			const state = mine.exhausted
				? `${mine.provider} is out of budget (${mine.exhausted.reason})`
				: mine.capUnknown
					? `${mine.provider}'s cap could not be read`
					: `${mine.provider} is at ${mine.pct}% of its cap`;
			const ok =
				!announced.has(offerKey) &&
				(await ctx.ui.confirm(
					"Budget limit reached",
					`${state}. Switch the main session to ${t.provider}/${t.modelId}? Pre-switch compaction ${compacted.get(mine.provider) ? "is done" : "was NOT done"}.`,
				));
			announced.add(offerKey);
			if (ok) {
				const target = ctx.modelRegistry.find(t.provider, t.modelId);
				if (!target) {
					ctx.ui.notify(`Local model ${t.provider}/${t.modelId} is not in the registry`, "error");
				} else if (!(await pi.setModel(target))) {
					ctx.ui.notify("Local model has no authentication configured", "error");
				}
			}
		}
		return updateMessage ? { message: updateMessage } : undefined;
	});

	// Compact while the provider the session is spending still works, before its cap blocks calls.
	pi.on("agent_end", async (_event, ctx) => {
		const snap = await safeSnapshot(ctx);
		if (!snap) return;
		const provider = ctx.model?.provider;
		if (!provider) return;
		const mine = snap.statuses.find((s) => s.provider === provider);
		const step = preSwitchCompactionStep(mine, compacted.get(provider) ?? false);
		if (step.compacted) compacted.set(provider, true);
		else compacted.delete(provider);
		if (!step.compact || !mine) return;
		ctx.ui.notify(`${provider} at ${mine.pct}%: compacting before any switch`, "warning");
		ctx.compact({
			customInstructions: "Keep the current task, decisions, file paths, and open todos. Be compact.",
			onComplete: () => ctx.ui.notify("Pre-switch compaction complete", "info"),
			onError: (err) => {
				compacted.delete(provider);
				ctx.ui.notify(`Pre-switch compaction failed: ${err.message}`, "error");
			},
		});
	});

	// The provider's own refusal is the only ground truth about a real spend limit: a cap configured
	// above it reads low right up until every call fails. A failed assistant message names its provider
	// and carries the error text, so it is read here and remembered until the provider resets.
	pi.on("message_end", async (event, ctx) => {
		const m = event.message as { role?: string; provider?: string; stopReason?: string; errorMessage?: string };
		if (m.role !== "assistant" || !m.provider) return;

		if (m.stopReason !== "error") {
			// A call that worked proves the provider is usable again.
			if (exhausted.delete(m.provider)) void refreshStatus(ctx);
			return;
		}
		// A Hetzner token at its cap answers 429 without saying why, and a rate limit answers the same.
		// The token's own figure decides which one it was, so the status code only triggers a fetch.
		if (/\b429\b/.test(m.errorMessage ?? "")) {
			void refreshHetzner(ctx, { provider: m.provider, minGapMs: HETZNER_FORCED_MIN_GAP_MS })
				.then(() => refreshStatus(ctx))
				.catch(() => undefined);
		}
		const hit = classifyExhaustion(m.errorMessage ?? "");
		if (!hit) return;
		const previous = exhausted.get(m.provider);
		exhausted.set(m.provider, hit);
		if (!previous) {
			const until = hit.untilMs === undefined ? "until it resets" : `until ${new Date(hit.untilMs).toISOString()}`;
			ctx.ui.notify(`budget-routing: ${m.provider} is out of budget (${hit.reason}) ${until}. Launches that would spend it are refused.`, "error");
		}
		void refreshStatus(ctx);
	});

	// Keep the fetched figures current between runs. Off the critical path: the next turn sees it
	// because currentSnapshot() re-reads the config file.
	pi.on("agent_settled", async (_event, ctx) => {
		void Promise.all([refreshSeats(ctx), refreshBalances(ctx), refreshHetzner(ctx), refreshUsage(ctx)])
			.then(() => refreshStatus(ctx))
			.catch(() => undefined);
	});

	// A launch that would spend a provider over its cap is handled per `enforce`. Launches aimed at
	// another provider cost nothing against that cap and are left alone.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "subagent") return undefined;
		const snap = await safeSnapshot(ctx);
		// Recorded whatever `enforce` says: a refusal inside the result is only attributable if the call
		// that made it was seen here.
		if (typeof event.toolCallId === "string")
			launchProviders.set(event.toolCallId, requestedProviders((event as unknown as { input?: unknown }).input, ctx.modelRegistry.getAll(), ctx.model?.provider));
		if (!snap || snap.cfg.enforce === "off") return undefined;

		// A provider with no cap still counts once it refuses: its own limit is the cap. One whose figure
		// cannot be read counts too, because the local tally says nothing about the pooled account.
		const tiers: Record<string, Tier> = {};
		for (const s of snap.statuses) if (s.capUsd !== undefined || s.exhausted || s.capUnknown) tiers[s.provider] = s.tier;

		const plan = applyDivert((event as unknown as { input?: unknown }).input, {
			mode: snap.cfg.enforce,
			localSubagents: snap.cfg.localSubagents,
			subagentRef: snap.cfg.localModel.subagentRef,
			tiers,
			sessionProvider: ctx.model?.provider,
			models: ctx.modelRegistry.getAll(),
		});
		if (plan.rejected.length === 0) return undefined;
		return { block: true, reason: rejectReason(plan, snap.statuses, await routesFor(ctx, snap), localRefFor(ctx, snap)) };
	});

	// The model asks for models exactly when it is about to route work. Prices belong in that answer,
	// not in every prompt.
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "subagent") return undefined;
		const requested = typeof event.toolCallId === "string" ? launchProviders.get(event.toolCallId) : undefined;
		if (typeof event.toolCallId === "string") launchProviders.delete(event.toolCallId);
		// A child run bills a provider without the parent ever seeing its error text, so the refusal is
		// read back out of the launcher's summary.
		const text = Array.isArray(event.content) ? event.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") : "";
		const refusal = requested === undefined ? undefined : attributeRefusal(text, requested);
		if (refusal !== undefined) {
			const previous = exhausted.get(refusal.provider);
			exhausted.set(refusal.provider, refusal.exhaustion);
			if (!previous) {
				const until = refusal.exhaustion.untilMs === undefined ? "until it resets" : `until ${new Date(refusal.exhaustion.untilMs).toISOString()}`;
				ctx.ui.notify(`budget-routing: ${refusal.provider} refused a subagent call (${refusal.exhaustion.reason}) ${until}. Launches that would spend it are refused.`, "error");
			}
			void refreshStatus(ctx);
		}
		const input = (event as unknown as { input?: { action?: unknown } }).input;
		if (typeof input?.action !== "string" || input.action !== "models") return undefined;
		const snap = await safeSnapshot(ctx);
		if (!snap) return undefined;
		const table = costTable(snap.statuses, await routesFor(ctx, snap));
		return {
			content: [...event.content, { type: "text", text: `budget-routing:\n${table}` }],
			structuredContent: event.structuredContent,
		};
	});
}
