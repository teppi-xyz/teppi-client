// What counts as delivered, fixed before paying, judged alike by whoever holds the answer.

import { sha256Hex } from './delivery.ts';
import { canonical } from './index.ts';

export const ACCEPTANCE = 'teppi.acceptance.v1';
export const VERDICT = 'teppi.acceptance-verdict.v1';
export const ACCEPTANCE_HEADER = 'x-teppi-acceptance';

export const MAX_CHECKS = 8;
// Each of these asks outside sources, so a document holds fewer of them.
export const MAX_SOURCED = 4;
export const MAX_INPUTS = 32;

type Scalar = string | number | boolean | null;
type TypeName = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

// The part of JSON Schema two implementations agree on; any other keyword is refused, not skipped.
export type Shape = {
	readonly type?: TypeName;
	readonly properties?: Readonly<Record<string, Shape>>;
	readonly required?: readonly string[];
	readonly additionalProperties?: boolean;
	readonly items?: Shape;
	readonly minItems?: number;
	readonly maxItems?: number;
	readonly enum?: readonly Scalar[];
};

export type ShapeCheck = { readonly kind: 'shape'; readonly at: string; readonly schema: Shape };
export type PriceAsset = 'BTC' | 'ETH' | 'SOL';
export type SpotCheck = {
	readonly kind: 'spot_price';
	readonly at: string;
	readonly asset: PriceAsset;
	// The share the answer may sit away from the median, as a decimal string.
	readonly within: string;
};
export type ChainRead =
	| { readonly what: 'native_balance'; readonly address: string }
	| { readonly what: 'erc20_balance'; readonly token: string; readonly address: string }
	| { readonly what: 'erc20_supply'; readonly token: string };
export type ChainNetwork = 'eip155:8453' | 'eip155:1';
export type ChainCheck = {
	readonly kind: 'chain_value';
	readonly at: string;
	readonly network: ChainNetwork;
	readonly read: ChainRead;
	// A block fixed now, or one the answer names and that may be no older than this at delivery.
	readonly block: number | { readonly at: string; readonly max_age_seconds: number };
	// How many decimals the answer is written with; absent, it is in the smallest unit.
	readonly decimals?: number;
	readonly within?: string;
};
export type Check = ShapeCheck | SpotCheck | ChainCheck;
export type Acceptance = { readonly schema: typeof ACCEPTANCE; readonly checks: readonly Check[] };

export class NotAcceptance extends Error {}

const POINTER = /^(\/([^~/]|~[01])*)*$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const SHARE = /^0\.\d{1,6}$/;
const SHA = /^sha256:[0-9a-f]{64}$/;
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

type Obj = Record<string, unknown>;

function obj(v: unknown, where: string, allowed: readonly string[]): Obj {
	if (typeof v !== 'object' || v === null || Array.isArray(v)) {
		throw new NotAcceptance(`${where} is an object`);
	}
	// A keyword nobody here reads would pass unheld, so it stops the document instead.
	const stray = Object.keys(v).find((k) => !allowed.includes(k));
	if (stray !== undefined) throw new NotAcceptance(`${where} has ${stray}, which nothing checks`);
	return v as Obj;
}

const need = (ok: boolean, why: string) => {
	if (!ok) throw new NotAcceptance(why);
};
const isCount = (v: unknown, most: number): v is number =>
	Number.isInteger(v) && (v as number) >= 0 && (v as number) <= most;
const isPointer = (v: unknown): v is string => typeof v === 'string' && POINTER.test(v);
const isAddress = (v: unknown): v is string => typeof v === 'string' && ADDRESS.test(v);
const isShare = (v: unknown): v is string =>
	typeof v === 'string' && SHARE.test(v) && Number(v) > 0 && Number(v) <= 0.1;

const SHAPE_KEYS = [
	'type',
	'properties',
	'required',
	'additionalProperties',
	'items',
	'minItems',
	'maxItems',
	'enum',
];

