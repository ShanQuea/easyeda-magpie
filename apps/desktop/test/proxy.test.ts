import type { DesktopServer } from '../src/server/server';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startDesktopServer } from '../src/server/server';
import { WorkShelf } from '../src/server/works';

describe('网络代理', () => {
	let app: DesktopServer;
	const home = mkdtempSync(join(tmpdir(), 'magpie-proxy-'));
	let knocks = 0;
	const fake = createServer((s) => {
		knocks++;
		s.destroy();
	});
	const call = async (action: string, data: unknown = {}) => {
		const res = await fetch(`http://127.0.0.1:${app.port}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-magpie-token': app.token }, body: JSON.stringify(data) });
		return { status: res.status, body: await res.json() as any };
	};
	const stored = () => JSON.parse(readFileSync(join(home, '.magpie/config.json'), 'utf8')).proxy;
	beforeAll(async () => {
		vi.stubEnv('HOME', home);
		vi.stubEnv('USERPROFILE', home);
		if (homedir() !== home)
			throw new Error('没换到临时目录，别碰真的配置');
		await new Promise<void>(r => fake.listen(0, '127.0.0.1', r));
		app = await startDesktopServer({ assets: {}, shelf: new WorkShelf(home), detect: false, online: false });
	});
	afterAll(async () => {
		await app.close();
		fake.close();
		vi.unstubAllEnvs();
	});

	it('只写端口就当本机的；存完马上从这个代理试一次，不通就说', async () => {
		expect((await call('proxy')).body).toMatchObject({ mode: 'system', url: '' });
		const { port } = fake.address() as { port: number };
		const out = (await call('proxySave', { mode: 'manual', url: String(port) })).body;
		expect(out).toMatchObject({ ok: false, route: `代理 http://127.0.0.1:${port}` });
		expect(knocks).toBeGreaterThan(0);
		expect(stored()).toEqual({ mode: 'manual', url: `http://127.0.0.1:${port}` });
		expect((await call('proxy')).body).toMatchObject({ mode: 'manual', url: `127.0.0.1:${port}` });
	});

	it('填错不存；带密码的地址显示时藏起来，原样存回去密码不丢', async () => {
		const before = stored();
		expect((await call('proxySave', { mode: 'manual', url: '127.0.0.1' })).status).toBe(400);
		expect((await call('proxySave', { mode: 'x' })).status).toBe(400);
		expect(stored()).toEqual(before);
		const { port } = fake.address() as { port: number };
		await call('proxySave', { mode: 'manual', url: `http://me:secret@127.0.0.1:${port}` });
		const shown = (await call('proxy')).body.url as string;
		expect(shown).not.toContain('secret');
		await call('proxySave', { mode: 'manual', url: shown });
		expect(stored().url).toContain('me:secret@');
	});
});
