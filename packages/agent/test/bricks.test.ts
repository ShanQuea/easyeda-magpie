import { builtinLibrary, planDesign } from '@jlc-magpie/bricks';
import { describe, expect, it } from 'vitest';
import { tools, Workspace } from '../src';
import { adoptRailNames, pickPin, railKey } from '../src/brick-tools';
import { FakeHost } from './fake-host';

const tool = (name: string) => tools.find(t => t.name === name)!;

function symbolPins(skip: Record<string, string[]> = {}) {
	const tables = new Map<string, Array<{ number: string; name: string }>>();
	for (const brick of builtinLibrary().all()) {
		for (const part of brick.parts) {
			const pins = tables.get(part.lcsc) ?? [];
			for (const ref of Object.keys(part.pins)) {
				if (ref.startsWith('?'))
					continue;
				const name = ref.split('|')[0]!;
				if (skip[part.lcsc]?.includes(name) || pins.some(p => p.name === name))
					continue;
				pins.push({ number: /^\d+$/.test(name) ? name : String(100 + pins.length), name });
			}
			tables.set(part.lcsc, pins);
		}
	}
	return tables;
}

const lamp = {
	instances: [
		{ id: 'usb', brick: 'power.usb-c-5v' },
		{ id: 'ldo', brick: 'power.ldo-3v3' },
		{ id: 'mcu', brick: 'mcu.esp32-c3-mini' },
		{ id: 'strip', brick: 'light.ws2812-2020', count: 6 },
		{ id: 'btn', brick: 'input.button' },
	],
};