function readShape(v: unknown, depth = 0): void {
	need(depth <= 16, 'a schema nests at most 16 deep');
	const s = obj(v, 'a schema', SHAPE_KEYS);
	if (s.type !== undefined) need(TYPES.has(s.type as string), 'type is one json type name');
	if (s.properties !== undefined) {
		const p = s.properties;
		need(typeof p === 'object' && p !== null && !Array.isArray(p), 'properties is an object');
		for (const inner of Object.values(p as Obj)) readShape(inner, depth + 1);
	}
	if (s.required !== undefined) {
		const r = s.required;
		need(Array.isArray(r) && r.every((k) => typeof k === 'string'), 'required is a list of names');
	}
	if (s.additionalProperties !== undefined) {
		need(typeof s.additionalProperties === 'boolean', 'additionalProperties is true or false');
	}
	if (s.items !== undefined) readShape(s.items, depth + 1);
	for (const k of ['minItems', 'maxItems']) {
		if (s[k] !== undefined) need(isCount(s[k], 1_000_000), `${k} is a count`);
	}
	if (s.enum !== undefined) {
		const scalar = (e: unknown) =>
			e === null ||
			typeof e === 'string' ||
			typeof e === 'boolean' ||
			(Number.isSafeInteger(e) && !Object.is(e, -0));
		const fine = Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every(scalar);
		need(fine, 'enum lists strings, whole numbers, true, false or null');
	}
}

function readChain(v: unknown): void {
	const c = obj(v, 'a chain_value check', [
		'kind',
		'at',
		'network',
		'read',
		'block',
		'decimals',
		'within',
	]);
	need(isPointer(c.at), 'at is a json pointer');
	need(
		c.network === 'eip155:8453' || c.network === 'eip155:1',
		'network is eip155:8453 or eip155:1',
	);
	const what = (c.read as Obj | null | undefined)?.what;
	if (what === 'native_balance') {
		const r = obj(c.read, 'read', ['what', 'address']);
		need(isAddress(r.address), 'address is 0x and 40 lower case hex digits');
	} else if (what === 'erc20_balance') {
		const r = obj(c.read, 'read', ['what', 'token', 'address']);
		const fine = isAddress(r.token) && isAddress(r.address);
		need(fine, 'token and address are 0x and 40 lower case hex digits');
	} else if (what === 'erc20_supply') {
		const r = obj(c.read, 'read', ['what', 'token']);
		need(isAddress(r.token), 'token is 0x and 40 lower case hex digits');
	} else throw new NotAcceptance('read.what is native_balance, erc20_balance or erc20_supply');
	if (typeof c.block !== 'number') {
		const b = obj(c.block, 'block', ['at', 'max_age_seconds']);
		need(isPointer(b.at), 'block.at is a json pointer');
		need(isCount(b.max_age_seconds, 86_400), 'block.max_age_seconds is at most a day');
	} else need(isCount(c.block, 1e12), 'block is a height');
	if (c.decimals !== undefined) need(isCount(c.decimals, 36), 'decimals is 0 to 36');
	if (c.within !== undefined) need(isShare(c.within), 'within is a share above 0 and up to 0.1');
}

