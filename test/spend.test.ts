// A budget is held before a signed payment leaves, and every payment sent is kept with its status.

import { describe, expect, it } from 'vitest';
import {
	type Answer,
	beforeYouPay,
	memoryLedger,
	overBudget,
	paymentOf,
	spendReport,
	teppiHook,
} from '../src/index.ts';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const SELLER = 'https://seller.example/v1/quote';
const PAY_TO = '0x1111111111111111111111111111111111111111';

const answer: Answer = {
	band: 'UNRATED',
	tier: null,
	composite: null,
	why: 'not in the record yet',
	defects: [],
	matched: 'none',
	reproduce: `npx teppi-check ${SELLER}`,
};

const b64 = (v: unknown) => btoa(JSON.stringify(v));
const TERMS = {
	x402Version: 2,
	accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, payTo: PAY_TO, amount: '100' }],
};
const signed = (amount: string, payTo = PAY_TO) =>
	b64({ x402Version: 2, accepted: { ...TERMS.accepts[0], amount, payTo }, payload: {} });

// A seller that asks 100 and answers whatever status the test gives once paid.
function world(paidStatus = 200) {
	const sent: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith('https://api.teppi.xyz/v1/check')) return Response.json(answer);
		const headers = new Headers(init?.headers);
		if (headers.has('payment-signature') || headers.has('x-payment')) {
			sent.push(url);
			return new Response('{}', { status: paidStatus });
		}
		return new Response('{}', { status: 402, headers: { 'payment-required': b64(TERMS) } });
	};
	return { fetchImpl, sent };
}

