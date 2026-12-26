import type { Brick, BuildReport, MachineProof, Proof, VetGate } from '../src';
import { describe, expect, it } from 'vitest';
import { brickHash, builtinLibrary, standingOf } from '../src';

const brick = builtinLibrary().get('sensor.aht20')! as Brick;
const machine = (hash: string, gate: VetGate, ok = true, at = '2026-01-01T00:00:00Z'): MachineProof => ({ kind: 'machine', hash, gate, ok, notes: [], at });
const build = (hash: string, maker: string, patch: Partial<BuildReport> = {}): BuildReport => ({ kind: 'build', hash, maker, works: true, receipt: 'r', approved: true, at: '2026-01-02T00:00:00Z', ...patch });
const gates: VetGate[] = ['structure', 'parts', 'manual', 'board'];

describe('积木等级由证据算', () => {
	it('改说明不影响指纹，改一只脚就变', async () => {
		const hash = await brickHash(brick);
		expect(await brickHash({ ...brick, name: { zh: '别的名字', en: 'x' }, author: 'me', status: 'official' })).toBe(hash);
		const parts = structuredClone(brick.parts);
		parts[1]!.pins['1'] = 'GND';
		expect(await brickHash({ ...brick, parts })).not.toBe(hash);
	});

	it('四关全过才到社区级，最近一次没过就掉回草稿', () => {
		const all: Proof[] = gates.map(g => machine('h', g));
		expect(standingOf('h', []).level).toBe('draft');
		expect(standingOf('h', all.slice(0, 3))).toMatchObject({ level: 'draft', next: ['自动画一块测试板并通过检查'] });
		expect(standingOf('h', all).level).toBe('community');
		expect(standingOf('h', [...all, machine('h', 'parts', false, '2026-02-01T00:00:00Z')]).level).toBe('draft');
		expect(standingOf('别的指纹', all).level).toBe('draft');
	});

	it('实板验证要两个人，作者自己做两遍不算', () => {
		const all: Proof[] = gates.map(g => machine('h', g));
		expect(standingOf('h', [...all, build('h', 'a')], 'a').level).toBe('community');
		expect(standingOf('h', [...all, build('h', 'a'), build('h', 'a', { at: '2026-01-03T00:00:00Z' })], 'a').level).toBe('community');
		expect(standingOf('h', [...all, build('h', 'a'), build('h', 'b')], 'a')).toMatchObject({ level: 'board-verified', builds: 2 });
		expect(standingOf('h', [...all, build('h', 'b'), build('h', 'c', { approved: undefined })], 'a').level).toBe('community');
		expect(standingOf('h', [...all, build('h', 'b'), build('h', 'c', { receipt: undefined })], 'a').level).toBe('community');
	});

	it('有人做不成就先撤下，修好的人比报错的人多才回来', () => {
		const all: Proof[] = gates.map(g => machine('h', g));
		expect(standingOf('h', [...all, build('h', 'x', { works: false, approved: undefined })])).toMatchObject({ level: 'draft', withdrawn: true });
		expect(standingOf('h', [...all, build('h', 'x', { works: false }), build('h', 'a'), build('h', 'b')])).toMatchObject({ level: 'board-verified', withdrawn: false, failures: 1 });
		expect(standingOf('h', [...all, build('h', 'x', { works: false, approved: false })])).toMatchObject({ level: 'community', withdrawn: false });
	});
});
