import type { DesktopServer } from '../src/server/server';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { brickHash, builtinLibrary } from '@jlc-magpie/bricks';
import { saveProof } from '@jlc-magpie/bricks/node';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startDesktopServer } from '../src/server/server';
import { WorkShelf } from '../src/server/works';

const brick = { ...structuredClone(builtinLibrary().get('sensor.aht20')!), id: 'sensor.my-aht20', version: '0.1.0', status: 'draft' as const };

describe('自己的积木', () => {
	let app: DesktopServer;
	const home = mkdtempSync(join(tmpdir(), 'magpie-own-'));
	const folder = join(home, 'bricks');
	const call = async (action: string, data: unknown = {}) => {
		const res = await fetch(`http://127.0.0.1:${app.port}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-magpie-token': app.token }, body: JSON.stringify(data) });
		return { status: res.status, body: await res.json() as any };
	};
	beforeAll(async () => {
		vi.stubEnv('HOME', home);
		vi.stubEnv('USERPROFILE', home);
		vi.stubEnv('MAGPIE_BRICKS', folder);
		if (homedir() !== home)
			throw new Error('没换到临时目录，别碰真的积木');
		app = await startDesktopServer({ assets: {}, shelf: new WorkShelf(home), detect: false, online: false });
		app.studio.setEnv({ ai: false });
	});
	afterAll(async () => {
		await app.close();
		vi.unstubAllEnvs();
	});

	it('导入别人的文件：一律当草稿；坏文件、重名、内置的不收', async () => {
		expect((await call('brickImport', { json: JSON.stringify({ ...brick, status: 'board-verified' }) })).body).toEqual({ id: brick.id });
		expect((await call('brickShelf')).body.mine).toMatchObject([{ brick: { id: brick.id, status: 'draft' }, standing: { level: 'draft' } }]);
		expect((await call('brickImport', { json: '不是积木' })).body.error).toBe('这个文件不是积木');
		expect((await call('brickImport', { json: JSON.stringify(brick) })).body.error).toContain('同名');
		expect((await call('brickImport', { json: JSON.stringify(builtinLibrary().get('sensor.aht20')) })).body.error).toContain('自带');
	});

	it('没查完不能发布；查完了给出电路，改名字不影响查过的结果', async () => {
		expect((await call('brickPublish', { id: brick.id, consent: true })).body.error).toContain('还差一步');
		const hash = await brickHash(brick);
		for (const gate of ['structure', 'parts', 'manual', 'board'] as const)
			await saveProof(brick.id, { kind: 'machine', hash, gate, ok: true, at: '2026-12-29T00:00:00Z' } as never, folder);
		expect((await call('brickEdit', { id: brick.id, name: '床头温湿度', summary: '测温度和湿度', notes: ['离热源远一点', ''] })).status).toBe(200);
		const own = (await call('brickShelf')).body.mine[0];
		expect(own).toMatchObject({ brick: { name: { zh: '床头温湿度' }, notes: [{ zh: '离热源远一点' }] }, standing: { level: 'community' } });
		expect((await call('brickPublish', { id: brick.id })).body.error).toContain('同意');
		const out = (await call('brickPublish', { id: brick.id, consent: true })).body;
		expect(out.url).toContain('github.com/ShanQuea/easyeda-magpie/new/main');
		expect(JSON.parse(out.json)).toMatchObject({ id: brick.id, status: 'draft', name: { zh: '床头温湿度' } });
		expect((await call('brickEdit', { id: brick.id, name: '看 www.a.com', summary: 'x', notes: [] })).body.error).toBe('没存：名字里有网址');
		expect((await call('brickEdit', { id: brick.id, name: '床头温湿度', summary: 'x', notes: ['好的', '<b>粗</b>'] })).body.error).toContain('第 2 条注意事项里有特殊符号');
	});

	it('没接 AI 时新建积木说清楚要什么；去掉的文件还在', async () => {
		expect((await call('brickMake', { text: '电机驱动' })).body.error).toContain('AI');
		expect((await call('brickRemove', { id: brick.id })).status).toBe(200);
		expect((await call('brickShelf')).body.mine).toEqual([]);
		expect(readdirSync(join(folder, 'removed'))).toHaveLength(1);
		expect(existsSync(join(folder, `${brick.id}.json`))).toBe(false);
	});
});
