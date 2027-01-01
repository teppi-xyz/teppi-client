// What an agent asks before it pays, and a fetch that asks it for the agent at the 402.

import { ACCEPTANCE_HEADER, type Acceptance, acceptanceHeader } from './acceptance.ts';
import {
	type Budget,
	memoryLedger,
	overBudget,
	type Payment,
	paymentOf,
	type SpendEntry,
	type SpendLedger,
} from './spend.ts';
import type { PayeeWatch } from './watch.ts';

export const DEFAULT_ORIGIN = 'https://api.teppi.xyz';

export type Defect = { readonly defect: string; readonly says: string };

// The answer at /v1/check. Unrated means not enough observed, and is never a low grade.
export type Payee = {
	readonly address: string;
	readonly origins: readonly string[];
	readonly listed: number;
	readonly graded: number;
	readonly bestBand: string | null;
	readonly withDefects: number;
};

// Where and at what price Teppi buys the call for you, settled only once the answer passed.
export type Buy = {
	readonly url: string;
	readonly method: 'GET' | 'POST';
	readonly seller_price: string;
	readonly fee: string;
	readonly total: string;
	readonly asset: string;
	readonly guarantee: string;
	readonly publish?: string;
};

export type Answer = {
	readonly band: 'A' | 'B' | 'C' | 'D' | 'F' | 'UNRATED';
	readonly tier: string | null;
	readonly composite: number | null;
	readonly why: string;
	readonly defects: readonly Defect[];
	readonly matched: 'exact' | 'path' | 'none';
	readonly queued?: boolean;
	readonly next?: string;
	readonly reproduce: string | null;
	readonly payee?: Payee | null;
	// Present when the record will buy it for you, charging only if the answer passes its checks.
	readonly buy?: Buy;
	// When it was answered and by which key at /.well-known/teppi-keys.json, or null if unsigned.
	readonly answered_at?: string;
	readonly signing_key_id?: string | null;
	readonly signature?: string | null;
	readonly [key: string]: unknown;
};

export type CheckOptions = {
	readonly origin?: string;
	readonly method?: 'GET' | 'POST';
	// Who the 402 says gets paid. One address stands behind many origins the url never names.
	readonly payTo?: string;
	readonly fetchImpl?: typeof fetch;
	readonly timeoutMs?: number;
};

export class TeppiUnreachable extends Error {}

// Named so the record can count checks that came through this client apart from its own gates.
export const CLIENT_VERSION = '0.26.0';
const USER_AGENT = `teppi-client/${CLIENT_VERSION}`;

// One GET. A url the record has never seen is put in line for a free handshake by the asking.
export async function check(url: string, options: CheckOptions = {}): Promise<Answer> {
	const origin = options.origin ?? DEFAULT_ORIGIN;
	const query = new URLSearchParams({
		url,
		...(options.method ? { method: options.method } : {}),
		...(options.payTo ? { pay_to: options.payTo } : {}),
	});
	let response: Response;
	try {
		response = await (options.fetchImpl ?? fetch)(`${origin}/v1/check?${query}`, {
			headers: { accept: 'application/json', 'user-agent': USER_AGENT },
			signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
		});
	} catch (err) {
		throw new TeppiUnreachable((err as Error).message);
	}
	if (!response.ok) throw new TeppiUnreachable(`the record answered ${response.status}`);
	return (await response.json()) as Answer;
}

export type Decision =
	| { readonly allow: true }
	| { readonly allow: false; readonly because: string };

export type Policy = (answer: Answer, request: { url: string; method: string }) => Decision;

export type PolicyOptions = {
	// What to do with a listing nothing has been verified about yet. Unknown is not bad.
	readonly unrated?: 'allow' | 'refuse';
	// The lowest letter to pay. D and F are refused by default; C and up are paid.
	readonly minBand?: 'A' | 'B' | 'C' | 'D';
};

const ORDER = ['A', 'B', 'C', 'D', 'F'] as const;

// Refuses a listing the record says is broken, or graded below the line. Everything else pays.
export function defaultPolicy(options: PolicyOptions = {}): Policy {
	const floor = ORDER.indexOf(options.minBand ?? 'C');
	return (answer) => {
		const defect = answer.defects[0];
		if (defect) return { allow: false, because: `${defect.defect}: ${defect.says}` };
		// A band missing or not a letter says nothing was verified, the same as UNRATED.
		const rank = ORDER.indexOf(answer.band as (typeof ORDER)[number]);
		if (rank === -1) {
			return options.unrated === 'refuse'
				? { allow: false, because: `unrated: ${answer.why}` }
				: { allow: true };
		}
		if (rank > floor) {
			return { allow: false, because: `graded ${answer.band}: ${answer.why}` };
		}
		return { allow: true };
	};
}

