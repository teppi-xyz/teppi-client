// Reruns a routed order's choice of seller from the public records and nothing else of ours.

import { runStart } from './run.ts';

const DAY_MS = 86_400_000;
const Z_95 = 1.959963984540054;

// The rule a routed receipt names; a receipt naming another version is not rerun by this one.
export const ROUTING_RULE = {
	version: 6,
	windowDays: 180,
	minCalls: 6,
	minDays: 7,
	minHeldOut: 5,
	maxTries: 3,
	tieShare: 0.05,
	explorePer100: 10,
	slowMads: 3,
	recentDays: 28,
	recentCalls: 4,
	recentCleanCalls: 2,
} as const;

// Up to rule 5 a seller was read over 30 days and ranked on 10 calls; the rest never moved.
const windowOf = (version: number) => (version >= 6 ? ROUTING_RULE.windowDays : 30);
const minCallsOf = (version: number) => (version >= 6 ? ROUTING_RULE.minCalls : 10);

// What the rule saw, as `plan.routing` on a signed order receipt carries it.
export type RoutingSnapshot = {
	readonly version: number;
	readonly as_of: string;
	readonly ranked: readonly {
		readonly capability_id: string;
		readonly price: string;
		readonly group: string;
		readonly calls: number;
		readonly lower: number;
		readonly median_latency_ms: number | null;
	}[];
	readonly unranked: readonly { readonly capability_id: string; readonly why: string }[];
	readonly refused: readonly string[];
	readonly draw?: number;
};

// One line of `/v1/market/records`, as much of it as the rule reads.
export type RecordLine = {
	readonly capability_id: string;
	readonly source: string;
	readonly observed_at: string;
	readonly liveness: number | null;
	readonly correctness: number | null;
	readonly latency_ms: number | null;
	readonly corrected: boolean;
};

export type Seen = {
	readonly capabilityId: string;
	readonly observedAt: number;
	readonly passed: boolean;
	readonly heldOut: boolean;
	readonly probe: boolean;
	readonly latencyMs: number | null;
};

export type Seller = {
	readonly capabilityId: string;
	readonly price: string;
	readonly group: string;
};

export type RankedSeller = Seller & {
	readonly calls: number;
	readonly lower: number;
	readonly score: number;
	readonly medianLatencyMs: number | null;
};

export type ShortSeller = { readonly capabilityId: string; readonly why: string };

export const CHANGED_NOTHING_SINCE = 'changed on its newest probe, nothing since';

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

export function wilsonLower(pHat: number, n: number): number {
	if (n <= 0) return 0;
	const p = clamp01(pHat);
	const zz = Z_95 * Z_95;
	const margin = Z_95 * Math.sqrt((p * (1 - p)) / n + zz / (4 * n * n));
	return clamp01((p + zz / (2 * n) - margin) / (1 + zz / n));
}

// Money is a decimal string read as whole millionths, never as a float.
function micro(price: string): bigint {
	if (!/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(price)) throw new Error(`not a price: ${price}`);
	const [whole = '0', fraction = ''] = price.split('.');
	return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}

function median(values: readonly number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? null;
}

// The record's lines read the way the router reads its own rows: a corrected one is left out.
export function seenIn(records: readonly RecordLine[], ids: ReadonlySet<string>): Seen[] {
	return records
		.filter((r) => ids.has(r.capability_id) && !r.corrected)
		.map((r) => ({
			capabilityId: r.capability_id,
			observedAt: Date.parse(r.observed_at),
			passed: (r.liveness ?? 0) >= 1 && (r.correctness === null || r.correctness >= 1),
			heldOut: r.source === 'probe' && r.correctness !== null,
			probe: r.source === 'probe',
			latencyMs: r.latency_ms,
		}));
}

