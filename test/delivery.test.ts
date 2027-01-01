// The shared delivery id, held to bytes a Python stdlib run produced, so any language reruns it.
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	acceptedTerms,
	deliveryCore,
	deliveryCore1,
	deliveryCore2,
	deliveryCoreId,
	paymentDigest,
	responseContent,
	sha256Hex,
} from '../src/index.ts';

const body = new TextEncoder().encode(
	'{"results":[{"url":"https://www.rfc-editor.org/rfc/rfc9110"}]}',
);
const input = {
	network: 'eip155:8453',
	transaction: `0x${'AB'.repeat(32)}`,
	payer: `0x${'11'.repeat(20)}`,
	payTo: '0x2A462Db85807F0Ff497ddD15f5978317d079a3A1',
	asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
	amount: '3000',
	resourceUrl: 'https://api.teppi.xyz/v1/facts/price',
	method: 'post',
	responseStatus: 200,
	body,
	issuedAt: '2026-11-23T00:00:00Z',
};

describe('the delivery core', () => {
	it('names the body by its sha-256 and the whole by the sha-256 of its RFC 8785 form', async () => {
		const core = await deliveryCore(input);
		expect(core.responseSha256).toBe(
			'0e10c4bd04e6a163c5474538a6b2631c18f349cd20f25d1cd22096ac880441dd',
		);
		expect(await deliveryCoreId(core)).toBe(
			'aa0e1da8632aa2f1f28131f349b3215dd2b5073351157d9add0b9200896f63a0',
		);
	});

	it('changes its id when one byte of the body changes', async () => {
		const other = new Uint8Array(body);
		other[0] = 0x20;
		const a = await deliveryCoreId(await deliveryCore(input));
		const b = await deliveryCoreId(await deliveryCore({ ...input, body: other }));
		expect(a).not.toBe(b);
	});

	it('refuses an amount written as a decimal, since atomic units are what settled', async () => {
		await expect(deliveryCore({ ...input, amount: '0.003' })).rejects.toThrow();
	});
});

// Built, not pasted, so no literal reads as a key; the bytes match the Python run.
const payment = btoa(
	JSON.stringify({
		x402Version: 2,
		accepted: { scheme: 'exact', network: 'eip155:8453' },
		payload: {
			signature: `0x${'22'.repeat(65)}`,
			authorization: { nonce: `0x${'33'.repeat(32)}` },
		},
	}),
);
const input1 = {
	network: 'eip155:8453',
	payTo: '0x2A462Db85807F0Ff497ddD15f5978317d079a3A1',
	asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
	amount: '3000',
	resourceUrl: 'https://api.teppi.xyz/v1/facts/price',
	method: 'post',
	payment,
	responseStatus: 200,
	body,
};

describe('the delivery core, version one', () => {
	it('matches the vector a Python stdlib run produced', async () => {
		const core = await deliveryCore1(input1);
		expect(core.paymentSha256).toBe(
			'8de3d9580480d3f015bc11de81379e8bd88d4227ce4756c1bfefa9987fa2f550',
		);
		expect(await deliveryCoreId(core)).toBe(
			'9bfd3c05448fe60ddf3678a9563fb58693d13f0a4404e44bb9a5a195a83bbf99',
		);
	});

	it('hashes an empty body as zero bytes', async () => {
		const core = await deliveryCore1({ ...input1, responseStatus: 204, body: new Uint8Array() });
		expect(core.responseSha256).toBe(
			'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
		);
		expect(await deliveryCoreId(core)).toBe(
			'8d0424c0e9df5b4afbbfcb6dee726aae9d862f96e770fff4da1cde2fa8658fb6',
		);
	});

	it('keeps the status in the id when the body is empty', async () => {
		const empty = new Uint8Array();
		const ok = await deliveryCore1({ ...input1, responseStatus: 200, body: empty });
		expect(await deliveryCoreId(ok)).toBe(
			'cca5ec423424a1fed28b5bb84eda20ceeaf257c73b7ec11eaa1a9e58ba897406',
		);
	});

	it('reads the same inputs from a v1 and a v2 requirement for one offer', async () => {
		const common = { payTo: input1.payTo, asset: input1.asset };
		const v1 = acceptedTerms(
			{ x402Version: 1 },
			{ ...common, network: 'base', maxAmountRequired: '3000', resource: input1.resourceUrl },
		);
		const v2 = acceptedTerms(
			{ x402Version: 2, resource: { url: input1.resourceUrl } },
			{ ...common, network: 'eip155:8453', amount: '3000' },
		);
		expect(v1).toEqual(v2);
		expect(v2).toEqual({
			network: input1.network,
			payTo: input1.payTo,
			asset: input1.asset,
			amount: input1.amount,
			resourceUrl: input1.resourceUrl,
		});
	});

	it('refuses a v2 requirement read by the v1 amount key', () => {
		expect(() =>
			acceptedTerms(
				{ x402Version: 2, resource: { url: input1.resourceUrl } },
				{
					network: 'eip155:8453',
					payTo: input1.payTo,
					asset: input1.asset,
					maxAmountRequired: '3000',
				},
			),
		).toThrow();
	});

	it('refuses a network named by a word, since both sides must hash CAIP-2', async () => {
		await expect(deliveryCore1({ ...input1, network: 'base' })).rejects.toThrow();
	});

	it('keeps two payments apart when the seller answers both with the same bytes', async () => {
		const other = `${payment.slice(0, -4)}fX0=`;
		const a = await deliveryCoreId(await deliveryCore1(input1));
		const b = await deliveryCoreId(await deliveryCore1({ ...input1, payment: other }));
		expect(a).not.toBe(b);
	});

	it('carries no transaction, time or payer, so a re-settlement keeps the same id', async () => {
		const core = await deliveryCore1(input1);
		expect(Object.keys(core)).not.toContain('transaction');
		expect(Object.keys(core)).not.toContain('issuedAt');
		expect(Object.keys(core)).not.toContain('payer');
	});

	it('refuses a payment value that was decoded or padded with spaces', async () => {
		await expect(deliveryCore1({ ...input1, payment: ` ${payment}` })).rejects.toThrow();
	});
});