export type GuardOptions = CheckOptions &
	PolicyOptions & {
		readonly policy?: Policy;
		// False never asks Teppi anything: the budget and the ledger hold on their own.
		readonly record?: false;
		// When the record cannot be reached. Allow by default: one outage should not stop every buy.
		readonly whenUnreachable?: 'allow' | 'refuse';
		// How long one answer is reused, since a client retries the same url within seconds.
		readonly cacheMs?: number;
		// Buy through Teppi where the record offers it: charged only if the answer passes its checks.
		readonly payOnDelivery?: boolean;
		// Put a call bought through Teppi in the public record, bytes and all. Off unless asked for.
		readonly publish?: boolean;
		// Your own conditions on every call bought through Teppi. One it cannot be held to is not paid.
		readonly acceptance?: Acceptance;
		// Refuse a 402 asking more than this many times what the endpoint's last 402 asked, or false.
		readonly maxOverUsual?: number | false;
		// Remembers every payee this client lets through, to report when one gets listed.
		readonly watch?: PayeeWatch;
		// Limits on what this client may pay; a payment that would break one is never sent.
		readonly budget?: Budget;
		// Where every payment sent is kept, with the status that came back. In memory by default.
		readonly ledger?: SpendLedger;
	};

// A seller can name any amount in a 402 and a client signs it, so a spike past this is refused.
export const MAX_OVER_USUAL = 5;

export type Requirement = {
	readonly amount?: string;
	readonly maxAmountRequired?: string;
	readonly asset?: string;
	readonly payTo?: string;
};

type Advertised = { readonly atomic?: string | null; readonly asset?: string };

// The asked and usual amounts in one token's smallest unit, or null when they cannot be compared.
function comparable(answer: Answer, requirement: Requirement): [bigint, bigint] | null {
	const seen = (answer.observed as { advertised?: Advertised | null } | undefined)?.advertised;
	const asked = requirement.amount ?? requirement.maxAmountRequired;
	if (!seen?.atomic || !seen.asset || asked === undefined || !/^\d+$/.test(asked)) return null;
	// Decimals differ by token, so two amounts are compared only when they name the same one.
	if (requirement.asset?.toLowerCase() !== seen.asset.toLowerCase()) return null;
	const usual = BigInt(seen.atomic);
	return usual === 0n ? null : [BigInt(asked), usual];
}

// Why a requirement asks too much against the record's last price, or null when it does not.
export function overUsual(
	answer: Answer,
	requirement: Requirement,
	times = MAX_OVER_USUAL,
): string | null {
	const pair = comparable(answer, requirement);
	if (pair === null) return null;
	const [asked, usual] = pair;
	if (asked * 100n <= usual * BigInt(Math.round(times * 100))) return null;
	return `asks ${asked}, more than ${times} times the ${usual} its last 402 asked`;
}

export const PUBLISH_HEADER = 'x-teppi-publish';

export const REFUSED_STATUS = 403;

// The url and verb a fetch was given, whichever of the three shapes it was given them in.
function asked(
	input: Parameters<typeof fetch>[0],
	init?: RequestInit,
): { url: string; method: string } {
	const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
	const fallback = input instanceof Request ? input.method : 'GET';
	return { url, method: (init?.method ?? fallback).toUpperCase() };
}

// A payment rides in one of two header names, and an x402 client retries with it attached.
function carriesPayment(input: Parameters<typeof fetch>[0], init?: RequestInit): boolean {
	const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
	// An MPP credential is a payment too, and one the budget cannot read is held back like any.
	const mpp = /^payment\s/i.test(headers.get('authorization') ?? '');
	return headers.has('payment-signature') || headers.has('x-payment') || mpp;
}

// The same request sent somewhere else: its verb, its headers and its body, only the url changed.
function sentTo(url: string, input: Parameters<typeof fetch>[0]) {
	return input instanceof Request ? new Request(url, input) : url;
}

// The same request with headers of the buyer's own beside whatever it already carried.
function withHeaders(
	extra: Readonly<Record<string, string>>,
	input: Parameters<typeof fetch>[0],
	init?: RequestInit,
): RequestInit {
	const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
	for (const [k, v] of Object.entries(extra)) headers.set(k, v);
	return { ...init, headers };
}