// The calls since the probes last showed a confirmed change, or null when none came since.
export function sinceChange<T extends Seen>(
	mine: readonly T[],
	version: number = ROUTING_RULE.version,
): { readonly calls: readonly T[]; readonly changed: boolean } | null {
	const probes = [...mine]
		.filter((e) => e.probe)
		.sort((a, b) => a.observedAt - b.observedAt || Number(a.passed) - Number(b.passed));
	const { start, restarts } = runStart(
		probes.map((e) => !e.passed),
		version >= 3,
	);
	if (restarts === 0) return { calls: mine, changed: false };
	const first = probes[start];
	if (first === undefined) return null;
	return { calls: mine.filter((e) => e.observedAt >= first.observedAt), changed: true };
}

const byLatency = (a: RankedSeller, b: RankedSeller) =>
	(a.medianLatencyMs ?? Number.POSITIVE_INFINITY) - (b.medianLatencyMs ?? Number.POSITIVE_INFINITY);
const byId = (a: RankedSeller, b: RankedSeller) =>
	a.capabilityId < b.capabilityId ? -1 : a.capabilityId > b.capabilityId ? 1 : 0;

// Sellers whose median latency sits far past the others', read only when three or more have one.
export function slowOutliers(ranked: readonly RankedSeller[]): ReadonlySet<string> {
	const times = ranked.flatMap((r) => (r.medianLatencyMs === null ? [] : [r.medianLatencyMs]));
	if (times.length < 3) return new Set();
	const mid = median(times) ?? 0;
	const mad = Math.max(median(times.map((t) => Math.abs(t - mid))) ?? 0, mid / 10);
	const line = mid + ROUTING_RULE.slowMads * mad;
	return new Set(
		ranked
			.filter((r) => r.medianLatencyMs !== null && r.medianLatencyMs > line)
			.map((r) => r.capabilityId),
	);
}

// Rule 4: the tie with the best score led by the fastest, a draw under ten leads with another.
export function orderSellers(ranked: readonly RankedSeller[], draw: number | null): RankedSeller[] {
	const sorted = [...ranked].sort((a, b) => b.score - a.score || byLatency(a, b) || byId(a, b));
	const slow = slowOutliers(sorted);
	const quick = sorted.filter((r) => !slow.has(r.capabilityId));
	const best = quick[0];
	if (best === undefined) return sorted;
	const tie = quick
		.filter((r) => r.score >= best.score * (1 - ROUTING_RULE.tieShare))
		.sort((a, b) => {
			const pa = micro(a.price);
			const pb = micro(b.price);
			return byLatency(a, b) || (pa < pb ? -1 : pa > pb ? 1 : 0) || byId(a, b);
		});
	if (draw !== null && draw < ROUTING_RULE.explorePer100 && tie.length > 1) {
		const [lead] = tie.splice(1 + (draw % (tie.length - 1)), 1);
		if (lead !== undefined) tie.unshift(lead);
	}
	const rest = quick.filter((r) => !tie.includes(r));
	return [...tie, ...rest, ...sorted.filter((r) => slow.has(r.capabilityId))];
}

// Rule 6: older calls stand only while recent ones agree, or this says why they do not.
function recentShort(calls: readonly Seen[], now: number): string | null {
	const { recentDays, recentCalls, recentCleanCalls } = ROUTING_RULE;
	const recent = calls.filter((e) => e.observedAt > now - recentDays * DAY_MS);
	const passed = recent.filter((e) => e.passed).length;
	const clean = recent.length >= recentCleanCalls && passed === recent.length;
	if (clean || (recent.length >= recentCalls && passed > 0)) return null;
	return `${calls.length} calls, ${passed} of ${recent.length} passed in the last ${recentDays} days`;
}

