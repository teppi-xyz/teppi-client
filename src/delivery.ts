// The fields every open x402 delivery proposal holds or derives, hashed to one shared id.

import { canonical } from './index.ts';

export const DELIVERY_CORE = 'delivery-core/0';

export type DeliveryInput = {
	// CAIP-2, as the payment requirements name it.
	readonly network: string;
	readonly transaction: string;
	readonly payer: string;
	readonly payTo: string;
	readonly asset: string;
	// Atomic units of the asset, as a decimal string.
	readonly amount: string;
	readonly resourceUrl: string;
	readonly method: string;
	readonly responseStatus: number;
	// The body as received, after any content encoding is taken off.
	readonly body: Uint8Array;
	// ISO 8601 UTC.
	readonly issuedAt: string;
};

export type DeliveryCore = {
	readonly schema: typeof DELIVERY_CORE;
	readonly network: string;
	readonly transaction: string;
	readonly payer: string;
	readonly payTo: string;
	readonly asset: string;
	readonly amount: string;
	readonly resourceUrl: string;
	readonly method: string;
	readonly responseStatus: number;
	readonly responseSha256: string;
	readonly issuedAt: string;
};

const hex = (bytes: ArrayBuffer) =>
	[...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
	const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
	return hex(await crypto.subtle.digest('SHA-256', bytes));
}

// Evm addresses and hashes compare without case, so they are written lower case to hash alike.
const evmLower = (network: string, v: string) =>
	network.startsWith('eip155:') && /^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v;

export async function deliveryCore(input: DeliveryInput): Promise<DeliveryCore> {
	if (!/^\d+$/.test(input.amount)) throw new Error('amount is atomic units, digits only');
	if (!Number.isInteger(input.responseStatus)) throw new Error('responseStatus is an integer');
	const n = input.network;
	return {
		schema: DELIVERY_CORE,
		network: n,
		transaction: evmLower(n, input.transaction),
		payer: evmLower(n, input.payer),
		payTo: evmLower(n, input.payTo),
		asset: evmLower(n, input.asset),
		amount: input.amount,
		resourceUrl: input.resourceUrl,
		method: input.method.toUpperCase(),
		responseStatus: input.responseStatus,
		responseSha256: await sha256Hex(input.body),
		issuedAt: input.issuedAt,
	};
}

// Codings fetch removes in every runtime; any other may arrive still encoded, with no error.
const FETCH_DECODES = new Set(['gzip', 'x-gzip', 'deflate', 'br']);

// The content fetch decoded once, or a throw: a digest of encoded bytes would depend on the hop.
export async function responseContent(response: Response): Promise<Uint8Array> {
	const codings = (response.headers.get('content-encoding') ?? '')
		.split(',')
		.map((c) => c.trim().toLowerCase())
		.filter((c) => c !== '' && c !== 'identity');
	const unknown = codings.find((c) => !FETCH_DECODES.has(c));
	if (unknown !== undefined) throw new Error(`cannot tell whether ${unknown} was removed`);
	const content = new Uint8Array(await response.arrayBuffer());
	if (codings.length > 0 && content.length === 0) {
		throw new Error(`the response declares ${codings.join(', ')} and has no content`);
	}
	return content;
}

export const DELIVERY_CORE_1 = 'delivery-core/1';

export type DeliveryInput1 = {
	readonly network: string;
	// From the requirement the buyer accepted, which need not be the first one offered.
	readonly payTo: string;
	readonly asset: string;
	readonly amount: string;
	// The resource the 402 advertised, not the url the client dialled.
	readonly resourceUrl: string;
	readonly method: string;
	// The payment header value exactly as sent, base64 and all, which both sides hold before settling.
	readonly payment: string;
	readonly responseStatus: number;
	// Decoded body bytes as received, never parsed and encoded again; an empty body is zero bytes.
	readonly body: Uint8Array;
};

export type DeliveryCore1 = {
	readonly schema: typeof DELIVERY_CORE_1;
	readonly network: string;
	readonly payTo: string;
	readonly asset: string;
	readonly amount: string;
	readonly resourceUrl: string;
	readonly method: string;
	readonly paymentSha256: string;
	readonly responseStatus: number;
	readonly responseSha256: string;
};

// Version one of x402 names a network by a word, which the official sdk maps to these.
const V1_NETWORKS: Readonly<Record<string, string>> = {
	base: 'eip155:8453',
	'base-sepolia': 'eip155:84532',
	avalanche: 'eip155:43114',
	'avalanche-fuji': 'eip155:43113',
	polygon: 'eip155:137',
	solana: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
	'solana-devnet': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
};

const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

export type AcceptedTerms = Pick<
	DeliveryInput1,
	'network' | 'payTo' | 'asset' | 'amount' | 'resourceUrl'