// Wraps the fetch handed to an x402 client: a 402 the policy refuses becomes a 403 that says why.
export function beforeYouPay(inner: typeof fetch, options: GuardOptions = {}): typeof fetch {
	const policy = options.policy ?? defaultPolicy(options);
	if (options.acceptance !== undefined && options.payOnDelivery !== true) {
		throw new Error('acceptance is held only on calls bought with payOnDelivery');
	}
	if (options.record === false && options.payOnDelivery === true) {
		throw new Error('payOnDelivery buys through Teppi, so it cannot be used with record: false');
	}
	const conditions: Record<string, string> =
		options.acceptance === undefined
			? {}
			: { [ACCEPTANCE_HEADER]: acceptanceHeader(options.acceptance) };
	// The paid request carries the buyer's choice to publish, since that is the one Teppi reads.
	const publish: Record<string, string> =
		options.publish === true ? { [PUBLISH_HEADER]: 'transcript' } : {};
	const cache = new Map<string, { at: number; answer: Answer }>();
	const cacheMs = options.cacheMs ?? 60_000;
	// Where a 402 was answered with Teppi's own terms, so the paid retry goes where they came from.
	const relayed = new Map<string, string>();
	const kept = options.ledger ?? memoryLedger();
	// Payments signed and on their way, counted as spent so two sent at once cannot both fit.
	const inFlight: SpendEntry[] = [];
	const ledger: SpendLedger = {
		entries: () => [...kept.entries(), ...inFlight],
		add: (e) => kept.add(e),
	};
	// What each 402 offered, since a version one payment names its payee and amount but no token.
	const offered = new Map<string, Requirement[]>();

	const lookup = async (url: string, method: string): Promise<Answer> => {
		const cached = cache.get(url);
		if (cached && Date.now() - cached.at < cacheMs) return cached.answer;
		const answer = await check(url, { ...options, method: method === 'POST' ? 'POST' : 'GET' });
		cache.set(url, { at: Date.now(), answer });
		return answer;
	};

	// Teppi's own 402 for the same call, or null when it cannot quote it and the seller's stands.
	const quoteFrom = async (
		buy: Buy,
		input: Parameters<typeof fetch>[0],
		init: RequestInit | undefined,
		key: string,
	): Promise<Response | null> => {
		const quote = await inner(sentTo(buy.url, input), withHeaders(conditions, input, init)).catch(
			() => null,
		);
		if (quote === null || quote.status !== 402) return null;
		relayed.set(key, buy.url);
		return quote;
	};

	// Keeps what a 402 offered and says why none of it fits the budget, or null.
	const budgetAt = async (
		response: Response,
		request: { url: string; method: string },
	): Promise<string | null> => {
		const terms = await termsOf(response);
		offered.set(`${request.method} ${request.url}`, terms);
		return options.budget === undefined ? null : everyOptionBreaks(terms, ledger, options.budget);
	};

	// Why a signed payment may not leave, or null. A payment the budget cannot read does not leave.
	const holdsTo = (payment: Payment | null): string | null => {
		if (options.budget === undefined) return null;
		if (payment === null) return 'cannot read what the signed payment pays';
		return overBudget(ledger, options.budget, payment);
	};

	// The record's word on a 402: refused, paid as the seller asked, or bought through Teppi.
	const judge = async (
		response: Response,
		input: Parameters<typeof fetch>[0],
		init: RequestInit | undefined,
	): Promise<Response> => {
		const request = asked(input, init);
		// The budget is the buyer's own, so it holds whether or not the record was asked or answered.
		const onBudgetAlone = async (): Promise<Response> => {
			const broke = await budgetAt(response, request);
			return broke === null ? response : refused(request.url, broke, null);
		};
		if (options.record === false) return onBudgetAlone();
		let answer: Answer;
		try {
			answer = await lookup(request.url, request.method);
		} catch (err) {
			// One outage at the record should not stop every buy, unless the caller said it should.
			if (options.whenUnreachable === 'refuse' || options.acceptance !== undefined) {
				return refused(request.url, (err as Error).message, null);
			}
			return onBudgetAlone();
		}
		const decision = policy(answer, request);
		if (!decision.allow) return refused(request.url, decision.because, answer);
		const spike = await everyOptionOver(response, answer, options.maxOverUsual);
		if (spike !== null) return refused(request.url, spike, answer);
		const broke = await budgetAt(response, request);
		if (broke !== null) return refused(request.url, broke, answer);
		// The seller's own terms carry no conditions, so with some set they are never paid instead.
		const unheld = () =>
			options.acceptance === undefined
				? response
				: refused(request.url, 'Teppi cannot hold this call to your conditions now', answer);
		if (options.payOnDelivery !== true || answer.buy === undefined) return unheld();
		const key = `${request.method} ${request.url}`;
		return (await quoteFrom(answer.buy, input, init, key)) ?? unheld();
	};

	// Holds a signed payment to the budget before it leaves, and keeps it with what came back.
	const pay = async (
		input: Parameters<typeof fetch>[0],
		init: RequestInit | undefined,
		send: () => Promise<Response>,
	): Promise<Response> => {
		const request = asked(input, init);
		const key = `${request.method} ${request.url}`;
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
		const payment = paymentOf(headers, offered.get(key) ?? []);
		const held = holdsTo(payment);
		if (held !== null) return refused(request.url, held, null);
		const at = Date.now();
		// Reserved in the same turn it was checked, before anything else can be checked against it.
		const pending: SpendEntry | null =
			payment === null ? null : { ...payment, at, url: request.url, status: null };
		if (pending !== null) inFlight.push(pending);
		const keep = (status: number | null) => {
			if (pending === null) return;
			inFlight.splice(inFlight.indexOf(pending), 1);
			ledger.add({ ...pending, status });
		};
		try {
			const response = await send();
			keep(response.status);
			return response;
		} catch (err) {
			keep(null);
			throw err;
		}
	};

	return async (input, init) => {
		const request = asked(input, init);
		const via = relayed.get(`${request.method} ${request.url}`);
		// The payment was signed for Teppi's terms, so it is sent to Teppi and never to the seller.
		if (via !== undefined && carriesPayment(input, init)) {
			return pay(input, init, () =>
				inner(sentTo(via, input), withHeaders({ ...conditions, ...publish }, input, init)),
			);
		}
		if (carriesPayment(input, init)) return pay(input, init, () => inner(input, init));
		const response = await inner(input, init);
		return response.status === 402 ? judge(response, input, init) : response;
	};
}

// Why no option of a 402 fits the budget, or null when one does or the 402 offers none.
function everyOptionBreaks(
	terms: readonly Requirement[],
	ledger: SpendLedger,
	budget: Budget,
): string | null {
	if (terms.length === 0) return null;
	const reasons = terms.map((t) => {
		const amount = t.amount ?? t.maxAmountRequired;
		if (!t.payTo || !t.asset || amount === undefined || !/^\d+$/.test(amount)) {
			return 'names no payee, token and amount to hold against the budget';
		}
		return overBudget(ledger, budget, { payTo: t.payTo, asset: t.asset, amount: BigInt(amount) });
	});
	return reasons.every((r) => r !== null) ? (reasons[0] as string) : null;
}

