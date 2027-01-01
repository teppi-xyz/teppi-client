import { describe, expect, it } from 'vitest';
import { createRelay, messagesOf, type Post } from '../src/mcp.ts';

const json = (text: string, status = 200, session: string | null = null) => ({
	status,
	contentType: 'application/json',
	text,
	session,
});

describe('the stdio relay', () => {
	it('hands a request to the remote server and its answer back, keeping the session', async () => {
		const seen: Array<string | null> = [];
		const post: Post = async (_body, session) => {
			seen.push(session);
			return json('{"jsonrpc":"2.0","id":1,"result":{}}', 200, 's1');
		};
		const relay = createRelay(post);
		expect(await relay('{"jsonrpc":"2.0","id":1,"method":"initialize"}')).toEqual([
			'{"jsonrpc":"2.0","id":1,"result":{}}',
		]);
		await relay('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
		expect(seen).toEqual([null, 's1']);
	});

	it('writes nothing back for a notification, even when the server fails', async () => {
		const relay = createRelay(async () => json('', 500));
		expect(await relay('{"jsonrpc":"2.0","method":"notifications/initialized"}')).toEqual([]);
	});

	it('answers a request with an error when the server cannot be reached or fails', async () => {
		const down = createRelay(async () => {
			throw new Error('offline');
		});
		const [out] = await down('{"jsonrpc":"2.0","id":7,"method":"tools/list"}');
		expect(JSON.parse(out as string)).toMatchObject({ id: 7, error: { code: -32603 } });
		const html = createRelay(async () => ({
			status: 502,
			contentType: 'text/html',
			text: '<html>',
			session: null,
		}));
		const [bad] = await html('{"jsonrpc":"2.0","id":"a","method":"tools/list"}');
		expect(JSON.parse(bad as string)).toMatchObject({ id: 'a', error: { code: -32603 } });
	});

	it('refuses a line that is not json', async () => {
		const relay = createRelay(async () => json('{}'));
		expect(JSON.parse((await relay('nope'))[0] as string)).toMatchObject({
			id: null,
			error: { code: -32700 },
		});
	});

	it('reads every message out of a streamed answer', () => {
		const text = 'event: message\ndata: {"id":1}\n\nevent: message\ndata: {"id":2}\n\n';
		expect(messagesOf('text/event-stream', text)).toEqual(['{"id":1}', '{"id":2}']);
	});
});
