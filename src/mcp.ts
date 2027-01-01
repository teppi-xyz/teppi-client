#!/usr/bin/env node
// Lets an MCP client that only launches local commands reach the remote server over stdio.

import { realpathSync } from 'node:fs';
import { argv, env, exit, stderr, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const REMOTE_MCP = 'https://api.teppi.xyz/mcp';
const USER_AGENT = 'teppi-client-mcp/0.26.0';

export type Posted = {
	readonly status: number;
	readonly contentType: string;
	readonly text: string;
	readonly session: string | null;
};
export type Post = (body: string, session: string | null) => Promise<Posted>;

type Id = string | number | null;

const failure = (id: Id, code: number, message: string): string =>
	JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });

// A notification has no id, so nothing may be written back for it, even on failure.
function idOf(message: unknown): Id | undefined {
	if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined;
	const id = (message as { id?: unknown }).id;
	return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}

// A streamed answer carries each message on data lines; anything else is read as one json body.
export function messagesOf(contentType: string, text: string): string[] {
	if (!contentType.includes('text/event-stream')) {
		const whole = text.trim();
		return whole.length === 0 ? [] : [whole];
	}
	const out: string[] = [];
	for (const event of text.split(/\r?\n\r?\n/)) {
		const data = event
			.split(/\r?\n/)
			.filter((l) => l.startsWith('data:'))
			.map((l) => l.slice(5).replace(/^ /, ''))
			.join('\n')
			.trim();
		if (data.length > 0) out.push(data);
	}
	return out;
}

// One line from the client in, the lines to write back out, keeping the server's session.
export function createRelay(post: Post): (line: string) => Promise<string[]> {
	let session: string | null = null;
	return async (line) => {
		const text = line.trim();
		if (text.length === 0) return [];
		let message: unknown;
		try {
			message = JSON.parse(text);
		} catch {
			return [failure(null, -32700, 'the line is not json')];
		}
		const id = idOf(message);
		let answer: Posted;
		try {
			answer = await post(text, session);
		} catch (err) {
			return id === undefined
				? []
				: [
						failure(
							id,
							-32603,
							`the remote server could not be reached: ${(err as Error).message}`,
						),
					];
		}
		if (answer.session) session = answer.session;
		const found = messagesOf(answer.contentType, answer.text).filter((m) => {
			try {
				JSON.parse(m);
				return true;
			} catch {
				return false;
			}
		});
		if (found.length > 0) return found;
		if (answer.status < 300 || id === undefined) return [];
		return [failure(id, -32603, `the remote server answered ${answer.status}`)];
	};
}

export function httpPost(url: string): Post {
	return async (body, session) => {
		const res = await fetch(url, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'user-agent': USER_AGENT,
				...(session ? { 'mcp-session-id': session } : {}),
			},
			body,
			signal: AbortSignal.timeout(60_000),
		});
		return {
			status: res.status,
			contentType: res.headers.get('content-type') ?? '',
			text: await res.text(),
			session: res.headers.get('mcp-session-id'),
		};
	};
}

function main(): void {
	if (argv[2] !== 'mcp') {
		stderr.write('usage: npx -y teppi-client mcp   (an MCP server over stdio for local clients)\n');
		exit(1);
	}
	const relay = createRelay(httpPost(env.TEPPI_MCP_URL ?? REMOTE_MCP));
	// Lines are answered in the order they came, the way a stdio server is expected to.
	let queue = Promise.resolve();
	createInterface({ input: stdin }).on('line', (line) => {
		queue = queue.then(async () => {
			for (const out of await relay(line)) stdout.write(`${out}\n`);
		});
	});
}

// npx runs a bin through a link, so both sides are resolved before they are compared.
const invoked = (): boolean => {
	try {
		return !!argv[1] && realpathSync(argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
};
if (invoked()) main();
