import type { DesktopServer } from '../src/server/server';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startDesktopServer } from '../src/server/server';
import { firmwareSoFar, Studio, swapProgram } from '../src/server/studio';
import { WorkShelf } from '../src/server/works';

let app: DesktopServer;
const shelf = new WorkShelf(mkdtempSync(join(tmpdir(), 'magpie-desk-')));
const call = (action: string, data: unknown = {}, token = app.token) => fetch(`http://127.0.0.1:${app.port}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-magpie-token': token }, body: JSON.stringify(data) });

beforeAll(async () => {
	app = await startDesktopServer({ assets: { '/': { type: 'text/html', body: '<p>ui</p>' }, '/app.js': { type: 'text/javascript', body: '' } }, shelf, detect: false, online: false, open: async () => {
		throw new Error('the editor must not open in this test');
	} });
	// 不受这台电脑上配没配 AI 影响
	app.studio.setEnv({ ai: false });
});
afterAll(() => app.close());

describe('桌面端服务', () => {
	it('没有口令、换了 Host 都进不来', async () => {
		expect((await fetch(`http://127.0.0.1:${app.port}/`)).status).toBe(403);
		expect((await call('home', {}, 'x'.repeat(app.token.length))).status).toBe(403);
		const status = await new Promise(resolve => request({ port: app.port, host: '127.0.0.1', path: `/?t=${app.token}`, headers: { host: 'evil.example' } }, res => resolve(res.statusCode)).end());
		expect(status).toBe(403);
		expect((await fetch(app.url)).status).toBe(200);
	});

	it('没货的零件由用户定：说照用就不再算必须改，记在作品里', async () => {
		expect((await call('start', { template: 'cat-lamp' })).status).toBe(200);
		const work = (app.studio as any).work;
		work.check = { at: 1, items: [{ name: '零件买得到', ok: true }, { name: '工厂做得出来', ok: false }], problems: [{ id: 'mfg:bom-out:', level: 'stop', title: '缺货：C16581 (U1)', refs: [], stock: ['C16581'] }, { id: 'x', level: 'care', title: '别的', refs: [] }] };
		expect((await call('keepParts', { codes: ['TP4056'] })).status).toBe(400);
		expect((await call('keepParts', { codes: ['C16581'] })).status).toBe(200);
		const check = app.studio.state().work!.check!;
		expect(check.problems.map(p => p.level)).toEqual(['tip', 'care']);
		expect(check.problems[0]).toMatchObject({ title: expect.stringContaining('没货也照用：C16581') });
		expect(check.items).toEqual([{ name: '零件买得到', ok: true }, { name: '工厂做得出来', ok: true }]);
		await call('home');
		await call('open', { id: work.id });
		expect((app.studio as any).work.kept).toEqual(['C16581']);
		await call('home');
	}, 60_000);

	it('不认识的动作和原型上的名字都是 404', async () => {
		expect((await call('nope')).status).toBe(404);
		expect((await call('constructor')).status).toBe(404);
	});

	it('一句话分几步改，撤销一次就回到说话之前', async () => {
		const { studio } = app;
		await call('start', { template: 'cat-lamp' });
		const before = studio.state().work!.gift!;
		studio.setEnv({ ai: true });
		const turn = vi.spyOn(studio.brain, 'turn').mockImplementation(async ({ own }: any) => {
			const change = own.find((t: any) => t.name === 'change_gift');
			await change.run({}, { text: '晚安' });
			await change.run({}, { color: [255, 160, 60] });
			return { wrote: false } as any;
		});
		await studio.say('灯换成暖色，字改成「晚安」');
		expect(studio.state().work!.gift).toMatchObject({ text: '晚安', color: [255, 160, 60] });
		await call('undo');
		expect(studio.state().work!.gift).toEqual(before);
		expect(studio.state().work!.canUndo).toBe(false);
		// 之后手动改的，还是一次一步
		await call('change', { change: { text: '一' } });
		await call('change', { change: { text: '二' } });
		await call('undo');
		expect(studio.state().work!.gift!.text).toBe('一');
		turn.mockRestore();
		studio.setEnv({ ai: false });
		await call('home');
	});

	it('选样子就能玩，改了能撤，重新打开还在', async () => {
		expect((await call('start', { template: 'birthday-card' })).status).toBe(200);
		const first = app.studio.state().work!;
		expect(first).toMatchObject({ step: 'look', reached: 'play', play: { real: false } });
		const page = await fetch(`http://127.0.0.1:${app.port}${first.play!.url}`);
		expect(page.headers.get('content-security-policy')).toContain('sandbox');
		expect(first.play!.sample).toBe(true);
		expect(await page.text()).toContain('"scene":{');

		await call('change', { change: { text: '小雨' } });
		const second = app.studio.state().work!;
		expect(second.gift!.text).toBe('小雨');
		expect(second.play!.url).not.toBe(first.play!.url);
		expect(await (await fetch(`http://127.0.0.1:${app.port}${second.play!.url}`)).text()).toContain('"value":"小雨"');
		// 旧地址作废
		expect((await fetch(`http://127.0.0.1:${app.port}${first.play!.url}`)).status).toBe(404);
		await call('undo');
		expect(app.studio.state().work!.gift!.text).toBe('生日快乐');

		await call('home');
		expect(app.studio.state().work).toBeUndefined();
		await call('open', { id: first.id });
		expect(app.studio.state().work).toMatchObject({ id: first.id, play: { real: false } });
	}, 60_000);

	it('嘉立创打不开时说人话，不留半截状态', async () => {
		await call('build');
		await expect.poll(() => app.studio.state().work!.working, { timeout: 5000 }).toBeUndefined();
		const work = app.studio.state().work!;
		expect(work.failed?.title).toBeTruthy();
		expect(work.stages?.[0]?.state).toBe('failed');
		expect(work.play).toBeTruthy();
	});

	it('积木的原理图按编号取，编号乱写取不到别的文件', async () => {
		const res = await call('brickSheet', { id: 'input.button' });
		expect(res.status).toBe(200);
		expect((await res.json() as { svg: string }).svg).toMatch(/^<svg/);
		expect((await call('brickSheet', { id: '../package' })).status).toBe(404);
	});

	it('交给 AI 的工具不重名：重名时模型服务会整个拒收', () => {
		const names = (app.studio as unknown as { ownTools: (f: () => Promise<void>) => Array<{ name: string }> }).ownTools(async () => {}).map(t => t.name);
		expect(names).toContain('draw_bricks');
		expect(new Set(names).size).toBe(names.length);
	});

	it('没接 AI 时一句话也能开工，听不懂就说清楚', async () => {
		await call('words', { text: '粉色的猫猫灯' });
		expect(app.studio.state().work!.gift).toMatchObject({ template: 'cat-lamp', effect: 'breathe' });
		const res = await call('words', { text: '帮我做个四轴飞控' });
		expect(res.status).toBe(400);
		expect((await res.json() as { error: string }).error).toContain('AI');
	}, 60_000);

	it('还有必须改的地方就不给下单文件', async () => {
		const work = shelf.create('坏板子');
		shelf.save({ ...work, project: join(shelf.root, 'x.eprj3'), step: 'check', reached: 'check', check: { at: 1, items: [], problems: [{ id: 'a', level: 'stop', title: '有线没接上', refs: [] }] } });
		await app.studio.openWork(work.id);
		expect(await app.studio.order()).toBe(false);
		expect(app.studio.state().work).toMatchObject({ step: 'check', reached: 'check', failed: { title: '还有 1 处必须改，改好再出下单文件' } });
		expect(app.studio.state().work!.order).toBeUndefined();
	});

	it('只打开工程文件', async () => {
		const path = join(shelf.root, '..', 'notes.txt');
		writeFileSync(path, 'x');
		await expect(app.studio.openProject(path)).rejects.toThrow('.eprj3');
	});
});

