import { describe, expect, it } from 'vitest';
import { tools, WithImages, Workspace } from '../src';
import { FakeHost } from './fake-host';

const tool = (name: string) => tools.find(t => t.name === name)!;
const plain = (out: unknown) => (out instanceof WithImages ? out.result : out) as Record<string, any>;

describe('design_gift', () => {
	it('不带模板：给出能选的和要问的三个问题', async () => {
		const out = plain(await tool('design_gift').run({ workspace: new Workspace(new FakeHost([])), locale: 'zh' }, {}));
		expect(out.templates.length).toBeGreaterThanOrEqual(5);
		expect(out.ask).toHaveLength(3);
	});

	it('带模板：设计、程序、试玩页一次给齐，手机能接着扫码玩', async () => {
		const host = new FakeHost([]);
		let shown = '';
		let shared = '';
		host.showSimulation = async (html) => {
			shown = html;
			return { shown: true };
		};
		host.sharePage = async (html) => {
			shared = html;
			return { url: 'http://192.168.1.8:1/x', minutes: 120, shown: true };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('play_on_phone').run(ctx, {})).rejects.toThrow(/simulate_board/);
		const out = plain(await tool('design_gift').run(ctx, { template: 'birthday-card', text: '生日快乐 小雨', color: [999, -3, 20] }));
		expect(out.playPage).toEqual({ shown: true });
		expect(out.design.instances.map((i: { id: string }) => i.id)).toContain('buzzer');
		expect(out.firmware).toContain('COLOR = (255, 0, 20)');
		expect(shown).toContain('生日快乐 小雨');
		// 蜂鸣器在页面上
		expect(JSON.parse(shown.match(/<script id="board" type="application\/json">([\s\S]*?)<\/script>/)![1]!).parts.map((p: { kind: string }) => p.kind)).toContain('buzzer');
		expect(plain(await tool('plan_bricks').run(ctx, out.design)).ok).toBe(true);
		const phone = plain(await tool('play_on_phone').run(ctx, {}));
		expect(phone).toMatchObject({ shared: true, url: 'http://192.168.1.8:1/x' });
		expect(shared).toBe(shown);
	});

	it('字太长、模板写错都说清楚', async () => {
		const ctx = { workspace: new Workspace(new FakeHost([])), locale: 'zh' as const };
		await expect(tool('design_gift').run(ctx, { template: 'x' })).rejects.toThrow(/heart-lamp/);
		await expect(tool('design_gift').run(ctx, { template: 'cat-lamp', text: '喵'.repeat(25) })).rejects.toThrow(/24/);
	});
});
