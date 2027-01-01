// A daily Permit2 allowance for buying through Teppi: sign once a day, then each call names it.

import { DEFAULT_ORIGIN } from './index.ts';

export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const ALLOWANCE_HEADER = 'x-teppi-allowance';
export const REQUEST_HEADER = 'x-teppi-request';

// The most an allowance may hold, in USDC atomic units, and the longest it may last.
export const ALLOWANCE_MAX_ATOMIC = 20_000_000n;
export const ALLOWANCE_MAX_SECONDS = 86_400;
// What is signed when no amount is named, well under the most.
export const ALLOWANCE_DEFAULT_ATOMIC = 5_000_000n;

export type AllowanceTerms = {
	readonly permit2: string;
	readonly chain_id: number;
	readonly token: string;
	readonly spender: string;
	readonly max_amount: string;
	readonly max_seconds: number;
	readonly owner?: string;
	readonly next_nonce?: number;
};

export type PermitMessage = {
	readonly details: {
		readonly token: string;
		readonly amount: bigint;
		readonly expiration: number;
		readonly nonce: number;
	};
	readonly spender: string;
	readonly sigDeadline: bigint;
};

// Exactly what Permit2 hashes, in the shape viem's and ethers' signTypedData take.
export function dailyPermit(o: {
	readonly spender: string;
	readonly nonce: number;
	readonly amountAtomic?: bigint;
	readonly seconds?: number;
	readonly now?: number;
}) {
	const amount = o.amountAtomic ?? ALLOWANCE_DEFAULT_ATOMIC;
	const seconds = o.seconds ?? ALLOWANCE_MAX_SECONDS;
	if (amount <= 0n || amount > ALLOWANCE_MAX_ATOMIC) {
		throw new RangeError('an allowance holds more than nothing and twenty dollars at most');
	}
	if (seconds <= 0 || seconds > ALLOWANCE_MAX_SECONDS) {
		throw new RangeError('an allowance lasts a day at most');
	}
	const now = Math.floor((o.now ?? Date.now()) / 1000);
	const message: PermitMessage = {
		details: { token: BASE_USDC, amount, expiration: now + seconds, nonce: o.nonce },
		spender: o.spender,
		// Long enough for the operator to send it, short enough that a leaked copy soon expires.
		sigDeadline: BigInt(now + 600),
	};
	return {
		domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 },
		types: {
			PermitSingle: [
				{ name: 'details', type: 'PermitDetails' },
				{ name: 'spender', type: 'address' },
				{ name: 'sigDeadline', type: 'uint256' },
			],
			PermitDetails: [
				{ name: 'token', type: 'address' },
				{ name: 'amount', type: 'uint160' },
				{ name: 'expiration', type: 'uint48' },
				{ name: 'nonce', type: 'uint48' },
			],
		},
		primaryType: 'PermitSingle' as const,
		message,
	};
}

export type TypedDataSigner = {
	readonly address: string;
	// Takes a viem account or an ethers-style wrapper as it is; it is handed dailyPermit's value.
	readonly signTypedData: (data: never) => Promise<string>;
};

export type Allowance = {
	readonly allowance: string;
	readonly token: string;
	readonly owner: string;
	readonly amount: string;
	readonly expires_at: string;
	readonly registered: boolean;
	readonly transaction: string | null;
};

export class AllowanceRefused extends Error {
	readonly status: number;
	readonly error: string;
	constructor(status: number, error: string, message: string) {
		super(message);
		this.status = status;
		this.error = error;
	}
}

type Options = { readonly origin?: string; readonly fetch?: typeof fetch };

async function asJson<T>(r: Response): Promise<T> {
	const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
	if (!r.ok) {
		throw new AllowanceRefused(
			r.status,
			String(body.error ?? body.code ?? 'refused'),
			String(body.message ?? r.statusText),
		);
	}
	return body as T;
}

// Signs today's permit with the buyer's own key and registers it; the token comes back once.
export async function openAllowance(
	signer: TypedDataSigner,
	o: Options & { readonly amountAtomic?: bigint; readonly seconds?: number } = {},
): Promise<Allowance> {
	const origin = o.origin ?? DEFAULT_ORIGIN;
	const f = o.fetch ?? fetch;
	const terms = await asJson<AllowanceTerms>(
		await f(`${origin}/v1/allowances?owner=${encodeURIComponent(signer.address)}`),
	);
	if (terms.next_nonce === undefined) throw new Error('the router did not name the next nonce');
	const data = dailyPermit({
		spender: terms.spender,
		nonce: terms.next_nonce,
		...(o.amountAtomic === undefined ? {} : { amountAtomic: o.amountAtomic }),
		...(o.seconds === undefined ? {} : { seconds: o.seconds }),
	});
	const signature = await signer.signTypedData(data as never);
	const m = data.message;
	return asJson<Allowance>(
		await f(`${origin}/v1/allowances`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				owner: signer.address,
				permit: {
					details: { ...m.details, amount: m.details.amount.toString() },
					spender: m.spender,
					sigDeadline: m.sigDeadline.toString(),
				},
				signature,
			}),
		}),
	);
}

// A fetch that pays from the allowance; send your own request id again to retry one purchase.
export function payFromAllowance(inner: typeof fetch, token: string): typeof fetch {
	return async (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set(ALLOWANCE_HEADER, token);
		if (!headers.has(REQUEST_HEADER)) headers.set(REQUEST_HEADER, crypto.randomUUID());
		return inner(input, { ...init, headers });
	};
}