// What a 402 offers, from its header or its body, or nothing when neither reads.
async function termsOf(response: Response): Promise<Requirement[]> {
	const header = response.headers.get('payment-required');
	try {
		const terms = (header === null ? await response.clone().json() : JSON.parse(atob(header))) as {
			accepts?: Requirement[];
		} | null;
		return Array.isArray(terms?.accepts) ? terms.accepts : [];
	} catch {
		return [];
	}
}

// The client picks among a 402's options later, so the fetch refuses only when every one is over.
async function everyOptionOver(
	response: Response,
	answer: Answer,
	times: number | false = MAX_OVER_USUAL,
): Promise<string | null> {
	if (times === false) return null;
	const options = await termsOf(response);
	if (options.length === 0) return null;
	const reasons = options.map((o) => overUsual(answer, o, times));
	return reasons.every((r) => r !== null) ? (reasons[0] as string) : null;
}

function refused(url: string, because: string, answer: Answer | null): Response {
	return new Response(
		JSON.stringify({ error: 'refused_before_paying', url, because, record: answer }),
		{
			status: REFUSED_STATUS,
			headers: { 'content-type': 'application/json', 'x-teppi-refused': because.slice(0, 200) },
		},
	);
}

// The official client picks paying after the fact over escrow, so this keeps escrow alone.
export function preferEscrow<R extends { readonly scheme?: string }>(
	_version: number,
	accepts: R[],
): R[] {
	const held = accepts.filter((a) => a.scheme === 'auth-capture');
	return held.length === 0 ? accepts : held;
}

// The abort hook the official client takes: x402Client.onBeforePaymentCreation(teppiHook()).
export function teppiHook(options: GuardOptions = {}) {
	const policy = options.policy ?? defaultPolicy(options);
	const ledger = options.ledger ?? memoryLedger();
	// Why the record says not to pay, or null when it has nothing against it.
	const againstIt = async (url: string, chosen: { payTo: string } & Requirement) => {
		let answer: Answer;
		try {
			answer = await check(url, { ...options, payTo: chosen.payTo });
		} catch (err) {
			if (options.whenUnreachable !== 'refuse') return null;
			return `the record could not be reached: ${(err as Error).message}`;
		}
		const decision = policy(answer, { url, method: options.method ?? 'GET' });
		if (!decision.allow) return decision.because;
		if (options.maxOverUsual === false) return null;
		return overUsual(answer, chosen, options.maxOverUsual ?? MAX_OVER_USUAL);
	};
	return async (context: {
		paymentRequired: { resource: { url: string } };
		selectedRequirements: { payTo: string } & Requirement;
	}): Promise<undefined | { abort: true; reason: string }> => {
		const url = context.paymentRequired.resource.url;
		const chosen = context.selectedRequirements;
		const against = options.record === false ? null : await againstIt(url, chosen);
		if (against !== null) return { abort: true, reason: against };
		// Checked and counted in one turn, whatever the record said or failed to say.
		if (options.budget !== undefined) {
			const amount = chosen.amount ?? chosen.maxAmountRequired;
			if (!chosen.asset || amount === undefined || !/^\d+$/.test(amount)) {
				return { abort: true, reason: 'names no token and amount to hold against the budget' };
			}
			const payment = { payTo: chosen.payTo, asset: chosen.asset, amount: BigInt(amount) };
			const broke = overBudget(ledger, options.budget, payment);
			if (broke !== null) return { abort: true, reason: broke };
			// The hook never sees what came back, so a payment it lets through is counted as spent.
			ledger.add({ ...payment, at: Date.now(), url, status: null });
		}
		options.watch?.add(chosen.payTo);
		return undefined;
	};
}

// Payouts where paid calls settled with nothing usable back, read once and kept for ten minutes.
export function refusedPayouts(
	options: {
		readonly origin?: string;
		readonly fetchImpl?: typeof fetch;
		readonly ttlMs?: number;
	} = {},
): (address: string) => Promise<boolean> {
	let read: { at: number; set: ReadonlySet<string> } | null = null;
	return async (address) => {
		if (read === null || Date.now() - read.at > (options.ttlMs ?? 600_000)) {
			const origin = options.origin ?? DEFAULT_ORIGIN;
			const response = await (options.fetchImpl ?? fetch)(
				`${origin}/v1/policy/payouts?format=plain`,
				{ headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(5000) },
			);
			if (!response.ok) throw new TeppiUnreachable(`the record answered ${response.status}`);
			const lines = (await response.text()).split(/\s+/).filter((l) => l !== '');
			read = { at: Date.now(), set: new Set(lines.map((l) => l.toLowerCase())) };
		}
		return read.set.has(address.toLowerCase());
	};
}

export type ConfirmOptions = Omit<GuardOptions, 'record' | 'budget' | 'ledger'> & {
	// The MCP server the tool lives on, checked as a url beside who gets paid.
	readonly server?: string;
	readonly onRefuse?: (because: string) => void;
};