// The lower bound of the share that passed, per dollar; ties go to the faster, then the id.
export function rankSellers(
	sellers: readonly Seller[],
	seen: readonly Seen[],
	now: number,
	version: number = ROUTING_RULE.version,
	draw: number | null = null,
): { readonly ranked: RankedSeller[]; readonly short: ShortSeller[] } {
	const since = now - windowOf(version) * DAY_MS;
	const ranked: RankedSeller[] = [];
	const short: ShortSeller[] = [];
	for (const s of sellers) {
		const window = seen.filter(
			(e) => e.capabilityId === s.capabilityId && e.observedAt > since && e.observedAt <= now,
		);
		// Rule 1 read the whole window; from rule 2 a seller is read as it is since it last changed.
		const run = version >= 2 ? sinceChange(window, version) : { calls: window, changed: false };
		if (run === null) {
			short.push({ capabilityId: s.capabilityId, why: CHANGED_NOTHING_SINCE });
			continue;
		}
		const mine = run.calls;
		const times = mine.map((e) => e.observedAt);
		const span = times.length === 0 ? 0 : (Math.max(...times) - Math.min(...times)) / DAY_MS;
		const heldOut = mine.filter((e) => e.heldOut).length;
		if (
			mine.length < minCallsOf(version) ||
			span < ROUTING_RULE.minDays ||
			heldOut < ROUTING_RULE.minHeldOut
		) {
			const counted = `${mine.length} calls over ${span.toFixed(1)} days, ${heldOut} held out`;
			const why = run.changed ? `${counted} since its last change` : counted;
			short.push({ capabilityId: s.capabilityId, why });
			continue;
		}
		const passed = mine.filter((e) => e.passed).length;
		// From rule 5 a seller none of whose counted calls passed is not ranked, however many.
		if (version >= 5 && passed === 0) {
			const why = `0 of ${mine.length} calls passed${run.changed ? ' since its last change' : ''}`;
			short.push({ capabilityId: s.capabilityId, why });
			continue;
		}
		const unconfirmed = version >= 6 ? recentShort(mine, now) : null;
		if (unconfirmed !== null) {
			short.push({ capabilityId: s.capabilityId, why: unconfirmed });
			continue;
		}
		const lower = wilsonLower(passed / mine.length, mine.length);
		const price = micro(s.price);
		const timedFrom = version >= 6 ? now - ROUTING_RULE.recentDays * DAY_MS : since;
		const latencies = mine.flatMap((e) =>
			e.latencyMs === null || e.observedAt <= timedFrom ? [] : [e.latencyMs],
		);
		ranked.push({
			...s,
			calls: mine.length,
			lower,
			score: price > 0n ? lower / Number(price) : 0,
			medianLatencyMs: median(latencies),
		});
	}
	if (version >= 4) return { ranked: orderSellers(ranked, draw), short };
	ranked.sort((a, b) => b.score - a.score || byLatency(a, b) || byId(a, b));
	return { ranked, short };
}

// Best first, then the best of a host not yet tried, so a second try leaves a failing upstream.
export function triesFrom(ranked: readonly RankedSeller[]): RankedSeller[] {
	const order: RankedSeller[] = [];
	const hosts = new Set<string>();
	for (const r of ranked) {
		if (order.length === 0 || !hosts.has(r.group)) {
			order.push(r);
			hosts.add(r.group);
		}
	}
	for (const r of ranked) if (!order.includes(r)) order.push(r);
	return order.slice(0, ROUTING_RULE.maxTries);
}

export type Rerun = { readonly agrees: boolean; readonly lines: readonly string[] };

const mark = (same: boolean) => (same ? 'same' : 'DIFF');

function rerunRanked(routing: RoutingSnapshot, seen: readonly Seen[], asOf: number) {
	const sellers = routing.ranked.map((r) => ({
		capabilityId: r.capability_id,
		price: r.price,
		group: r.group,
	}));
	const { ranked } = rankSellers(sellers, seen, asOf, routing.version, routing.draw ?? null);
	const lines: string[] = [];
	let agrees = true;
	for (const said of routing.ranked) {
		const got = ranked.find((r) => r.capabilityId === said.capability_id);
		const lower = got === undefined ? null : Number(got.lower.toFixed(6));
		const same = got !== undefined && got.calls === said.calls && lower === said.lower;
		agrees &&= same;
		const shown = got === undefined ? 'not ranked' : `${got.calls} calls, lower ${lower}`;
		lines.push(
			`  ${mark(same)}  ${said.capability_id}  receipt ${said.calls} calls, lower ${said.lower}; record ${shown}`,
		);
	}
	return { agrees, lines, first: triesFrom(ranked)[0]?.capabilityId };
}