it('换程序不动页面别的部分，标签也不会提前结束脚本', () => {
	const html = '<script id="board" type="application/json">{"title":"a","firmware":"x","scene":{"n":1}}</script><b>tail</b>';
	const out = swapProgram(html, 'print("</script>$&")', 'b');
	expect(out.endsWith('<b>tail</b>')).toBe(true);
	expect(out.match(/<\/script>/g)).toHaveLength(1);
	expect(JSON.parse(/json">([\s\S]*?)<\/script>/.exec(out)![1]!)).toEqual({ title: 'b', firmware: 'print("</script>$&")', scene: { n: 1 } });
});

it('程序写到一半就能看：断在转义中间也不乱', () => {
	const code = 'print("你好")\n\tx = 1';
	const json = JSON.stringify({ title: 'a', firmware: code, instances: [] });
	expect(firmwareSoFar(json)).toBe(code);
	for (let i = 0; i < json.length; i++) {
		const got = firmwareSoFar(json.slice(0, i));
		if (got !== undefined)
			expect(code.startsWith(got)).toBe(true);
	}
	expect(firmwareSoFar('{"title":"x"')).toBeUndefined();
});

it('边画边看：每画一块就能看到图、镜头对准那块，画完有作品卡能署名', async () => {
	const shelf = new WorkShelf(mkdtempSync(join(tmpdir(), 'magpie-live-')));
	const page = '<svg viewBox="0 0 1000 1000"><g class="shapeBox"><g c_partid="part"><path d="M1 1"/></g><g><polyline style="stroke:#000000;" points="100 100 300 100 300 300 100 300 100 100" /></g><text style="font-weight:bold;font-size:10px;" x="120" y="120">1. 按键</text></g></svg>';
	let on: (pages: Array<{ name: string; svg: string }>) => void = () => {};
	const seen: unknown[] = [];
	const studio: Studio = new Studio({ shelf, online: false, onChange: () => {
		const live = studio?.state().work?.live;
		if (live)
			seen.push(live);
	}, open: async () => ({ board: 'PCB1', watch: f => (on = f), sheets: async () => [{ name: 'P1', svg: page }], save: async () => {}, close: async () => {}, host: { supports: () => true, readNetlist: async () => ({ text: '{"components":{}}', board: 'B' }), drawBlock: async () => {
		on([{ name: 'P1', svg: page }]);
		return { refs: ['SW1'] };
	} } as never }) });
	studio.setEnv({ ai: true, eda: 'ok' });
	studio.brain.turn = async (turn) => {
		await turn.own.find(t => t.name === 'start_project')!.run({ workspace: turn.workspace, locale: 'zh' }, { name: '小按钮' });
		expect(seen).toContainEqual(expect.objectContaining({ title: '铺开一张新图纸' }));
		expect(studio.state().work!.live).toBeUndefined();
		await turn.workspace.host.drawBlock!({ title: '1. 按键', parts: [] });
		turn.onToolInput?.('simulate_board', '{"firmware":"import time');
		expect(studio.state().work).toMatchObject({ draft: 'import time', live: { where: 'code' } });
		return { wrote: true, end: 'end' };
	};
	await studio.startFromWords('做个小按钮');
	await expect.poll(() => studio.state().work!.card).toBeTruthy();
	await expect.poll(() => studio.state().work!.live).toBeUndefined();
	expect(seen).toContainEqual(expect.objectContaining({ where: 'sheet', title: '按键', focus: { page: 0, box: [0.1, 0.1, 0.2, 0.2] } }));
	studio.sign(' 小  雨 ', true);
	expect(studio.state().work!.card).toMatchObject({ milestone: 'sheet', idea: '做个小按钮', author: '小 雨', stamp: true });
	expect(new WorkShelf(join(shelf.root, '..', '..')).author).toBe('小 雨');
	await studio.shutdown();
});

it('嘉立创第一次没建成：说没成，再叫一次接着用同一个工程', async () => {
	const shelf = new WorkShelf(mkdtempSync(join(tmpdir(), 'magpie-retry-')));
	const asked: string[] = [];
	let done = false;
	const studio = new Studio({ shelf, online: false, onChange: () => {}, open: async (project) => {
		asked.push(project);
		if (asked.length === 1)
			throw new Error('did not finish');
		return { board: 'PCB1', save: async () => {}, close: async () => {}, host: { supports: () => true, readNetlist: async () => ({ text: '{"components":{}}', board: 'B' }) } as never };
	} });
	studio.setEnv({ ai: true, eda: 'ok' });
	studio.brain.turn = async (turn) => {
		const start = () => turn.own.find(t => t.name === 'start_project')!.run({ workspace: turn.workspace, locale: 'zh' }, { name: '小按钮' });
		await expect(start()).rejects.toThrow('did not finish');
		expect(await start()).toEqual({ ready: true });
		expect(await start()).toMatchObject({ note: expect.stringContaining('already open') });
		done = true;
		return { wrote: false, end: 'end' };
	};
	await studio.startFromWords('做个小按钮');
	await expect.poll(() => done).toBe(true);
	expect(asked).toHaveLength(2);
	expect(asked[1]).toBe(asked[0]);
	await studio.shutdown();
});

it('说完话要先打开工程：这会儿也显示在忙，再说的话不丢，点停就真停', async () => {
	const shelf = new WorkShelf(mkdtempSync(join(tmpdir(), 'magpie-waking-')));
	let ready: () => void = () => {};
	const studio = new Studio({ shelf, online: false, onChange: () => {}, open: () => new Promise((resolve) => {
		ready = () => resolve({ board: 'PCB1', save: async () => {}, close: async () => {}, host: { supports: () => true, readNetlist: async () => ({ text: '{"components":{}}', board: 'B' }) } as never });
	}) });
	studio.setEnv({ ai: true, eda: 'ok' });
	let turns = 0;
	studio.brain.turn = async (turn) => {
		turns++;
		await turn.own.find(t => t.name === 'start_project')!.run({ workspace: turn.workspace, locale: 'zh' }, { name: '小按钮' });
		return { wrote: false, end: 'end' };
	};
	const first = studio.startFromWords('做个小按钮');
	await expect.poll(() => turns).toBe(1);
	await expect.poll(() => {
		ready();
		return !!studio.state().work!.project;
	}).toBe(true);
	await first;
	await expect.poll(() => studio.state().work!.live).toBeUndefined();
	await studio.closeBoard();

	ready = () => {};
	const again = studio.say('加一颗灯');
	await expect.poll(() => studio.state().chat).toMatchObject({ busy: true, doing: '打开工程' });
	await studio.say('要红色的');
	expect(studio.brain.store.inbox).toEqual(['要红色的']);
	studio.stop();
	ready();
	await again;
	expect(turns).toBe(1);
	expect(studio.state().chat.busy).toBe(false);
	await studio.shutdown();
});
