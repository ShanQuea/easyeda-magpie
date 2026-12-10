import type { Catalog } from '@jlc-magpie/catalog';
import { describe, expect, it } from 'vitest';
import { memoryPrompt } from '../src/session-tools';
import { tools } from '../src/tools';
import { Workspace } from '../src/workspace';
import { FakeHost } from './fake-host';

const LIBRARY = [
	{ lcsc: 'C6186', mpn: 'AMS1117-3.3', partClass: 'basic' as const, datasheet: 'https://example.com/ams1117.pdf' },
	{ lcsc: 'C15850', mpn: 'CL21A106KAYNNNE', partClass: 'basic' as const, datasheet: 'https://example.com/cap.pdf' },
];

const tool = (name: string) => tools.find(t => t.name === name)!;

const catalog: Catalog = {
	source: 'test',
	hasStock: true,
	lookup: async lcscs => new Map(lcscs.flatMap(l => l === 'C15850'
		? [[l, { lcsc: l, partClass: 'basic' as const, stock: 0, attrs: {} }]]
		: l === 'C6186' ? [[l, { lcsc: l, partClass: 'basic' as const, stock: 5000, attrs: {} }]] : [])),
	searchBasic: async () => [],
};

const draft = { title: '电源', parts: [{ lcsc: 'C6186', nets: { 1: 'GND', 2: '+3V3', 3: '+5V' } }, { lcsc: 'C15850', nets: { 1: '+5V', 2: 'GND' } }] };

describe('选型先看库存', () => {
	it('搜料结果带实时库存，缺货的排到最后并标出来', async () => {
		const host = new FakeHost(LIBRARY);
		host.searchParts = async () => [
			{ lcsc: 'C15850', partClass: 'basic' as const },
			{ lcsc: 'C6186', partClass: 'basic' as const },
		];
		const ctx = { workspace: new Workspace(host, {}, catalog), locale: 'zh' as const };
		const result = await tool('search_parts').run(ctx, { keyword: 'x' }) as any[];
		expect(result.map(p => p.lcsc)).toEqual(['C6186', 'C15850']);
		expect(result[0]).toMatchObject({ stock: 5000, availability: 'in stock (5000)' });
		expect(result[1].availability).toMatch(/OUT OF STOCK/);
	});

	it('画缺货的料之前先问：用户不买就一个都不画，让模型换料', async () => {
		const host = new FakeHost(LIBRARY);
		const asked: string[] = [];
		host.ask = async (question, options) => {
			asked.push(question);
			return options[0]!.label;
		};
		const ctx = { workspace: new Workspace(host, {}, catalog), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const result = await tool('draw_block').run(ctx, structuredClone(draft)) as any;
		expect(asked[0]).toContain('C15850（贴片库存 0）');
		expect(result).toMatchObject({ applied: false, status: 'out-of-stock', outOfStock: [{ lcsc: 'C15850', status: 'out-of-stock' }] });
		expect(host.blocks).toEqual([]);
	});

	it('用户说自己买就照画，之后不再问', async () => {
		const host = new FakeHost(LIBRARY);
		let asks = 0;
		host.ask = async (_, options) => {
			asks++;
			return options[1]!.label;
		};
		const workspace = new Workspace(host, {}, catalog);
		const ctx = { workspace, locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		expect((await tool('draw_block').run(ctx, structuredClone(draft)) as any).applied).toBe(true);
		expect((await tool('draw_block').run(ctx, structuredClone(draft)) as any).applied).toBe(true);
		expect(asks).toBe(1);
	});

	it('还没画的候选料缺货：读手册之前就拦下', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host, {}, catalog), locale: 'zh' as const };
		const result = await tool('get_component_guidance').run(ctx, { lcsc: 'C15850', question: 'ESR' }) as any;
		expect(result).toMatchObject({ lcsc: 'C15850', status: 'out-of-stock' });
		expect(result.next).toMatch(/Do not read this datasheet/);
	});

	it('「我的料」里登记的：搜料排最前、标出手上有几个，缺货也不问', async () => {
		const host = new FakeHost(LIBRARY);
		let asks = 0;
		host.ask = async () => {
			asks++;
			return undefined;
		};
		host.searchParts = async () => [
			{ lcsc: 'C6186', partClass: 'basic' as const },
			{ lcsc: 'C15850', partClass: 'basic' as const },
		];
		const workspace = new Workspace(host, {}, catalog);
		workspace.ownParts = [{ lcsc: 'C15850', qty: 30, note: '有一卷' }];
		const ctx = { workspace, locale: 'zh' as const };
		const result = await tool('search_parts').run(ctx, { keyword: 'x' }) as any[];
		expect(result.map(p => p.lcsc)).toEqual(['C15850', 'C6186']);
		expect(result[0].userParts).toBe('in the user\'s own parts list · on hand: 30 · 有一卷');
		expect(result[0].availability).toBeUndefined();
		host.searchParts = FakeHost.prototype.searchParts;
		await tool('review_design').run(ctx, {});
		expect((await tool('draw_block').run(ctx, structuredClone(draft)) as any).applied).toBe(true);
		expect(asks).toBe(0);
	});

	it('提示词里带上用户的料和偏好', () => {
		expect(memoryPrompt({ parts: '- C16581 TP4056 · 手上 20 个' }, false)).toContain('The user\'s own parts list');
		expect(memoryPrompt({ parts: '- C16581 TP4056 · 手上 20 个' }, false)).toContain('C16581 TP4056');
	});
});
