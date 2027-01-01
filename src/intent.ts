// Ties a checked delivery to the mandate it was paid under, by the hash AP2 and VI define.

import { type DeliveryCore, deliveryCoreId, sha256Hex } from './delivery.ts';
import { canonical } from './index.ts';

export const DELIVERY_INTENT = 'delivery-intent/0';

const b64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

const fromB64url = (s: string) => {
	const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

const ascii = (s: string) => {
	if (!/^[\x21-\x7e]*$/.test(s)) throw new Error('a compact token is printable ascii only');
	return new TextEncoder().encode(s);
};

// AP2 and Verifiable Intent define it alike; the payment mandate carries it as transaction_id.
export async function checkoutHash(checkoutJwt: string): Promise<string> {
	return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', ascii(checkoutJwt))));
}

// The closed mandate at the end of a delegation chain, as AP2's own SDK cuts it out.
export function closedMandateJwt(token: string): string {
	const last = token.split('~~').at(-1) ?? '';
	const jwt = last.split('~')[0] ?? '';
	if (jwt.split('.').length !== 3) throw new Error('no compact jwt at the end of the chain');
	return jwt;
}

// AP2's SDK puts this in a receipt's reference, the same whatever hops came before.
export async function mandateReference(token: string): Promise<string> {
	return checkoutHash(closedMandateJwt(token));
}

type Found = { checkoutJwt: string[]; declared: string[] };

// A claim named checkout_jwt or checkout_hash, whether in a payload or an SD-JWT disclosure.
function note(name: unknown, v: unknown, found: Found): void {
	if (typeof v !== 'string') return;
	if (name === 'checkout_jwt') found.checkoutJwt.push(v);
	if (name === 'checkout_hash') found.declared.push(v);
}

function walk(value: unknown, found: Found): void {
	if (Array.isArray(value)) {
		// An SD-JWT disclosure of one claim is [salt, name, value].
		if (value.length === 3) note(value[1], value[2], found);
		for (const v of value) walk(v, found);
		return;
	}
	if (value === null || typeof value !== 'object') return;
	for (const [k, v] of Object.entries(value)) {
		note(k, v, found);
		walk(v, found);
	}
}

const json = (bytes: Uint8Array): unknown => {
	try {
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
};

export type CheckoutRead = {
	// The hash of every checkout_jwt the token discloses, worked out here.
	readonly computed: readonly string[];
	// Every checkout_hash the token states, in a payload or a disclosure.
	readonly declared: readonly string[];
	// True only when something was disclosed and every stated hash is one worked out from it.
	readonly holds: boolean;
};

// Says whether the checkout hash a mandate states is the one its disclosed checkout gives.
export async function readCheckout(token: string): Promise<CheckoutRead> {
	const found: Found = { checkoutJwt: [], declared: [] };
	for (const segment of token.split('~')) {
		if (segment.length === 0) continue;
		const parts = segment.split('.');
		if (parts.length === 3) walk(json(fromB64url(parts[1] ?? '')), found);
		else walk(json(fromB64url(segment)), found);
	}
	const computed = [...new Set(await Promise.all(found.checkoutJwt.map(checkoutHash)))];
	const declared = [...new Set(found.declared)];
	const holds =
		computed.length > 0 && declared.length > 0 && declared.every((d) => computed.includes(d));
	return { computed, declared, holds };
}

export type IntentRef = {
	readonly scheme: 'ap2' | 'verifiable-intent';
	// checkout_hash is the one both schemes share; mandate_reference is AP2's receipt reference.
	readonly kind: 'checkout_hash' | 'mandate_reference';
	// Unpadded base64url of a sha-256.
	readonly value: string;
};

export type DeliveryIntent = {
	readonly schema: typeof DELIVERY_INTENT;
	readonly delivery: string;
	readonly intent: IntentRef;
};

// The core stays as it is, so its id still matches anyone's who never heard of a mandate.
export async function deliveryIntent(
	core: DeliveryCore,
	intent: IntentRef,
): Promise<DeliveryIntent> {
	if (intent.scheme !== 'ap2' && intent.scheme !== 'verifiable-intent') {
		throw new Error('the scheme is ap2 or verifiable-intent');
	}
	if (intent.kind !== 'checkout_hash' && intent.kind !== 'mandate_reference') {
		throw new Error('the kind is checkout_hash or mandate_reference');
	}
	if (intent.scheme === 'verifiable-intent' && intent.kind === 'mandate_reference') {
		throw new Error('verifiable intent defines no mandate reference, only checkout_hash');
	}
	if (!/^[A-Za-z0-9_-]{43}$/.test(intent.value)) {
		throw new Error('the value is a sha-256 in unpadded base64url, 43 characters');
	}
	return {
		schema: DELIVERY_INTENT,
		delivery: await deliveryCoreId(core),
		intent: { scheme: intent.scheme, kind: intent.kind, value: intent.value },
	};
}

export async function deliveryIntentId(binding: DeliveryIntent): Promise<string> {
	return sha256Hex(canonical(binding));
}