// Why one payment option should not be paid, or null when nothing the record holds says so.
async function refusal(
	req: { payTo?: string } & Requirement,
	options: ConfirmOptions,
	policy: Policy,
	kept: (address: string) => Promise<boolean>,
): Promise<string | null> {
	if (req.payTo !== undefined && (await kept(req.payTo))) {
		return `${req.payTo} kept payments for nothing usable`;
	}
	if (options.server === undefined) return null;
	const answer = await check(options.server, {
		...options,
		...(req.payTo === undefined ? {} : { payTo: req.payTo }),
	});
	const decision = policy(answer, { url: options.server, method: 'POST' });
	if (!decision.allow) return decision.because;
	if (options.maxOverUsual === false) return null;
	return overUsual(answer, req, options.maxOverUsual ?? MAX_OVER_USUAL);
}

function remember(watch: PayeeWatch | undefined, requirements: readonly { payTo?: string }[]) {
	for (const req of requirements) if (req.payTo !== undefined) watch?.add(req.payTo);
}

// The confirmation Cloudflare's Agents SDK asks for before paying a tool, which sees terms only.
export function teppiConfirm(
	options: ConfirmOptions = {},
): (requirements: readonly ({ payTo?: string } & Requirement)[]) => Promise<boolean> {
	const policy = options.policy ?? defaultPolicy(options);
	const kept = refusedPayouts(options);
	const no = (because: string): false => {
		options.onRefuse?.(because);
		return false;
	};
	return async (requirements) => {
		if (requirements.length === 0) return no('the tool named nothing to pay');
		// The SDK pays one of these, so every one it could pay must pass.
		for (const req of requirements) {
			let because: string | null;
			try {
				because = await refusal(req, options, policy, kept);
			} catch (err) {
				if (options.whenUnreachable !== 'refuse') continue;
				because = `the record could not be reached: ${(err as Error).message}`;
			}
			if (because !== null) return no(because);
		}
		remember(options.watch, requirements);
		return true;
	};
}

// One tool an agent framework can register: a name, a JSON schema and the call behind it.
export type CheckTool = {
	readonly name: 'check_before_paying';
	readonly description: string;
	readonly parameters: {
		readonly type: 'object';
		readonly properties: Record<string, unknown>;
		required: string[];
		readonly additionalProperties: false;
	};
	readonly execute: (args: { url: string; method: 'GET' | 'POST' }) => Promise<ToolAnswer>;
};

export type ToolAnswer = {
	readonly pay: boolean;
	readonly because: string;
	readonly band: Answer['band'];
	readonly why: string;
	readonly defects: readonly Defect[];
	readonly buy: Buy | null;
	readonly reproduce: string | null;
};

// Written for the model reading it: when to call it, and what the answer means.
const TOOL_DESCRIPTION =
	'Call before paying any HTTP 402 endpoint. Returns whether to pay it, why, its grade from paid ' +
	'calls (UNRATED means not enough is known, never bad), what is wrong with its listing, and a way ' +
	'to buy it charged only if the answer passes.';

export function checkTool(options: Omit<GuardOptions, 'record'> = {}): CheckTool {
	const policy = options.policy ?? defaultPolicy(options);
	return {
		name: 'check_before_paying',
		description: TOOL_DESCRIPTION,
		parameters: {
			type: 'object',
			properties: {
				url: { type: 'string', description: 'the url that answered 402' },
				method: { type: 'string', enum: ['GET', 'POST'], description: 'the verb you will pay for' },
			},
			required: ['url', 'method'],
			additionalProperties: false,
		},
		execute: async ({ url, method }) => {
			const answer = await check(url, { ...options, method });
			const decision = policy(answer, { url, method });
			return {
				pay: decision.allow,
				because: decision.allow ? 'nothing on record against it' : decision.because,
				band: answer.band,
				why: answer.why,
				defects: answer.defects,
				buy: answer.buy ?? null,
				reproduce: answer.reproduce,
			};
		},
	};
}

export type PublishedKeys = {
	readonly keys: readonly { id: string; public_key: string; purpose?: string }[];
};

// Fetches /.well-known/teppi-keys.json, which names every key an answer may carry.
export async function publishedKeys(options: CheckOptions = {}): Promise<PublishedKeys> {
	const origin = options.origin ?? DEFAULT_ORIGIN;
	const response = await (options.fetchImpl ?? fetch)(`${origin}/.well-known/teppi-keys.json`, {
		signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
	});
	if (!response.ok) throw new TeppiUnreachable(`the key document answered ${response.status}`);
	return (await response.json()) as PublishedKeys;
}

