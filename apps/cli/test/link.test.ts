import type { Exec } from '../src/eda/cli-host';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { CliHost } from '../src/eda/cli-host';
import { EditorLink, LinkLost } from '../src/eda/link';

const open: Array<{ close: () => void }> = [];
afterEach(() => open.splice(0).forEach(x => x.close()));

function editor(answer: (method: string, socket: WebSocket) => unknown, joins = true) {
	const invoked: string[] = [];
	const linked: string[] = [];
	const exec: Exec = async (_args, input) => {
		const ok = (value: unknown) => ({ status: 0, stdout: `${JSON.stringify({ ok: true, value, logs: [] })}\n`, stderr: '' });
		const link = /'cli\.link', (\[.*?\]),/.exec(input ?? '');
		if (link) {
			invoked.push('cli.link');
			if (!joins)
				return ok({ result: false });
			const socket = new WebSocket((JSON.parse(link[1]!) as string[])[0]!);
			open.push(socket);
			await new Promise(resolve => socket.once('open', resolve));
			socket.on('message', (data) => {
				const { n, method } = JSON.parse(String(data)) as { n: number; method: string };
				linked.push(method);
				const reply = answer(method, socket);
				if (reply !== undefined)
					socket.send(JSON.stringify({ n, reply }));
			});
			return ok({ result: true });
		}
		const request = /const request = (.*);/.exec(input ?? '');
		if (request)
			invoked.push((JSON.parse(request[1]!) as { method: string }).method);
		return ok({ result: 'by invoke' });
	};
	const host = CliHost.attach('s', { runtime: { code: '/*RUNTIME*/', id: 'r' }, confirm: async () => false, exec, link: true });
	open.push({ close: () => void host.close() });
	return { host, invoked, linked };
}

describe('和嘉立创的长连接', () => {
	it('第一句装运行时，后面都走长连接，不再起命令行', async () => {
		const { host, invoked, linked } = editor(() => ({ result: 'by link', logs: [] }));
		expect(await host.readNetlist()).toBe('by invoke');
		expect(await host.readNetlist()).toBe('by link');
		expect(await host.runDrc()).toBe('by link');
		expect(invoked).toEqual(['readNetlist', 'cli.link']);
		expect(linked).toEqual(['readNetlist', 'runDrc']);
	});

	it('连不上就老实用命令行，也不反复试', async () => {
		const { host, invoked } = editor(() => undefined, false);
		for (let i = 0; i < 3; i++)
			expect(await host.readNetlist()).toBe('by invoke');
		expect(invoked).toEqual(['readNetlist', 'cli.link', 'readNetlist', 'readNetlist']);
	});

	it('话说到一半断了：不重发（可能已经画上去了），报清楚；下一句改走命令行', async () => {
		const { host, invoked } = editor((_, socket) => void socket.terminate());
		await host.readNetlist();
		await expect(host.runDrc()).rejects.toThrow('可能没做完');
		expect(await host.readNetlist()).toBe('by invoke');
		expect(invoked).toEqual(['readNetlist', 'cli.link', 'readNetlist']);
	});

	it('编辑器那边报的错原样带回来', async () => {
		const { host } = editor(() => ({ error: '没有这个器件', logs: [] }));
		await host.readNetlist();
		await expect(host.readNetlist()).rejects.toThrow('没有这个器件');
	});

	it('口令不对连不进来，也只收第一个', async () => {
		const link = await EditorLink.listen();
		open.push(link);
		const join = (url: string) => new Promise<boolean>((resolve) => {
			const socket = new WebSocket(url);
			open.push(socket);
			socket.once('open', () => setTimeout(() => resolve(socket.readyState === WebSocket.OPEN), 100));
			socket.once('error', () => resolve(false));
		});
		expect(await join(link.url.slice(0, -4))).toBe(false);
		expect(link.ready).toBe(false);
		await expect(link.call('x', [], 100)).rejects.toThrow(LinkLost);
		expect(await join(link.url)).toBe(true);
		expect(await join(link.url)).toBe(false);
	});
});
