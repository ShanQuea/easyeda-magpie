import type { Community, CommunityEntry } from '@jlc-magpie/bricks/community';
import type { ToolContext } from '../src/tools';
import { Buffer } from 'node:buffer';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { decode, encode } from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { tools, Workspace } from '../src';
import { shrinkPhoto } from '../src/community-tools';
import { FakeHost } from './fake-host';

const base = builtinLibrary().get('sensor.aht20')!;
const entry = (id: string, patch: Partial<CommunityEntry> = {}): CommunityEntry => ({ id, version: '1.0.0', hash: 'h', name: { zh: id, en: id }, summary: { zh: '测温度', en: 'Measures temperature' }, category: 'sensor', level: 'community', builds: 0, failures: 0, by: 'x', at: '', ...patch });

function setup(index: CommunityEntry[] | undefined, said: string[][] = [], yes = true) {
	const calls: string[] = [];
	const community = {
		index: async () => ({ updated: '', bricks: index }),
		submit: async () => {
			calls.push('submit');
			return { state: 'listed', hash: 'h' };
		},
		report: async (r: { works: boolean }) => {
			calls.push(`report ${r.works}`);
			return { state: r.works ? 'waiting' : 'recorded' };
		},
	} as unknown as Community;
	const host = new FakeHost({} as never);
	Object.assign(host, {
		community: async () => (index ? community : undefined),
		saveBrick: async () => ({}),
		userBricks: async () => [{ name: 'a.json', brick: { ...base, id: 'sensor.mine', firmware: undefined } }],
		confirm: async (lines: string[]) => {
			said.push(lines);
			return yes;
		},
	});
	const ctx: ToolContext = { workspace: new Workspace(host as never), locale: 'zh' };
	return { calls, run: (name: string, input: unknown) => tools.find(t => t.name === name)!.run(ctx, input as never) as Promise<any> };
}

describe('积木社区工具', () => {
	it('社区还没开张就说清楚，不影响别的', async () => {
		await expect(setup(undefined).run('find_community_bricks', { text: '温度' })).rejects.toThrow('community is not open yet');
	});

	it('做出来过的排前面，撤下的排最后并写明', async () => {
		const { bricks } = await setup([entry('sensor.a', { withdrawn: true, level: 'draft' }), entry('sensor.b'), entry('sensor.c', { level: 'board-verified', builds: 2 })]).run('find_community_bricks', { text: '温度' });
		expect(bricks.map((b: { id: string }) => b.id)).toEqual(['sensor.c', 'sensor.b', 'sensor.a']);
		expect(bricks[2].withdrawn).toContain('did not work');
	});

	it('自动模式也要当面问过才公开；不同意就不发', async () => {
		const said: string[][] = [];
		const no = setup([], said, false);
		const out = await no.run('report_build', { id: 'sensor.mine', works: false, note: '读不到' });
		expect(out.sent).toBe(false);
		expect(no.calls).toEqual([]);
		expect(said[0]!.join()).toContain('没做成');
		const ok = setup([]);
		expect((await ok.run('report_build', { id: 'sensor.mine', works: false, note: '读不到' })).sent).toBe(true);
		expect(ok.calls).toEqual(['report false']);
	});

	it('没查完的积木不给分享', async () => {
		const s = setup([]);
		const out = await s.run('share_brick', { id: 'sensor.mine' });
		expect(out.shared).toBe(false);
		expect(s.calls).toEqual([]);
	});

	it('手机照片缩小再传', () => {
		const [width, height] = [2000, 1500];
		const data = Buffer.alloc(width * height * 4, 200);
		const small = decode(Buffer.from(shrinkPhoto({ mediaType: 'image/jpeg', data: Buffer.from(encode({ width, height, data }, 80).data).toString('base64') }), 'base64'));
		expect([small.width, small.height]).toEqual([1280, 960]);
		expect(Math.abs(small.data[0]! - 200)).toBeLessThan(4);
	});
});