// Throws on anything it would not hold an answer to, so no condition is ever silently dropped.
export function readAcceptance(v: unknown): Acceptance {
	const doc = obj(v, 'an acceptance', ['schema', 'checks']);
	need(doc.schema === ACCEPTANCE, `schema is ${ACCEPTANCE}`);
	const checks = doc.checks;
	if (!Array.isArray(checks) || checks.length === 0 || checks.length > MAX_CHECKS) {
		throw new NotAcceptance(`checks is a list of 1 to ${MAX_CHECKS}`);
	}
	for (const c of checks) {
		const kind = (c as Obj | null)?.kind;
		if (kind === 'shape') {
			const s = obj(c, 'a shape check', ['kind', 'at', 'schema']);
			need(isPointer(s.at), 'at is a json pointer');
			readShape(s.schema);
		} else if (kind === 'spot_price') {
			const s = obj(c, 'a spot_price check', ['kind', 'at', 'asset', 'within']);
			need(isPointer(s.at), 'at is a json pointer');
			need(s.asset === 'BTC' || s.asset === 'ETH' || s.asset === 'SOL', 'asset is BTC, ETH or SOL');
			need(isShare(s.within), 'within is a share above 0 and up to 0.1');
		} else if (kind === 'chain_value') readChain(c);
		else throw new NotAcceptance('kind is shape, spot_price or chain_value');
	}
	const sourced = checks.filter((c) => (c as Check).kind !== 'shape').length;
	need(sourced <= MAX_SOURCED, `at most ${MAX_SOURCED} checks read an outside source`);
	return v as Acceptance;
}

// Both sides name the same conditions by this, whatever order the keys were written in.
export const acceptanceId = async (a: Acceptance): Promise<string> =>
	`sha256:${await sha256Hex(canonical(readAcceptance(a)))}`;

// How a call bought through Teppi carries its conditions, sent on the quote and the paid request.
export function acceptanceHeader(a: Acceptance): string {
	const bytes = new TextEncoder().encode(canonical(readAcceptance(a)));
	return btoa(String.fromCharCode(...bytes));
}

export function fromAcceptanceHeader(value: string): Acceptance {
	let doc: unknown;
	try {
		const bytes = Uint8Array.from(atob(value.trim()), (c) => c.charCodeAt(0));
		doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
	} catch {
		throw new NotAcceptance('the header is base64 of the acceptance as json');
	}
	return readAcceptance(doc);
}

// A number kept as it was written, since a balance in the smallest unit does not fit a float.
class Num {
	readonly text: string;
	constructor(text: string) {
		this.text = text;
	}
}
type Node = string | boolean | null | Num | readonly Node[] | Map<string, Node>;

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const MAX_DEPTH = 64;
const MAX_DIGITS = 100;

class Unreadable extends Error {}

function readableNumber(text: string): boolean {
	const exponent = /[eE]([+-]?\d+)$/.exec(text)?.[1];
	return text.length <= MAX_DIGITS && Math.abs(Number(exponent ?? 0)) <= MAX_DIGITS;
}

// Refuses a repeated key and very deep nesting, where parsers in other languages part ways.
function parse(text: string): Node {
	let i = 0;
	const space = () => {
		while (i < text.length && ' \t\n\r'.includes(text[i] as string)) i++;
	};
	const string = (): string => {
		const start = i++;
		while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
		return JSON.parse(text.slice(start, ++i)) as string;
	};
	const list = (depth: number): Node[] => {
		const out: Node[] = [];
		i++;
		space();
		if (text[i] === ']') {
			i++;
			return out;
		}
		for (;;) {
			out.push(value(depth + 1));
			space();
			const c = text[i++];
			if (c === ']') return out;
			if (c !== ',') throw new Unreadable();
		}
	};
	const map = (depth: number): Map<string, Node> => {
		const out = new Map<string, Node>();
		i++;
		space();
		if (text[i] === '}') {
			i++;
			return out;
		}
		for (;;) {
			space();
			if (text[i] !== '"') throw new Unreadable();
			const key = string();
			space();
			if (text[i++] !== ':' || out.has(key)) throw new Unreadable();
			out.set(key, value(depth + 1));
			space();
			const c = text[i++];
			if (c === '}') return out;
			if (c !== ',') throw new Unreadable();
		}
	};
	const value = (depth: number): Node => {
		if (depth > MAX_DEPTH) throw new Unreadable();
		space();
		const c = text[i];
		if (c === '{') return map(depth);
		if (c === '[') return list(depth);
		if (c === '"') return string();
		for (const [word, is] of [
			['true', true],
			['false', false],
			['null', null],
		] as const) {
			if (text.startsWith(word, i)) {
				i += word.length;
				return is;
			}
		}
		NUMBER.lastIndex = i;
		const n = NUMBER.exec(text)?.[0];
		if (n === undefined || !readableNumber(n)) throw new Unreadable();
		i += n.length;
		return new Num(n);
	};
	const whole = value(1);
	space();
	if (i !== text.length) throw new Unreadable();
	return whole;
}