describe('the delivery core, version two', () => {
	const id = async (status: number, b: Uint8Array) =>
		deliveryCoreId(await deliveryCore2({ ...input1, responseStatus: status, body: b }));

	it('matches the three vectors a Python stdlib run produced', async () => {
		expect(await paymentDigest(payment)).toBe(
			'f4ffcc636cd822cf86ff4084da4fadad7e4b423967be41029115a1aac6f1e2c1',
		);
		expect(await id(200, body)).toBe(
			'3893ad89911d09042ab8ebffdc7c90d4941f7fc8094b6014a11fc33b16e863b1',
		);
		expect(await id(200, new Uint8Array())).toBe(
			'74bc414d7b2c25a1b2a7f7a3d48501a3ba97630aa76462373d580ad0bf17912b',
		);
		expect(await id(204, new Uint8Array())).toBe(
			'093b0fe49d099665d540e4ec81c756771194bf43992d1b12cdb1831d71dbda67',
		);
	});

	it('gives a relay that re-encodes the same payment the same id', async () => {
		const reordered = JSON.stringify(
			{
				payload: JSON.parse(atob(payment)).payload,
				accepted: JSON.parse(atob(payment)).accepted,
				x402Version: 2,
			},
			null,
			1,
		);
		const url = btoa(reordered).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
		expect(url).not.toBe(payment);
		expect(await paymentDigest(url)).toBe(await paymentDigest(payment));
	});

	it('refuses a value that is not ascii, since a stdlib verifier would escape it otherwise', async () => {
		await expect(
			deliveryCore2({ ...input1, resourceUrl: 'https://example.com/caf\u00e9' }),
		).rejects.toThrow();
	});

	it('refuses a payment that repeats a key, since parsers disagree on which one wins', async () => {
		const twice = btoa('{"x402Version":2,"payload":{"nonce":"0x01","nonce":"0x02"}}');
		await expect(paymentDigest(twice)).rejects.toThrow();
		const quoted = btoa('{"a":"\\"b\\":","b":[{"a":1},{"a":2}],"c":"{\\"a\\":1,\\"a\\":2}"}');
		await expect(paymentDigest(quoted)).resolves.toMatch(/^[0-9a-f]{64}$/);
	});

	it('writes a number the way RFC 8785 does, so 1.0 and 1 hash alike', async () => {
		expect(await paymentDigest(btoa('{"v":1.0,"z":-0}'))).toBe(
			await paymentDigest(btoa('{"z":0,"v":1}')),
		);
	});

	it('refuses a payment that does not decode to a json object', async () => {
		await expect(deliveryCore2({ ...input1, payment: btoa('[1]') })).rejects.toThrow();
	});
});

type ContentVector = {
	readonly name: string;
	readonly contentEncoding: string | null;
	readonly wire: string;
	readonly refused?: boolean;
	readonly responseSha256?: string;
	readonly contentLength?: number;
	readonly declaredLength?: number;
	readonly neverSha256: readonly string[];
};

describe('the content a delivery hashes, over a real connection', () => {
	const vectors = JSON.parse(
		readFileSync(new URL('./fixtures/response-content.json', import.meta.url), 'utf8'),
	) as ContentVector[];
	let server: Server;
	let origin = '';

	beforeAll(async () => {
		server = createServer((req, res) => {
			const v = vectors[Number(req.url?.slice(1))] as ContentVector;
			const wire = Buffer.from(v.wire, 'base64');
			if (v.contentEncoding !== null) res.setHeader('content-encoding', v.contentEncoding);
			res.setHeader('content-length', wire.length);
			res.end(wire);
		});
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(() => server.close());

	it.each(vectors.map((v, i) => [v.name, i] as const))('%s', async (_, i) => {
		const v = vectors[i] as ContentVector;
		const response = await fetch(`${origin}/${i}`);
		if (v.refused) {
			await expect(responseContent(response)).rejects.toThrow();
			return;
		}
		const content = await responseContent(response);
		const digest = await sha256Hex(content);
		expect(digest).toBe(v.responseSha256);
		expect(v.neverSha256).not.toContain(digest);
		expect(content.length).toBe(v.contentLength);
		expect(Number(response.headers.get('content-length'))).toBe(v.declaredLength);
	});
});