// RFC 8785, enough of it for what an answer carries: sorted keys, JSON number and string forms.
export function canonical(value: unknown): string {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') {
		return JSON.stringify(value);
	}
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new Error(`${value} has no canonical form`);
		return JSON.stringify(value === 0 ? 0 : value);
	}
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (typeof value === 'object') {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record)
			.filter((k) => record[k] !== undefined)
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(',')}}`;
	}
	throw new Error(`${typeof value} has no canonical form`);
}

export type Verified =
	| { readonly ok: true; readonly keyId: string }
	| { readonly ok: false; readonly why: string };

type Signed = {
	readonly signature?: unknown;
	readonly signing_key_id?: unknown;
	readonly [key: string]: unknown;
};

// One check for every signed document, held to the one purpose its kind is signed with.
async function verifySigned(
	doc: Signed,
	keys: PublishedKeys,
	// Null for the scorecard key, which names no purpose and signs cards and notices.
	purpose: 'check' | 'receipt' | null,
	what: string,
): Promise<Verified> {
	const { signature, ...rest } = doc;
	if (typeof signature !== 'string' || typeof rest.signing_key_id !== 'string') {
		return { ok: false, why: `the ${what} is not signed` };
	}
	if (!signature.startsWith('ed25519:')) return { ok: false, why: 'not an ed25519 signature' };
	const key = keys.keys.find((k) => k.id === rest.signing_key_id);
	if (!key) return { ok: false, why: `no published key named ${rest.signing_key_id}` };
	if ((key.purpose ?? null) !== purpose) {
		return { ok: false, why: `key ${key.id} does not sign ${what}s` };
	}

	const { createPublicKey, verify: verifyBytes } = await import('node:crypto');
	const raw = Buffer.from(key.public_key, 'base64');
	if (raw.length !== 32) return { ok: false, why: `key ${key.id} is not 32 bytes` };
	const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
	const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
	const bytes = Buffer.from(canonical(rest), 'utf8');
	const sig = Buffer.from(signature.slice('ed25519:'.length), 'base64');
	try {
		return verifyBytes(null, bytes, publicKey, sig)
			? { ok: true, keyId: key.id }
			: { ok: false, why: `the signature does not match the ${what}` };
	} catch {
		return { ok: false, why: 'the signature could not be read' };
	}
}

// Checks an answer against the published keys, so what Teppi said can be shown to a principal.
export async function verify(answer: Answer, keys: PublishedKeys): Promise<Verified> {
	return verifySigned(answer, keys, 'check', 'answer');
}

// Verify a grade card. Cards are signed with the key that has no purpose field.
export async function verifyScorecard(
	card: Record<string, unknown>,
	keys: PublishedKeys,
): Promise<Verified> {
	// A notice is signed by the same key, so only its schema keeps it from passing as a card.
	if (card.schema !== 'teppi.scorecard.v1' && card.schema !== 'teppi.scorecard.v2') {
		return { ok: false, why: 'not a grade card' };
	}
	return verifySigned(card, keys, null, 'card');
}

// The receipt at /v1/orders/{id}: what was quoted, paid, bought and checked, and never the bytes.
export type Receipt = {
	readonly schema: 'teppi.order.v1';
	readonly order_id: string;
	readonly status: 'open' | 'passed' | 'failed' | 'refused';
	readonly request_commitment: string;
	readonly response_commitment: string | null;
	readonly issued_at: string;
	readonly signing_key_id: string | null;
	readonly signature: string | null;
	readonly [key: string]: unknown;
};

// Checks a receipt against the published keys, held to a key that signs receipts and nothing else.
export async function verifyReceipt(receipt: Receipt, keys: PublishedKeys): Promise<Verified> {
	// A delivery statement is signed by the same key, so the schema is what tells the two apart.
	if (receipt.schema !== 'teppi.order.v1') return { ok: false, why: 'not an order receipt' };
	return verifySigned(receipt, keys, 'receipt', 'receipt');
}

// What a watcher is posted when a card it follows falls, signed by the key that signs the cards.
export type Notice = {
	readonly schema: 'teppi.notice.v1';
	readonly notice_id: string;
	readonly watcher_id: string;
	readonly capability_id: string;
	readonly tier: string;
	readonly change: string;
	readonly from: string;
	readonly to: string;
	readonly observed_at: string;
	readonly scorecard: string;
	readonly signing_key_id: string;
	readonly signature: string;
	readonly [key: string]: unknown;
};

export async function verifyNotice(notice: Notice, keys: PublishedKeys): Promise<Verified> {
	if (notice.schema !== 'teppi.notice.v1') return { ok: false, why: 'not a grade notice' };
	return verifySigned(notice, keys, null, 'notice');
}

// Posted when a watched endpoint serves something else: what changed and when, never why.
export type ChangeNotice = {
	readonly schema: 'teppi.change.notice.v1';
	readonly notice_id: string;
	readonly watcher_id: string;
	readonly change_id: string;
	readonly capability_id: string;
	readonly change: string;
	readonly was: string;
	readonly became: string;
	readonly changed_at: string;
	// The two observations the change was read from, each openable at /v1/evidence/{hash}.
	readonly was_ref: string;
	readonly became_ref: string;
	readonly changes: string;
	readonly signing_key_id: string;
	readonly signature: string;
	readonly [key: string]: unknown;
};

export const CHANGE_NOTICE_SCHEMA = 'teppi.change.notice.v1';

// Held to its own schema too, so a grade notice is never read as a change or the other way round.
export async function verifyChangeNotice(
	notice: ChangeNotice,
	keys: PublishedKeys,
): Promise<Verified> {
	if (notice.schema !== CHANGE_NOTICE_SCHEMA) return { ok: false, why: 'not a change notice' };
	return verifySigned(notice, keys, null, 'change notice');
}

export const CHALLENGE_SCHEMA = 'teppi.watch.challenge.v1';

export type ReceiverOptions = CheckOptions & {
	// Without it a change notice is still verified and acknowledged, and never passed to onNotice.
	readonly onChange?: (notice: ChangeNotice) => unknown;
};

// The handler at a watcher's url: echoes the challenge, passes on only a notice that verifies.
export function noticeReceiver(
	onNotice: (notice: Notice) => unknown,
	options: ReceiverOptions = {},
): (request: Request) => Promise<Response> {
	return async (request) => {
		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			return new Response('not json', { status: 400 });
		}
		if (body.schema === CHALLENGE_SCHEMA && typeof body.challenge === 'string') {
			return Response.json({ challenge: body.challenge });
		}
		if (body.schema === CHANGE_NOTICE_SCHEMA) {
			const change = body as ChangeNotice;
			const verified = await verifyChangeNotice(change, await publishedKeys(options));
			if (!verified.ok) return new Response(verified.why, { status: 401 });
			await options.onChange?.(change);
			return new Response(null, { status: 204 });
		}
		if (body.schema !== 'teppi.notice.v1') return new Response('unknown schema', { status: 400 });
		const verified = await verifyNotice(body as Notice, await publishedKeys(options));
		if (!verified.ok) return new Response(verified.why, { status: 401 });
		await onNotice(body as Notice);
		return new Response(null, { status: 204 });
	};
}

// What a request is named by: RFC 8785 of its url, verb and body, exactly as it was sent on.
export function requestBytes(
	url: string,
	method: string,
	body: unknown,
	// The acceptanceId of the conditions sent with it, where any were.
	acceptance?: string,
): string {
	return canonical({ url, method, body: body === undefined ? null : body, acceptance });
}

// sha256 over the salt from x-teppi-salt, then the bytes, as a receipt's commitments are built.
export async function commitmentOf(saltHex: string, bytes: string): Promise<string> {
	if (!/^[0-9a-f]{64}$/.test(saltHex)) throw new Error('a salt is thirty two bytes of hex');
	const { createHash } = await import('node:crypto');
	const digest = createHash('sha256')
		.update(Buffer.from(saltHex, 'hex'))
		.update(Buffer.from(bytes, 'utf8'))
		.digest('hex');
	return `salted-sha256:${digest}`;
}

// What Teppi signs for a payment it captured or voided: the delivery the seller declared, checked.
export type DeliveryStatement = {
	readonly schema: 'teppi.delivery.v1';
	readonly payment_info_hash: string;
	readonly delivery: { readonly passed: boolean; readonly response_hash: string } | null;
	readonly signing_key_id: string | null;
	readonly signature: string | null;
	readonly [key: string]: unknown;
};

// The statement is Teppi's, and the bytes are the buyer's: a mismatch between them is a dispute.
export async function verifyDelivery(
	statement: DeliveryStatement,
	body: string,
	keys: PublishedKeys,
): Promise<Verified> {
	if (statement.schema !== 'teppi.delivery.v1')
		return { ok: false, why: 'not a delivery statement' };
	const signed = await verifySigned(statement, keys, 'receipt', 'delivery statement');
	if (!signed.ok) return signed;
	if (statement.delivery === null) return { ok: false, why: 'no delivery was checked for it' };
	// A genuine statement can say the delivery failed, and that is never a delivery to rely on.
	if (statement.delivery.passed !== true)
		return { ok: false, why: 'the delivery failed its checks' };
	const { createHash } = await import('node:crypto');
	const received = `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
	return received === statement.delivery.response_hash
		? signed
		: {
				ok: false,
				why: `the bytes received hash to ${received}, not the ${statement.delivery.response_hash} declared`,
			};
}