function parsed(body: string | Uint8Array): Node | undefined {
	try {
		const text =
			typeof body === 'string'
				? body
				: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
		return parse(text);
	} catch {
		return undefined;
	}
}

function at(node: Node, pointer: string): Node | undefined {
	let here: Node | undefined = node;
	for (const raw of pointer.split('/').slice(1)) {
		const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
		if (here instanceof Map) here = here.get(key);
		else if (Array.isArray(here))
			here = /^(0|[1-9]\d{0,8})$/.test(key) ? here[Number(key)] : undefined;
		else return undefined;
	}
	return here;
}

// An exact fraction, so no comparison here ever goes through a float.
type Frac = { readonly n: bigint; readonly d: bigint };

const WRITTEN = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

function fracOf(text: string): Frac {
	const [, sign, whole, part = '', exp = '0'] = WRITTEN.exec(text) as RegExpExecArray;
	const n = BigInt(`${sign}${whole}${part}`);
	const shift = Number(exp) - part.length;
	return shift >= 0 ? { n: n * 10n ** BigInt(shift), d: 1n } : { n, d: 10n ** BigInt(-shift) };
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

function numberAt(node: Node, pointer: string): Frac | null {
	const v = at(node, pointer);
	if (v instanceof Num) return fracOf(v.text);
	const fine = typeof v === 'string' && v.length <= MAX_DIGITS && DECIMAL.test(v);
	return fine ? fracOf(v) : null;
}

const abs = (x: bigint) => (x < 0n ? -x : x);

// Whether x sits within a share of the truth, both ends counted in.
function near(x: Frac, truth: Frac, share: Frac): boolean {
	const gap = abs(x.n * truth.d - truth.n * x.d) * share.d;
	return gap <= share.n * abs(truth.n) * x.d;
}

const whole = (f: Frac) => f.n % f.d === 0n;

function fits(v: Node, s: Shape): boolean {
	const isMap = v instanceof Map;
	const isList = Array.isArray(v);
	if (s.type !== undefined) {
		const is: Record<TypeName, boolean> = {
			object: isMap,
			array: isList,
			string: typeof v === 'string',
			number: v instanceof Num,
			integer: v instanceof Num && whole(fracOf(v.text)),
			boolean: typeof v === 'boolean',
			null: v === null,
		};
		if (!is[s.type]) return false;
	}
	if (s.enum !== undefined && !s.enum.some((e) => same(v, e))) return false;
	if (v instanceof Map) {
		if (s.required?.some((k) => !v.has(k))) return false;
		for (const [k, inner] of v) {
			const held = Object.hasOwn(s.properties ?? {}, k) ? s.properties?.[k] : undefined;
			if (held === undefined ? s.additionalProperties === false : !fits(inner, held)) return false;
		}
	}
	if (Array.isArray(v)) {
		if (v.length < (s.minItems ?? 0) || v.length > (s.maxItems ?? v.length)) return false;
		if (s.items !== undefined && !v.every((x) => fits(x, s.items as Shape))) return false;
	}
	return true;
}

function same(v: Node, e: Scalar): boolean {
	if (typeof e !== 'number') return v === e;
	if (!(v instanceof Num)) return false;
	const f = fracOf(v.text);
	return f.n === BigInt(e) * f.d;
}

export type SpotReads = {
	// Unix seconds of the last whole minute before delivery, which every source can be asked again.
	readonly minute: number;
	readonly closes: readonly { readonly source: string; readonly value: string | null }[];
};
export type ChainReads = {
	readonly block: number;
	readonly nodes: readonly {
		readonly source: string;
		readonly hash: string | null;
		readonly timestamp: number | null;
		readonly value: string | null;
	}[];
};
export type Reads = SpotReads | ChainReads | null;

export type Why =
	| 'holds'
	| 'unreadable'
	| 'shape_miss'
	| 'no_number'
	| 'outside'
	| 'sources_disagree'
	| 'no_block'
	| 'block_too_old'
	| 'nodes_disagree'
	| 'differs';
export type Result = 'pass' | 'fail' | 'unknown';
export type Judged = {
	readonly kind: Check['kind'];
	readonly result: Result;
	readonly why: Why;
	readonly reads: Reads;
};
export type Status = 'accepted' | 'rejected' | 'unknown';
export type Verdict = {
	readonly schema: typeof VERDICT;
	readonly acceptance: string;
	readonly body: string;
	readonly delivered_at: string;
	readonly status: Status;
	readonly checks: readonly Judged[];
	// Verdicts on the deliveries this one was made from, by id, as whoever asked declared them.
	readonly made_from: readonly string[];
};

const WHEN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;

function secondsOf(iso: string): number {
	const ms = WHEN.test(iso) ? Date.parse(iso) : Number.NaN;
	// A day that does not exist rolls into the next month here and is refused elsewhere.
	const real = !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === iso.slice(0, 19);
	if (!real) throw new NotAcceptance('delivered_at is ISO 8601 in UTC');
	return Math.floor(ms / 1000);
}

// The last minute that had closed when the answer came, so its close no longer moves.
export const minuteBefore = (seconds: number): number => (Math.floor(seconds / 60) - 1) * 60;

export const MIN_CLOSES = 3;
const MAX_SPREAD: Frac = { n: 3n, d: 1000n };

function medianOf(values: readonly string[]): Frac | null {
	const f = values.filter((v) => DECIMAL.test(v)).map(fracOf);
	const good = f.filter((x) => x.n > 0n);
	if (good.length < MIN_CLOSES) return null;
	good.sort((a, b) => {
		const c = a.n * b.d - b.n * a.d;
		return c < 0n ? -1 : c > 0n ? 1 : 0;
	});
	const mid = good.length >> 1;
	const hi = good[mid] as Frac;
	const lo = good.length % 2 === 1 ? hi : (good[mid - 1] as Frac);
	const median = { n: lo.n * hi.d + hi.n * lo.d, d: 2n * lo.d * hi.d };
	const first = good[0] as Frac;
	const last = good[good.length - 1] as Frac;
	const spread = (last.n * first.d - first.n * last.d) * median.d * MAX_SPREAD.d;
	return spread <= MAX_SPREAD.n * median.n * first.d * last.d ? median : null;
}

type Said = readonly [Result, Why];

function judgeSpot(c: SpotCheck, node: Node, reads: SpotReads | null): Said {
	const x = numberAt(node, c.at);
	if (x === null) return ['fail', 'no_number'];
	const closes = (reads?.closes ?? []).map((r) => r.value).filter((v) => v !== null);
	const median = medianOf(closes);
	if (median === null) return ['unknown', 'sources_disagree'];
	return near(x, median, fracOf(c.within)) ? ['pass', 'holds'] : ['fail', 'outside'];
}

function blockOf(c: ChainCheck, node: Node): number | null {
	if (typeof c.block === 'number') return c.block;
	const f = numberAt(node, c.block.at);
	return f === null || !whole(f) || f.n < 0n || f.n / f.d > 1_000_000_000_000n
		? null
		: Number(f.n / f.d);
}

function judgeChain(c: ChainCheck, node: Node, reads: ChainReads | null, at: number): Said {
	const x = numberAt(node, c.at);
	if (x === null) return ['fail', 'no_number'];
	const block = blockOf(c, node);
	if (block === null) return ['fail', 'no_block'];
	const [a, b] = reads?.nodes ?? [];
	const agreed =
		reads?.block === block &&
		reads.nodes.length === 2 &&
		a?.hash != null &&
		a.value !== null &&
		a.timestamp !== null &&
		a.hash === b?.hash &&
		a.value === b.value &&
		a.timestamp === b.timestamp;
	if (!agreed || a.value === null || a.timestamp === null) return ['unknown', 'nodes_disagree'];
	if (typeof c.block !== 'number' && at - a.timestamp > c.block.max_age_seconds) {
		return ['fail', 'block_too_old'];
	}
	const truth = { n: BigInt(a.value), d: 10n ** BigInt(c.decimals ?? 0) };
	const share = c.within === undefined ? { n: 0n, d: 1n } : fracOf(c.within);
	return near(x, truth, share) ? ['pass', 'holds'] : ['fail', 'differs'];
}

// Pure: the same conditions, bytes, time and reads give the same verdict wherever it is run.
export async function judge(
	acceptance: Acceptance,
	body: string | Uint8Array,
	given: {
		readonly deliveredAt: string;
		readonly reads: readonly Reads[];
		readonly madeFrom?: readonly string[];
	},
): Promise<Verdict> {
	const id = await acceptanceId(acceptance);
	const seconds = secondsOf(given.deliveredAt);
	const madeFrom = given.madeFrom ?? [];
	const listed = madeFrom.length <= MAX_INPUTS && madeFrom.every((m) => SHA.test(m));
	need(listed, `made_from is at most ${MAX_INPUTS} verdict ids`);
	const node = parsed(body);
	const checks = acceptance.checks.map((c, i): Judged => {
		const reads = given.reads[i] ?? null;
		const [result, why]: Said =
			node === undefined
				? ['fail', 'unreadable']
				: c.kind === 'shape'
					? shapeSaid(c, node)
					: c.kind === 'spot_price'
						? judgeSpot(c, node, reads as SpotReads | null)
						: judgeChain(c, node, reads as ChainReads | null, seconds);
		return { kind: c.kind, result, why, reads };
	});
	const status: Status = checks.some((c) => c.result === 'fail')
		? 'rejected'
		: checks.every((c) => c.result === 'pass')
			? 'accepted'
			: 'unknown';
	return {
		schema: VERDICT,
		acceptance: id,
		body: `sha256:${await sha256Hex(body)}`,
		delivered_at: given.deliveredAt,
		status,
		checks,
		made_from: [...madeFrom],
	};
}

function shapeSaid(c: ShapeCheck, node: Node): Said {
	const v = at(node, c.at);
	return v !== undefined && fits(v, c.schema) ? ['pass', 'holds'] : ['fail', 'shape_miss'];
}

type Source = {
	readonly source: string;
	readonly url: (asset: PriceAsset, minute: number) => string;
	readonly close: (node: Node, minute: number) => Node | undefined;
};

const lower = (a: string) => a.toLowerCase();
const isAt = (v: Node | undefined, n: number) =>
	(v instanceof Num && v.text === String(n)) || v === String(n);

// The last trade inside the minute, or nothing when the page ends before the minute does.
function krakenClose(node: Node, minute: number): Node | undefined {
	const result = at(node, '/result');
	if (!(result instanceof Map)) return undefined;
	const trades = [...result].find(([k]) => k !== 'last')?.[1];
	if (!Array.isArray(trades)) return undefined;
	const time = (t: Node) => {
		const v = at(t, '/2');
		return v instanceof Num ? Number(v.text) : Number.NaN;
	};
	const inside = trades.filter((t) => time(t) >= minute && time(t) < minute + 60);
	if (inside.length === trades.length && trades.length >= 1000) return undefined;
	const last = inside[inside.length - 1];
	return last === undefined ? undefined : at(last, '/0');
}

// Each keeps its past minutes and needs no key, so a verdict can be read again months later.
const PRICE_SOURCES: readonly Source[] = [
	{
		source: 'api.exchange.coinbase.com',
		url: (a, m) =>
			`https://api.exchange.coinbase.com/products/${a}-USD/candles?granularity=60&start=${m}&end=${m}`,
		close: (n, m) => (isAt(at(n, '/0/0'), m) ? at(n, '/0/4') : undefined),
	},
	{
		source: 'www.bitstamp.net',
		url: (a, m) =>
			`https://www.bitstamp.net/api/v2/ohlc/${lower(a)}usd/?step=60&limit=1&start=${m}`,
		close: (n, m) =>
			isAt(at(n, '/data/ohlc/0/timestamp'), m) ? at(n, '/data/ohlc/0/close') : undefined,
	},
	{
		source: 'api-pub.bitfinex.com',
		url: (a, m) =>
			`https://api-pub.bitfinex.com/v2/candles/trade:1m:t${a}USD/hist?start=${m}000&limit=1&sort=1`,
		close: (n, m) => (isAt(at(n, '/0/0'), m * 1000) ? at(n, '/0/2') : undefined),
	},
	{
		source: 'api.kraken.com',
		url: (a, m) =>
			`https://api.kraken.com/0/public/Trades?pair=${a === 'BTC' ? 'XBT' : a}USD&since=${m}&count=1000`,
		close: krakenClose,
	},
];

// Nodes that keep old state and need no key; both have to give the same block and the same value.
export const NODES: Readonly<Record<ChainNetwork, readonly [string, string]>> = {
	'eip155:8453': ['https://mainnet.base.org', 'https://base.drpc.org'],
	'eip155:1': ['https://eth.drpc.org', 'https://cloudflare-eth.com'],
};

export type ReadOptions = { readonly fetchImpl?: typeof fetch; readonly timeoutMs?: number };

const plain = (v: Node | undefined): string | null =>
	v instanceof Num ? v.text : typeof v === 'string' ? v : null;

async function ask(url: string, init: RequestInit, o: ReadOptions): Promise<Node | undefined> {
	try {
		const signal = AbortSignal.timeout(o.timeoutMs ?? 5_000);
		const r = await (o.fetchImpl ?? fetch)(url, { ...init, signal });
		return r.ok ? parsed(await r.text()) : undefined;
	} catch {
		return undefined;
	}
}

async function readSpot(c: SpotCheck, minute: number, o: ReadOptions): Promise<SpotReads> {
	const closes = await Promise.all(
		PRICE_SOURCES.map(async (s) => {
			const node = await ask(
				s.url(c.asset, minute),
				{ headers: { accept: 'application/json' } },
				o,
			);
			const value = node === undefined ? null : plain(s.close(node, minute));
			return { source: s.source, value };
		}),
	);
	return { minute, closes };
}

const word = (address: string) => address.slice(2).padStart(64, '0');

function callOf(read: ChainRead, tag: string): { method: string; params: unknown[] } {
	if (read.what === 'native_balance')
		return { method: 'eth_getBalance', params: [read.address, tag] };
	const data = read.what === 'erc20_supply' ? '0x18160ddd' : `0x70a08231${word(read.address)}`;
	return { method: 'eth_call', params: [{ to: read.token, data }, tag] };
}

async function readChainAt(c: ChainCheck, block: number, o: ReadOptions): Promise<ChainReads> {
	const tag = `0x${block.toString(16)}`;
	const nodes = await Promise.all(
		NODES[c.network].map(async (url) => {
			const rpc = async (method: string, params: unknown[]) => {
				const headers = { 'content-type': 'application/json' };
				const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
				return ask(url, { method: 'POST', headers, body }, o);
			};
			const call = callOf(c.read, tag);
			const [head, read] = await Promise.all([
				rpc('eth_getBlockByNumber', [tag, false]),
				rpc(call.method, call.params),
			]);
			const text = (n: Node | undefined, p: string, form: RegExp) => {
				const v = n === undefined ? undefined : at(n, p);
				return typeof v === 'string' && form.test(v) ? v.toLowerCase() : null;
			};
			const time = text(head, '/result/timestamp', /^0x[0-9a-fA-F]{1,12}$/);
			const value = text(read, '/result', /^0x[0-9a-fA-F]{1,64}$/);
			return {
				source: new URL(url).host,
				hash: text(head, '/result/hash', /^0x[0-9a-fA-F]{64}$/),
				timestamp: time === null ? null : Number(time),
				value: value === null ? null : BigInt(value).toString(),
			};
		}),
	);
	return { block, nodes };
}

// Asks the sources what each condition needs, for this answer and the moment it was delivered.
export function readFor(
	acceptance: Acceptance,
	body: string | Uint8Array,
	deliveredAt: string,
	options: ReadOptions = {},
): Promise<Reads[]> {
	const node = parsed(body);
	const minute = minuteBefore(secondsOf(deliveredAt));
	return Promise.all(
		readAcceptance(acceptance).checks.map(async (c): Promise<Reads> => {
			// An answer already wrong on its face costs no source a request.
			if (node === undefined || c.kind === 'shape' || numberAt(node, c.at) === null) return null;
			if (c.kind === 'spot_price') return readSpot(c, minute, options);
			const block = blockOf(c, node);
			return block === null ? null : readChainAt(c, block, options);
		}),
	);
}

// The whole check run where you are, which needs nobody's word, ours included.
export async function accept(
	acceptance: Acceptance,
	body: string | Uint8Array,
	options: ReadOptions & {
		readonly deliveredAt?: string;
		readonly madeFrom?: readonly string[];
	} = {},
): Promise<Verdict> {
	const deliveredAt = options.deliveredAt ?? new Date().toISOString();
	const reads = await readFor(acceptance, body, deliveredAt, options);
	const madeFrom = options.madeFrom ?? [];
	return judge(acceptance, body, { deliveredAt, reads, madeFrom });
}

// A verdict's name covers everything in it but the signature, so a link to one cannot be swapped.
export async function verdictId(verdict: Readonly<Record<string, unknown>>): Promise<string> {
	const { signature: _, ...named } = verdict;
	return `sha256:${await sha256Hex(canonical(named))}`;
}

export type Trace = {
	// Rejected while everything it declares it was made from was accepted.
	readonly starts_at: readonly string[];
	// Rejected or unknown with an input nobody can speak for, so it stays open where that began.
	readonly open: readonly string[];
	// Named by a verdict that was reached and not among those handed over.
	readonly missing: readonly string[];
};

// Follows a failed delivery back through what it was made from. It finds a place, never a culprit.
export async function traceFault(
	root: string,
	verdicts: readonly Readonly<Record<string, unknown>>[],
): Promise<Trace> {
	const held = new Map<string, Readonly<Record<string, unknown>>>();
	for (const v of verdicts) if (v.schema === VERDICT) held.set(await verdictId(v), v);
	const [startsAt, open, missing] = [new Set<string>(), new Set<string>(), new Set<string>()];
	const seen = new Set<string>();
	const queue = [root];
	for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
		if (seen.has(id)) continue;
		seen.add(id);
		const v = held.get(id);
		if (v === undefined) {
			missing.add(id);
			continue;
		}
		if (v.status === 'accepted') continue;
		const from = (Array.isArray(v.made_from) ? v.made_from : []) as string[];
		const statuses = from.map((f) => held.get(f)?.status);
		const settled = v.status === 'rejected' && statuses.every((s) => s === 'accepted');
		if (settled) startsAt.add(id);
		else if (v.status !== 'rejected' || !statuses.includes('rejected')) open.add(id);
		queue.push(...from.filter((_, i) => statuses[i] !== 'accepted'));
	}
	const sorted = (s: Set<string>) => [...s].sort();
	return { starts_at: sorted(startsAt), open: sorted(open), missing: sorted(missing) };
}
