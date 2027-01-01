// Limits on what an agent may pay, and a ledger of every payment it sent and what came back.

// Amounts are in the token's smallest unit, as a 402 names them, so nothing is a float.
export type Budget = {
	// The token the limits are in; a payment in any other token is refused while a budget is set.
	readonly asset: string;
	readonly perCall?: string;
	// Over the last 24 hours, not a calendar day, so a burst at midnight is not paid twice.
	readonly perDay?: string;
	readonly perPayeePerDay?: string;
};

export type Payment = {
	readonly payTo: string;
	readonly asset: string;
	readonly amount: bigint;
};

export type SpendEntry = Payment & {
	readonly at: number;
	readonly url: string;
	// The status the paid request came back with, or null when nothing came back at all.
	readonly status: number | null;
};

export type SpendLedger = {
	readonly entries: () => readonly SpendEntry[];
	readonly add: (entry: SpendEntry) => void;
};

// Kept in memory; pass your own to keep spend across restarts or share it between agents.
export function memoryLedger(): SpendLedger {
	const kept: SpendEntry[] = [];
	return { entries: () => kept, add: (e) => kept.push(e) };
}

export const DAY_MS = 86_400_000;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Why this payment would break the budget, or null when it fits.
export function overBudget(
	ledger: SpendLedger,
	budget: Budget,
	payment: Payment,
	now = Date.now(),
): string | null {
	if (!same(payment.asset, budget.asset)) {
		return `pays in ${payment.asset}, and the budget is in ${budget.asset}`;
	}
	if (budget.perCall !== undefined && payment.amount > BigInt(budget.perCall)) {
		return `asks ${payment.amount}, over the ${budget.perCall} allowed a call`;
	}
	const recent = ledger.entries().filter((e) => now - e.at < DAY_MS && same(e.asset, budget.asset));
	const sum = (xs: readonly SpendEntry[]) => xs.reduce((s, e) => s + e.amount, 0n);
	if (budget.perDay !== undefined) {
		const day = sum(recent) + payment.amount;
		if (day > BigInt(budget.perDay)) {
			return `would bring 24 hours of spend to ${day}, over the ${budget.perDay} allowed`;
		}
	}
	if (budget.perPayeePerDay !== undefined) {
		const payee = sum(recent.filter((e) => same(e.payTo, payment.payTo))) + payment.amount;
		if (payee > BigInt(budget.perPayeePerDay)) {
			return `would bring 24 hours paid to ${payment.payTo} to ${payee}, over the ${budget.perPayeePerDay} allowed`;
		}
	}
	return null;
}

type Accept = { readonly payTo?: string; readonly asset?: string; readonly amount?: string };

const decode = (header: string): Record<string, unknown> | null => {
	try {
		return JSON.parse(atob(header)) as Record<string, unknown>;
	} catch {
		return null;
	}
};

// What a signed payment header pays, read the way the seller will read it.
export function paymentOf(headers: Headers, offered: readonly Accept[] = []): Payment | null {
	const v2 = headers.get('payment-signature');
	if (v2 !== null) {
		const accepted = decode(v2)?.accepted as Accept | undefined;
		if (accepted?.payTo && accepted.asset && accepted.amount && /^\d+$/.test(accepted.amount)) {
			return { payTo: accepted.payTo, asset: accepted.asset, amount: BigInt(accepted.amount) };
		}
		return null;
	}
	const v1 = headers.get('x-payment');
	if (v1 === null) return null;
	const auth = (decode(v1)?.payload as { authorization?: { to?: string; value?: string } })
		?.authorization;
	if (!auth?.to || !auth.value || !/^\d+$/.test(auth.value)) return null;
	// A version one payload names no token, so it is taken from the 402 that offered this payee.
	const asset = offered.find(
		(o) => o.payTo !== undefined && same(o.payTo, auth.to as string),
	)?.asset;
	return asset === undefined ? null : { payTo: auth.to, asset, amount: BigInt(auth.value) };
}

export type PayeeSpend = {
	readonly payTo: string;
	readonly paid: string;
	readonly calls: number;
	// Paid for answers that came back other than 2xx, or never came back.
	readonly onFailures: string;
	readonly failed: number;
};

// A 2xx is only what the seller said; whether it delivered is what Teppi checks, not this.
export function spendReport(ledger: SpendLedger, since = 0): PayeeSpend[] {
	const by = new Map<string, { paid: bigint; calls: number; onFailures: bigint; failed: number }>();
	for (const e of ledger.entries()) {
		if (e.at < since) continue;
		const key = e.payTo.toLowerCase();
		const s = by.get(key) ?? { paid: 0n, calls: 0, onFailures: 0n, failed: 0 };
		s.paid += e.amount;
		s.calls += 1;
		if (e.status === null || e.status < 200 || e.status > 299) {
			s.onFailures += e.amount;
			s.failed += 1;
		}
		by.set(key, s);
	}
	return [...by]
		.map(([payTo, s]) => ({
			payTo,
			paid: s.paid.toString(),
			calls: s.calls,
			onFailures: s.onFailures.toString(),
			failed: s.failed,
		}))
		.sort((a, b) =>
			BigInt(b.paid) > BigInt(a.paid) ? 1 : BigInt(b.paid) < BigInt(a.paid) ? -1 : 0,
		);
}