// What a payer signs, with its own wallet, to say it received other bytes than were declared.
export const disputeMessage = (paymentInfoHash: string, receivedHash: string): string =>
	`Teppi dispute ${paymentInfoHash.toLowerCase()} received ${receivedHash}`;

// What /v1/facilitator/supported advertises, copied into a seller's own 402.
export type FacilitatorKind = {
	readonly extra: {
		readonly captureAuthorizer: string;
		readonly feeRecipient: string;
		readonly minFeeBps: number;
		readonly maxFeeBps: number;
		readonly authCaptureEscrow: string;
	};
};

// A seller's escrow terms naming Teppi to capture, released only for a checked delivery.
export function teppiEscrowTerms(o: {
	readonly kind: FacilitatorKind;
	readonly payTo: string;
	// Atomic USDC, six decimals: a dollar is 1000000.
	readonly amount: string;
	// The seller's own key, which signs each capture it asks Teppi for.
	readonly receiverAuthorizer: string;
	readonly resource: string;
	readonly outputSchema?: unknown;
	readonly holdSeconds?: number;
	readonly nowS?: number;
}) {
	const nowS = o.nowS ?? Math.floor(Date.now() / 1000);
	const deadline = nowS + (o.holdSeconds ?? 1800);
	return {
		scheme: 'auth-capture',
		network: 'eip155:8453',
		amount: o.amount,
		asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
		payTo: o.payTo,
		maxTimeoutSeconds: 120,
		resource: o.resource,
		...(o.outputSchema === undefined ? {} : { outputSchema: o.outputSchema }),
		extra: {
			name: 'USD Coin',
			version: '2',
			authCaptureEscrow: o.kind.extra.authCaptureEscrow,
			captureAuthorizer: o.kind.extra.captureAuthorizer,
			operatorType: 'delegated',
			paymentFlow: 'escrow',
			captureMode: 'sync',
			receiverAuthorizer: o.receiverAuthorizer,
			feeRecipient: o.kind.extra.feeRecipient,
			minFeeBps: o.kind.extra.minFeeBps,
			maxFeeBps: o.kind.extra.maxFeeBps,
			captureDeadline: deadline,
			refundDeadline: deadline,
			assetTransferMethod: 'eip3009',
		},
	};
}

