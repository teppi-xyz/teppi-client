// A delivery tied to the AP2 mandate it was paid under, held to AP2's own published example token.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	checkoutHash,
	closedMandateJwt,
	deliveryCore,
	deliveryIntent,
	deliveryIntentId,
	mandateReference,
	readCheckout,
} from '../src/index.ts';

const fx = JSON.parse(
	readFileSync(new URL('./fixtures/ap2-checkout.json', import.meta.url), 'utf8'),
);

const core = () =>
	deliveryCore({
		network: 'eip155:8453',
		transaction: `0x${'AB'.repeat(32)}`,
		payer: `0x${'11'.repeat(20)}`,
		payTo: '0x2A462Db85807F0Ff497ddD15f5978317d079a3A1',
		asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
		amount: '3000',
		resourceUrl: 'https://api.teppi.xyz/v1/facts/price',
		method: 'post',
		responseStatus: 200,
		body: new TextEncoder().encode(
			'{"results":[{"url":"https://www.rfc-editor.org/rfc/rfc9110"}]}',
		),
		issuedAt: '2026-11-23T00:00:00Z',
	});

describe('the mandate a delivery was paid under', () => {
	it("works out the checkout hash AP2's example states, from the checkout it discloses", async () => {
		const read = await readCheckout(fx.single);
		expect(read.declared).toEqual([fx.checkout_hash]);
		expect(read.computed).toEqual([fx.checkout_hash]);
		expect(read.holds).toBe(true);
	});

	it('reads the same closed mandate reference through a delegation chain as without one', async () => {
		expect(await mandateReference(fx.single)).toBe(fx.mandate_reference);
		expect(await mandateReference(fx.chain)).toBe(fx.mandate_reference);
		expect(closedMandateJwt(fx.chain)).toBe(closedMandateJwt(fx.single));
	});

	it('says a checkout no longer holds once one byte of the disclosed checkout moves', async () => {
		const parts = (fx.single as string).split('~');
		const at = parts.findIndex(
			(p, i) => i > 0 && Buffer.from(p, 'base64url').toString('utf8').includes('"checkout_jwt"'),
		);
		const moved = Buffer.from(parts[at] ?? '', 'base64url')
			.toString('utf8')
			.replace('", "eyJ', '", "eyK');
		parts[at] = Buffer.from(moved, 'utf8').toString('base64url');
		const read = await readCheckout(parts.join('~'));
		expect(read.computed).not.toEqual([fx.checkout_hash]);
		expect(read.holds).toBe(false);
	});

	it('binds the delivery core id to the hash, matching bytes Python wrote', async () => {
		const c = await core();
		const byCheckout = await deliveryIntent(c, {
			scheme: 'ap2',
			kind: 'checkout_hash',
			value: fx.checkout_hash,
		});
		expect(byCheckout.delivery).toBe(fx.delivery_core_id);
		expect(await deliveryIntentId(byCheckout)).toBe(fx.binding_checkout_hash);
		const byRef = await deliveryIntent(c, {
			scheme: 'ap2',
			kind: 'mandate_reference',
			value: fx.mandate_reference,
		});
		expect(await deliveryIntentId(byRef)).toBe(fx.binding_mandate_reference);
	});

	it('refuses a mandate reference for verifiable intent, which defines none, and a value that is not a hash', async () => {
		const c = await core();
		await expect(
			deliveryIntent(c, {
				scheme: 'verifiable-intent',
				kind: 'mandate_reference',
				value: fx.mandate_reference,
			}),
		).rejects.toThrow(/defines no mandate reference/);
		await expect(
			deliveryIntent(c, { scheme: 'ap2', kind: 'checkout_hash', value: 'abc' }),
		).rejects.toThrow(/43 characters/);
	});

	it('hashes the checkout jwt as ascii and refuses anything else', async () => {
		await expect(checkoutHash('eyJé')).rejects.toThrow(/ascii/);
	});
});