describe('积木工具', () => {
	it('pickPin 按引脚表挑第一个对得上的候选，可选的找不到就不要', () => {
		const pins = [{ number: '1', name: 'GND' }, { number: '2', name: 'VOUT' }, { number: '3', name: 'VIN' }];
		expect(pickPin('IN|VIN|3', pins)).toBe('VIN');
		expect(pickPin('GND/ADJ|1', pins)).toBe('1');
		expect(pickPin('?TAB|4', pins)).toBeUndefined();
		expect(pickPin('DIN|DI', pins)).toBeUndefined();
		expect(pickPin('DIN|DI', undefined)).toBe('DIN');
		expect(pickPin('?NC', undefined)).toBeUndefined();
	});

	it('往已有原理图里加积木时沿用图上的电源网络名', () => {
		expect(railKey('+3.3V')).toBe(railKey('3V3'));
		expect(railKey('+5V')).toBe(railKey('5v'));
		const plan = planDesign({ instances: [{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'ldo', brick: 'power.ldo-3v3' }, { id: 'mcu', brick: 'mcu.esp32-c3-mini' }] }, id => builtinLibrary().get(id));
		expect(adoptRailNames(plan, ['+3V3', 'GND', 'VBUS', 'SDA'])).toEqual([['3V3', '+3V3']]);
		const nets = plan.sheets.flatMap(s => s.parts.flatMap(p => Object.values(p.nets)));
		expect(nets).toContain('+3V3');
		expect(nets).not.toContain('3V3');
		expect(plan.rails.map(r => r.net)).toEqual(['VBUS', '+3V3']);
	});

	it('有几种主控可选时说清默认用哪个', async () => {
		const ctx = { workspace: new Workspace(new FakeHost([])), locale: 'zh' as const };
		expect((await tool('find_bricks').run(ctx, { category: 'mcu' }) as any).mcuChoice).toContain('mcu.esp32-c3-mini');
		expect((await tool('find_bricks').run(ctx, { category: 'light' }) as any).mcuChoice).toBeUndefined();
	});

	it('find_bricks 用大白话找积木，带端口说明', async () => {
		const ctx = { workspace: new Workspace(new FakeHost([])), locale: 'zh' as const };
		const result = await tool('find_bricks').run(ctx, { text: '彩灯' }) as any;
		expect(result.bricks[0].id).toBe('light.ws2812-2020');
		expect(result.bricks[0].name).toBe('WS2812 彩色灯珠串');
		expect(result.bricks[0].ports.DIN).toMatch(/^ws2812 in/);
	});

	it('plan_bricks 发现 3.3V 驱动不了 5V 彩灯，给出改法，不改图', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('plan_bricks').run(ctx, lamp) as any;
		expect(result.ok).toBe(false);
		const low = result.problems.find((p: any) => p.code === 'level-too-low');
		expect(low.fix).toContain('interface.level-shift-5v');
		expect(host.confirmed).toEqual([]);
	});

	it('draw_bricks 有错误时不画', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('draw_bricks').run(ctx, lamp) as any;
		expect(result.applied).toBe(false);
		expect(host.confirmed).toEqual([]);
		expect(host.blocks).toEqual([]);
	});

	it('draw_bricks 一次确认、每块积木画一个功能块，引脚换成编号，返回固件骨架', async () => {
		const host = new FakeHost([]);
		const tables = symbolPins();
		host.partPins = async lcsc => tables.get(lcsc) ?? [];
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const design = { instances: [...lamp.instances, { id: 'shift', brick: 'interface.level-shift-5v' }], links: [{ from: 'shift.OUT', to: 'strip.DIN' }] };
		const plan = await tool('plan_bricks').run(ctx, design) as any;
		expect(plan.ok).toBe(true);
		const result = await tool('draw_bricks').run(ctx, design) as any;
		expect(result.applied).toBe(true);
		expect(host.confirmed).toHaveLength(1);
		expect(host.confirmed[0]![0]).toMatch(/^用积木画原理图：6 个功能块/);
		expect(host.blocks.map(b => b.title)).toEqual(plan.sheets.map((s: any) => s.title));
		for (const block of host.blocks) {
			for (const part of block.parts)
				expect(Object.keys(part.nets).every(pin => /^\d+$/.test(pin)), `${block.title} ${part.lcsc}`).toBe(true);
		}
		const strip = host.blocks.find(b => b.title.includes('WS2812'))!;
		expect(strip.interfaces).toEqual(['STRIP_DIN']);
		expect(result.drawn).toHaveLength(6);
		const stripIndex = host.blocks.indexOf(strip) + 1;
		const units = result.drawn.find((d: any) => d.title.includes('WS2812')).units;
		expect(units).toHaveLength(6);
		expect(units[0]).toEqual([`X${stripIndex}1`, `X${stripIndex}7`]);
		expect(units[5]).toEqual([`X${stripIndex}6`, `X${stripIndex}12`]);
		expect(result.drawn.filter((d: any) => d.units)).toHaveLength(1);
		expect(result.firmware).toContain('neopixel.NeoPixel');
		expect(result.notes.some((n: string) => n.includes('天线'))).toBe(true);
	});

	it('draw_bricks 积木引脚和器件库符号对不上就一个都不画，列出符号的引脚', async () => {
		const host = new FakeHost([]);
		const tables = symbolPins({ C52917434: ['DIN'] });
		host.partPins = async lcsc => tables.get(lcsc) ?? [];
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const design = { instances: [...lamp.instances, { id: 'shift', brick: 'interface.level-shift-5v' }], links: [{ from: 'shift.OUT', to: 'strip.DIN' }] };
		const result = await tool('draw_bricks').run(ctx, design) as any;
		expect(result.applied).toBe(false);
		expect(result.pinProblems.join('\n')).toMatch(/C52917434: no pin matches "DIN\|DI"; symbol pins: .*DOUT/);
		expect(host.confirmed).toEqual([]);
	});

	it('画完了但读回来时嘉立创卡住：旧图纸记录作废，下次重新读，不会当成没画过又画一遍', async () => {
		const host = new FakeHost([]);
		const tables = symbolPins();
		host.partPins = async lcsc => tables.get(lcsc) ?? [];
		const workspace = new Workspace(host);
		const ctx = { workspace, locale: 'zh' as const };
		await workspace.current();
		const read = host.readNetlist.bind(host);
		let reads = 0;
		host.readNetlist = async () => {
			reads++;
			if (reads === 1)
				throw new Error('嘉立创EDA 没有按时完成 readNetlist');
			return read();
		};
		const design = { instances: [...lamp.instances, { id: 'shift', brick: 'interface.level-shift-5v' }], links: [{ from: 'shift.OUT', to: 'strip.DIN' }] };
		await expect(tool('draw_bricks').run(ctx, design)).rejects.toThrow('没有按时完成');
		expect(host.blocks).toHaveLength(6);
		await workspace.current();
		expect(reads).toBe(2);
	});

	it('verify_bricks 报出库里找不到的料和对不上的引脚', async () => {
		const host = new FakeHost([{ lcsc: 'C6186', mpn: 'AMS1117-3.3', partClass: 'basic', stock: 100 }]);
		host.partPins = async lcsc => lcsc === 'C6186' ? [{ number: '1', name: 'GND/ADJ' }, { number: '2', name: 'VOUT' }, { number: '3', name: 'VIN' }, { number: '4', name: 'VOUT' }] : [];
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('verify_bricks').run(ctx, { ids: ['power.ldo-3v3'] }) as any;
		const ldo = result.bricks[0];
		expect(ldo.ok).toBe(false);
		expect(ldo.problems.some((p: string) => p.startsWith('U1 C6186'))).toBe(false);
		expect(ldo.problems.some((p: string) => p.includes('C15850: not found'))).toBe(true);
	});
});
