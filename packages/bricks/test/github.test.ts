import type { Brick } from '../src';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { brickHash, builtinLibrary } from '../src';
import { issuePage, openShelf, publishPage } from '../src/github';
import { readShelf } from '../src/shelf';

const base = builtinLibrary().get('sensor.aht20')!;
const brick = (patch: Partial<Brick> = {}): Brick => ({ ...structuredClone(base), id: 'sensor.my-aht20', version: '0.1.0', status: 'draft', ...patch });

async function shelf(files: Record<string, unknown>, standing: unknown = {}): Promise<string> {
	const folder = await mkdtemp(join(tmpdir(), 'magpie-shelf-'));
	for (const [name, value] of Object.entries({ ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`bricks/${k}`, v])), 'standing.json': standing })) {
		await mkdir(dirname(join(folder, name)), { recursive: true });
		await writeFile(join(folder, name), typeof value === 'string' ? value : JSON.stringify(value));
	}
	return folder;
}

describe('仓库里的积木社区', () => {
	it('编目：一块积木只列最新版，等级按 standing.json，电路改了就回到草稿', async () => {
		const old = brick();
		const next = brick({ version: '0.10.0', parts: [...base.parts].reverse() });
		const files = { 'sensor.my-aht20/0.1.0.json': old, 'sensor.my-aht20/0.10.0.json': next, '.gitkeep': '' };
		const plain = await readShelf(await shelf(files, { [await brickHash(old)]: { level: 'board-verified', builds: 2 } }));
		expect(plain.problems).toEqual([]);
		expect(plain.index.bricks).toMatchObject([{ id: 'sensor.my-aht20', version: '0.10.0', hash: await brickHash(next) }]);
		const proven = await readShelf(await shelf({ 'sensor.my-aht20/0.1.0.json': old }, { [await brickHash(old)]: { level: 'board-verified', builds: 2 } }));
		expect(proven.index.bricks[0]).toMatchObject({ level: 'board-verified', builds: 2 });
		const changed = await readShelf(await shelf({ 'sensor.my-aht20/0.1.0.json': { ...old, parts: old.parts.map(p => ({ ...p, lcsc: 'C99' })) } }, { [await brickHash(old)]: { level: 'board-verified', builds: 2 } }));
		expect(changed.index.bricks[0]!.level).toBe('draft');
	});

	it('拦得住：放错位置、自己写等级、和内置重名、夹带网址、坏文件', async () => {
		const check = async (file: string, value: unknown) => (await readShelf(await shelf({ [file]: value }))).problems.join();
		expect(await check('sensor.other/0.1.0.json', brick())).toContain('应该放在 sensor.my-aht20/0.1.0.json');
		expect(await check('sensor.my-aht20/0.1.0.json', brick({ status: 'official' }))).toContain('等级不能自己写');
		expect(await check(`${base.id}/0.1.0.json`, brick({ id: base.id }))).toContain('重名');
		expect(await check('sensor.my-aht20/0.1.0.json', brick({ summary: { zh: '看 www.example.com', en: 'x' } }))).toContain('link');
		expect(await check('sensor.my-aht20/0.1.0.json', '{')).toContain('JSON');
	});

	it('发布：文件名填好，不带作者、等级和证据', () => {
		const { url, json } = publishPage(brick({ author: '小王', status: 'community' }));
		expect(url).toBe('https://github.com/ShanQuea/easyeda-magpie/new/main?filename=community%2Fbricks%2Fsensor.my-aht20%2F0.1.0.json');
		expect(JSON.parse(json)).toMatchObject({ id: 'sensor.my-aht20', status: 'draft' });
		expect(json).not.toContain('小王');
		expect(new URL(issuePage(brick(), '灯不亮&x=1')).searchParams.get('body')).toBe('灯不亮&x=1\n');
	});

	it('两个地址哪个通用哪个；都是 404 算没开张，连不上才报错', async () => {
		const reply = (answers: Record<string, () => Response>) => (async (url: string | URL | Request) => {
			const hit = Object.entries(answers).find(([host]) => String(url).includes(host));
			if (!hit)
				throw new Error('offline');
			return hit[1]();
		}) as typeof fetch;
		const ok = () => new Response(JSON.stringify({ updated: '', bricks: [] }));
		const none = () => new Response('', { status: 404 });
		expect((await openShelf(reply({ jsdelivr: ok })))?.index.bricks).toEqual([]);
		expect(await openShelf(reply({ jsdelivr: none, githubusercontent: none }))).toBeUndefined();
		await expect(openShelf(reply({}))).rejects.toThrow('连不上');
		const { community } = (await openShelf(reply({ githubusercontent: ok })))!;
		await expect(community.submit(brick(), true)).rejects.toThrow('发布到社区');
	});
});