describe('spend limits', () => {
	it('refuses a 402 whose every option is over the per call limit', async () => {
		const { fetchImpl } = world();
		const guarded = beforeYouPay(fetchImpl, { budget: { asset: USDC, perCall: '50' } });
		const res = await guarded(SELLER);
		expect(res.status).toBe(403);
		expect(res.headers.get('x-teppi-refused')).toMatch(/over the 50 allowed a call/);
	});

	it('pays inside the day limit, then refuses the payment that would break it before it leaves', async () => {
		const { fetchImpl, sent } = world();
		const ledger = memoryLedger();
		const guarded = beforeYouPay(fetchImpl, { budget: { asset: USDC, perDay: '150' }, ledger });
		expect((await guarded(SELLER)).status).toBe(402);
		const first = await guarded(SELLER, { headers: { 'payment-signature': signed('100') } });
		expect(first.status).toBe(200);
		const second = await guarded(SELLER, { headers: { 'payment-signature': signed('100') } });
		expect(second.status).toBe(403);
		expect(sent).toHaveLength(1);
		expect(ledger.entries().map((e) => e.amount)).toEqual([100n]);
	});

	it('does not send a payment it cannot read while a budget is set', async () => {
		const { fetchImpl, sent } = world();
		const guarded = beforeYouPay(fetchImpl, { budget: { asset: USDC, perDay: '1000' } });
		const res = await guarded(SELLER, { headers: { 'payment-signature': 'not-base64-json' } });
		expect(res.status).toBe(403);
		expect(sent).toHaveLength(0);
	});

	it('lets only what fits through when payments are sent at once', async () => {
		const { fetchImpl, sent } = world();
		const guarded = beforeYouPay(fetchImpl, { budget: { asset: USDC, perDay: '100' } });
		const paid = { headers: { 'payment-signature': signed('100') } };
		const all = await Promise.all([
			guarded(SELLER, paid),
			guarded(SELLER, paid),
			guarded(SELLER, paid),
		]);
		expect(all.map((r) => r.status).sort()).toEqual([200, 403, 403]);
		expect(sent).toHaveLength(1);
	});

	it('holds back an MPP credential it cannot read while a budget is set', async () => {
		const { fetchImpl, sent } = world();
		const guarded = beforeYouPay(fetchImpl, { budget: { asset: USDC, perDay: '1000' } });
		const res = await guarded(SELLER, { headers: { authorization: 'Payment eyJ4Ijoi' } });
		expect(res.status).toBe(403);
		expect(sent).toHaveLength(0);
	});

	it('holds the x402 client hook to the budget, counting what it let through', async () => {
		const { fetchImpl } = world();
		const hook = teppiHook({ fetchImpl, budget: { asset: USDC, perDay: '150' } });
		const context = {
			paymentRequired: { resource: { url: SELLER } },
			selectedRequirements: { payTo: PAY_TO, asset: USDC, amount: '100' },
		};
		expect(await hook(context)).toBeUndefined();
		expect(await hook(context)).toMatchObject({ abort: true });
	});

	it('holds the budget while the record cannot be reached', async () => {
		const { fetchImpl } = world();
		const down: typeof fetch = async (input, init) => {
			if (String(input).startsWith('https://api.teppi.xyz')) throw new Error('down');
			return fetchImpl(input, init);
		};
		const budget = { asset: USDC, perCall: '50' };
		const hook = teppiHook({ fetchImpl: down, budget });
		const over = {
			paymentRequired: { resource: { url: SELLER } },
			selectedRequirements: { payTo: PAY_TO, asset: USDC, amount: '100' },
		};
		expect(await hook(over)).toMatchObject({ abort: true });
		expect((await beforeYouPay(down, { fetchImpl: down, budget })(SELLER)).status).toBe(403);
	});

	it('asks Teppi nothing with the record off, and holds the same budget', async () => {
		const { fetchImpl, sent } = world();
		const asked: string[] = [];
		const seen: typeof fetch = async (input, init) => {
			asked.push(String(input));
			return fetchImpl(input, init);
		};
		const options = {
			fetchImpl: seen,
			record: false,
			budget: { asset: USDC, perDay: '150' },
		} as const;
		const guarded = beforeYouPay(seen, options);
		const pay = () => guarded(SELLER, { headers: { 'payment-signature': signed('100') } });
		expect((await guarded(SELLER)).status).toBe(402);
		expect((await pay()).status).toBe(200);
		expect((await pay()).status).toBe(403);
		const hook = teppiHook(options);
		const context = {
			paymentRequired: { resource: { url: SELLER } },
			selectedRequirements: { payTo: PAY_TO, asset: USDC, amount: '100' },
		};
		expect(await hook(context)).toBeUndefined();
		expect(await hook(context)).toMatchObject({ abort: true });
		expect(sent).toHaveLength(1);
		expect(new Set(asked)).toEqual(new Set([SELLER]));
		expect(() => beforeYouPay(seen, { record: false, payOnDelivery: true })).toThrow(
			'record: false',
		);
	});

	it('keeps a paid failure beside what it cost', async () => {
		const { fetchImpl } = world(500);
		const ledger = memoryLedger();
		const guarded = beforeYouPay(fetchImpl, { ledger });
		await guarded(SELLER, { headers: { 'payment-signature': signed('100') } });
		await guarded(SELLER, { headers: { 'payment-signature': signed('100') } });
		expect(spendReport(ledger)).toEqual([
			{ payTo: PAY_TO.toLowerCase(), paid: '200', calls: 2, onFailures: '200', failed: 2 },
		]);
	});

	it('holds a payee to its own limit and refuses another token', () => {
		const ledger = memoryLedger();
		ledger.add({ payTo: PAY_TO, asset: USDC, amount: 90n, at: 0, url: SELLER, status: 200 });
		const budget = { asset: USDC, perPayeePerDay: '100' };
		expect(overBudget(ledger, budget, { payTo: PAY_TO, asset: USDC, amount: 20n }, 1)).toMatch(
			/over the 100 allowed/,
		);
		expect(overBudget(ledger, budget, { payTo: '0x22', asset: USDC, amount: 20n }, 1)).toBeNull();
		// A day later the old payment no longer counts.
		expect(
			overBudget(ledger, budget, { payTo: PAY_TO, asset: USDC, amount: 20n }, 86_400_001),
		).toBeNull();
		expect(overBudget(ledger, budget, { payTo: PAY_TO, asset: '0xother', amount: 1n })).toMatch(
			/budget is in/,
		);
	});

	it('reads a version one payment, taking its token from the 402 that offered the payee', () => {
		const headers = new Headers({
			'x-payment': b64({ x402Version: 1, payload: { authorization: { to: PAY_TO, value: '7' } } }),
		});
		expect(paymentOf(headers, TERMS.accepts)).toEqual({ payTo: PAY_TO, asset: USDC, amount: 7n });
		expect(paymentOf(headers, [])).toBeNull();
	});
});