// A seller short of evidence is checked to be still short, since its price never entered a score.
function rerunShort(routing: RoutingSnapshot, seen: readonly Seen[], asOf: number) {
	const sellers = routing.unranked.map((u) => ({
		capabilityId: u.capability_id,
		price: '1',
		group: u.capability_id,
	}));
	const { short } = rankSellers(sellers, seen, asOf, routing.version);
	const lines: string[] = [];
	let agrees = true;
	for (const said of routing.unranked) {
		const still = short.find((u) => u.capabilityId === said.capability_id);
		const same = still !== undefined && still.why === said.why;
		agrees &&= same;
		lines.push(
			`  ${mark(same)}  ${said.capability_id}  short: receipt ${said.why}; record ${still?.why ?? 'would rank'}`,
		);
	}
	return { agrees, lines };
}

// Every figure the receipt states is recounted; one that differs fails the rerun.
export function rerunRouting(
	routing: RoutingSnapshot,
	firstTried: string | null,
	records: readonly RecordLine[],
): Rerun {
	if (routing.version < 1 || routing.version > ROUTING_RULE.version) {
		const why = `routing ${routing.version} is not the rule this reruns (${ROUTING_RULE.version})`;
		return { agrees: false, lines: [why] };
	}
	const asOf = Date.parse(routing.as_of);
	const ids = new Set([
		...routing.ranked.map((r) => r.capability_id),
		...routing.unranked.map((u) => u.capability_id),
	]);
	const seen = seenIn(records, ids);
	const ranked = rerunRanked(routing, seen, asOf);
	const short = rerunShort(routing, seen, asOf);
	const rule = ROUTING_RULE;
	const lines = [
		`routing ${routing.version} as of ${routing.as_of}`,
		`ranked only with ${minCallsOf(routing.version)} calls over ${rule.minDays} days, ${rule.minHeldOut} held out`,
		...ranked.lines,
		...short.lines,
		...routing.refused.map((why) => `  left out by the routing rule: ${why}`),
	];
	const sameFirst = firstTried === null || ranked.first === firstTried;
	if (firstTried !== null) lines.push(`${mark(sameFirst)}  first seller tried: ${firstTried}`);
	return { agrees: ranked.agrees && short.agrees && sameFirst, lines };
}

type OrderReceipt = {
	readonly plan?: {
		readonly routing?: RoutingSnapshot | null;
		readonly steps?: readonly {
			readonly attempt: number;
			readonly capability: { readonly id: string };
		}[];
	} | null;
};

// The receipt and the records file as of its instant, both read from the public api, then rerun.
export async function explainOrder(
	orderId: string,
	options: { readonly origin?: string; readonly fetch?: typeof fetch } = {},
): Promise<Rerun> {
	const get = options.fetch ?? fetch;
	const origin = options.origin ?? 'https://api.teppi.xyz';
	const receipt = (await (await get(`${origin}/v1/orders/${orderId}`)).json()) as OrderReceipt;
	const routing = receipt.plan?.routing;
	if (routing === undefined || routing === null) {
		const why = `${orderId} names no routing: only a call the record chooses a seller for does`;
		return { agrees: false, lines: [why] };
	}
	const first = receipt.plan?.steps?.find((s) => s.attempt === 1)?.capability.id ?? null;
	const asOf = encodeURIComponent(routing.as_of);
	const body = await (await get(`${origin}/v1/market/records?as_of=${asOf}`)).text();
	const records = body
		.split('\n')
		.filter((l) => l.trim() !== '')
		.map((l) => JSON.parse(l) as RecordLine);
	return rerunRouting(routing, first, records);
}
