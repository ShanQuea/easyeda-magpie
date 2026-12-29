import type { DesktopServer } from '../src/server/server';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startDesktopServer } from '../src/server/server';
import { WorkShelf } from '../src/server/works';
import { pastedParts } from '../src/shared/parts';

describe('认粘贴的清单', () => {
	it('一行一颗，编号后面的整数是数量', () => {
		expect(pastedParts('C16581\tTP4056\tESOP-8\t20\nc25744 x100\nC8734，5个')).toEqual([{ lcsc: 'C16581', qty: 20 }, { lcsc: 'C25744', qty: 100 }, { lcsc: 'C8734', qty: 5 }]);
	});

	it('封装、单价、阻值不当数量', () => {
		expect(pastedParts('C25744 0402 10k 1%\nC15850 1206 0.05\nC1525 100nF')).toEqual([{ lcsc: 'C25744' }, { lcsc: 'C15850' }, { lcsc: 'C1525' }]);
	});

	it('一行好几个编号就不猜数量，型号里的 C 不算编号', () => {
		expect(pastedParts('C16581, C8734 20')).toEqual([{ lcsc: 'C16581' }, { lcsc: 'C8734' }]);
		expect(pastedParts('ESP32-C3\nSTM32G030C8T6\nCC1101')).toEqual([]);
	});
});

describe('我的料存在用户配置里', () => {
	let app: DesktopServer;
	const home = mkdtempSync(join(tmpdir(), 'magpie-parts-'));
	const call = async (action: string, data: unknown = {}) => {
		const res = await fetch(`http://127.0.0.1:${app.port}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-magpie-token': app.token }, body: JSON.stringify(data) });
		return { status: res.status, body: await res.json() as any };
	};
	beforeAll(async () => {
		vi.stubEnv('HOME', home);
		vi.stubEnv('USERPROFILE', home);
		if (homedir() !== home)
			throw new Error('没换到临时目录，别碰真的配置');
		app = await startDesktopServer({ assets: {}, shelf: new WorkShelf(home), detect: false, online: false });
	});
	afterAll(async () => {
		await app.close();
		vi.unstubAllEnvs();
	});

	it('存了能读回来，别的设置不动', async () => {
		expect((await call('parts')).body).toEqual({ items: [] });
		const items = [{ lcsc: 'c16581', mpn: 'TP4056', qty: 20, note: '优先用' }, { lcsc: 'C8734' }];
		expect((await call('partsSave', { items, notes: '电阻用 0603' })).status).toBe(200);
		expect((await call('parts')).body).toEqual({ items: [{ lcsc: 'C16581', mpn: 'TP4056', qty: 20, note: '优先用' }, { lcsc: 'C8734' }], notes: '电阻用 0603' });
		expect(JSON.parse(readFileSync(join(home, '.magpie/config.json'), 'utf8'))).toMatchObject({ version: 1, channels: [], parts: { notes: '电阻用 0603' } });
		await call('partsSave', { items: [] });
		expect((await call('parts')).body).toEqual({ items: [] });
	});

	it('填得不对就不存', async () => {
		await call('partsSave', { items: [{ lcsc: 'C1' }] });
		expect((await call('partsSave', { items: [{ lcsc: 'TP4056' }] })).status).toBe(400);
		expect((await call('partsSave', { items: [{ lcsc: 'C2', qty: -1 }] })).status).toBe(400);
		expect((await call('parts')).body.items).toEqual([{ lcsc: 'C1' }]);
		expect(existsSync(join(home, '.magpie/config.json'))).toBe(true);
	});
});