>;

type Requirement = {
	readonly network: string;
	readonly payTo: string;
	readonly asset: string;
	readonly amount?: string;
	readonly maxAmountRequired?: string;
	readonly resource?: string;
};

// Reads the id inputs off the requirement the buyer accepted, by the key each x402 version uses.
export function acceptedTerms(
	required: { readonly x402Version: number; readonly resource?: { readonly url?: string } },
	accepted: Requirement,
): AcceptedTerms {
	const v1 = required.x402Version === 1;
	const network = v1 ? (V1_NETWORKS[accepted.network] ?? accepted.network) : accepted.network;
	const amount = v1 ? accepted.maxAmountRequired : accepted.amount;
	const resourceUrl = v1 ? accepted.resource : required.resource?.url;
	if (amount === undefined)
		throw new Error(v1 ? 'v1 names the amount maxAmountRequired' : 'v2 names the amount amount');
	if (resourceUrl === undefined) throw new Error('the 402 advertised no resource');
	return { network, payTo: accepted.payTo, asset: accepted.asset, amount, resourceUrl };
}

// Transaction, time and payer stay beside the id, since a re-settlement or a clock changes them.
export async function deliveryCore1(input: DeliveryInput1): Promise<DeliveryCore1> {
	if (!/^\d+$/.test(input.amount)) throw new Error('amount is atomic units, digits only');
	if (!Number.isInteger(input.responseStatus)) throw new Error('responseStatus is an integer');
	if (!/^[\x21-\x7e]+$/.test(input.payment)) throw new Error('payment is the header value as sent');
	if (!CAIP2.test(input.network)) throw new Error('network is CAIP-2, e.g. eip155:8453');
	const n = input.network;
	return {
		schema: DELIVERY_CORE_1,
		network: n,
		payTo: evmLower(n, input.payTo),
		asset: evmLower(n, input.asset),
		amount: input.amount,
		resourceUrl: input.resourceUrl,
		method: input.method.toUpperCase(),
		paymentSha256: await sha256Hex(input.payment),
		responseStatus: input.responseStatus,
		responseSha256: await sha256Hex(input.body),
	};
}

// The id a seller, a buyer or a third party can each sign or point at, over RFC 8785 bytes.
export async function deliveryCoreId(
	core: DeliveryCore | DeliveryCore1 | DeliveryCore2,
): Promise<string> {
	return sha256Hex(canonical(core));
}

export const DELIVERY_CORE_2 = 'delivery-core/2';

export type DeliveryCore2 = Omit<DeliveryCore1, 'schema'> & {
	readonly schema: typeof DELIVERY_CORE_2;
};

// Parsers disagree on a repeated key (last wins, first wins, or refuse), so it is refused.
function refuseDuplicateKeys(text: string): void {
	const stack: (Set<string> | null)[] = [];
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '{') stack.push(new Set());
		else if (c === '[') stack.push(null);
		else if (c === '}' || c === ']') stack.pop();
		else if (c === '"') {
			let j = i + 1;
			while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
			const keys = stack[stack.length - 1];
			let k = j + 1;
			while (/\s/.test(text[k] ?? '')) k++;
			if (keys && text[k] === ':') {
				const key = JSON.parse(text.slice(i, j + 1)) as string;
				if (keys.has(key)) throw new Error(`payment repeats the key ${key}`);
				keys.add(key);
			}
			i = j;
		}
	}
}

// Base64 or base64url, padded or not, since a relay may re-encode a header it forwards.
function decodePayment(header: string): unknown {
	const b64 = header.trim().replace(/-/g, '+').replace(/_/g, '/');
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('payment is not base64');
	const raw = atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '='));
	const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
	const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	const value = JSON.parse(text);
	refuseDuplicateKeys(text);
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('payment does not decode to a json object');
	}
	return value;
}

// The payment object under RFC 8785, so key order and base64 flavour do not change the id.
export async function paymentDigest(header: string): Promise<string> {
	return sha256Hex(canonical(decodePayment(header)));
}

const ASCII = /^[\x20-\x7e]*$/;

// Version two hashes the decoded payment, not the header bytes, and refuses non-ascii values.
export async function deliveryCore2(input: DeliveryInput1): Promise<DeliveryCore2> {
	const one = await deliveryCore1(input);
	const core: DeliveryCore2 = {
		...one,
		schema: DELIVERY_CORE_2,
		paymentSha256: await paymentDigest(input.payment),
	};
	for (const [k, v] of Object.entries(core)) {
		if (typeof v === 'string' && !ASCII.test(v))
			throw new Error(`${k} is not ascii; percent-encode it`);
	}
	return core;
}