// What /v1/facilitator/settle answered when it locked the money: the fee the capture must name.
export type Locked = {
	readonly paymentInfoHash: string;
	readonly captureFee: string;
	readonly feeReceiver: string;
};

// The typed data a seller's key signs to ask for its capture, as the auth-capture spec names it.
export function captureAsk(operator: string, locked: Locked, amount: string) {
	return {
		domain: {
			name: 'x402 Auth Capture Operator',
			version: '1',
			chainId: 8453,
			verifyingContract: operator,
		},
		types: {
			Capture: [
				{ name: 'paymentInfoHash', type: 'bytes32' },
				{ name: 'amount', type: 'uint256' },
				{ name: 'feeAmount', type: 'uint256' },
				{ name: 'feeReceiver', type: 'address' },
				{ name: 'expectedCapturableAmount', type: 'uint256' },
				{ name: 'expectedRefundableAmount', type: 'uint256' },
			],
		},
		primaryType: 'Capture' as const,
		message: {
			paymentInfoHash: locked.paymentInfoHash,
			amount: BigInt(amount),
			feeAmount: BigInt(locked.captureFee),
			feeReceiver: locked.feeReceiver,
			expectedCapturableAmount: BigInt(amount),
			expectedRefundableAmount: 0n,
		},
	};
}

// The settle body asking for the capture, carrying the bytes served so Teppi checks them first.
export function captureRequest(
	locked: Locked,
	amount: string,
	signature: string,
	delivery: { readonly status: number; readonly contentType: string; readonly body: string },
) {
	return {
		x402Version: 2,
		paymentPayload: {
			x402Version: 2,
			payload: {
				type: 'capture',
				paymentInfoHash: locked.paymentInfoHash,
				amount,
				feeAmount: locked.captureFee,
				feeReceiver: locked.feeReceiver,
				expectedCapturableAmount: amount,
				expectedRefundableAmount: '0',
				authorizerSignature: signature,
				delivery,
			},
		},
		paymentRequirements: {},
	};
}

export {
	ACCEPTANCE,
	ACCEPTANCE_HEADER,
	type Acceptance,
	accept,
	acceptanceHeader,
	acceptanceId,
	type Check as AcceptanceCheck,
	fromAcceptanceHeader,
	judge,
	MAX_INPUTS,
	NotAcceptance,
	type Reads,
	readAcceptance,
	readFor,
	type Trace,
	traceFault,
	VERDICT,
	type Verdict,
	verdictId,
} from './acceptance.ts';
export {
	ALLOWANCE_HEADER,
	type Allowance,
	AllowanceRefused,
	type AllowanceTerms,
	BASE_USDC,
	dailyPermit,
	openAllowance,
	PERMIT2,
	type PermitMessage,
	payFromAllowance,
	REQUEST_HEADER,
	type TypedDataSigner,
} from './allowance.ts';
export {
	type AcceptedTerms,
	acceptedTerms,
	DELIVERY_CORE,
	DELIVERY_CORE_1,
	DELIVERY_CORE_2,
	type DeliveryCore,
	type DeliveryCore1,
	type DeliveryCore2,
	type DeliveryInput,
	type DeliveryInput1,
	deliveryCore,
	deliveryCore1,
	deliveryCore2,
	deliveryCoreId,
	paymentDigest,
	responseContent,
	sha256Hex,
} from './delivery.ts';
export { type DisputeBytes, type DisputeEvidence, disputeEvidence } from './dispute.ts';
export {
	type CheckoutRead,
	checkoutHash,
	closedMandateJwt,
	DELIVERY_INTENT,
	type DeliveryIntent,
	deliveryIntent,
	deliveryIntentId,
	type IntentRef,
	mandateReference,
	readCheckout,
} from './intent.ts';
export {
	explainOrder,
	orderSellers,
	type RecordLine,
	type Rerun,
	ROUTING_RULE,
	type RoutingSnapshot,
	rankSellers,
	rerunRouting,
	seenIn,
	sinceChange,
	triesFrom,
	wilsonLower,
} from './routing.ts';
export { type RunStart, runStart } from './run.ts';
export {
	DELIVERY_TAG,
	digestMatches,
	type Jwk,
	KEY_DIRECTORY,
	parseSignatureInput,
	parseSignatures,
	type SellerSigned,
	type SellerSignedInput,
	type SignedMessage,
	signatureBase,
	verifyBase,
	verifySellerSignature,
} from './signed.ts';
export {
	type Budget,
	DAY_MS,
	memoryLedger,
	overBudget,
	type PayeeSpend,
	type Payment,
	paymentOf,
	type SpendEntry,
	type SpendLedger,
	spendReport,
} from './spend.ts';
export { type PayeeChange, type PayeeWatch, payeeWatch, WATCH_INTERVAL_MS } from './watch.ts';
