import type { Component, ComponentKind } from '@jlc-magpie/model';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readUserBricks, saveUserBrick } from '@jlc-magpie/bricks/node';
import { afterEach, describe, expect, it } from 'vitest';
import { tools, Workspace } from '../src';
import { FakeHost } from './fake-host';

const tool = (name: string) => tools.find(t => t.name === name)!;
function part(ref: string, kind: ComponentKind, lcsc: string, pins: Array<[string, string, string?]>): Component {
	return { ref, kind, lcsc, partClass: 'basic', inBom: true, params: {}, pins: pins.map(([number, name, net]) => ({ number, name, ...net && { net } })) };
}

const sheet = [
	part('BZ3', 'other', 'C96093', [['1', '+', '+5V'], ['2', '-', '$1N7']]),
	part('Q2', 'transistor', 'C20526', [['1', 'B', '$1N8'], ['2', 'E', 'GND'], ['3', 'C', '$1N7']]),
	part('R9', 'resistor', 'C11702', [['1', '1', 'BUZZ/IO'], ['2', '2', '$1N8']]),
	part('U1', 'ic', 'C2838502', [['12', 'IO8', 'BUZZ/IO'], ['1', 'GND', 'GND'], ['3', 'VCC', '+5V']]),
];
const buzzer = {
	refs: ['BZ3', 'Q2', 'R9'],
	id: 'sound.buzzer-active',
	category: 'sound',
	name: { zh: '蜂鸣器', en: 'Buzzer' },
	summary: { zh: '给高电平就响', en: 'Sounds when driven high' },
	ports: {
		VCC: { kind: 'power-in', net: '+5V', voltage: [4, 6], current: 0.03 },
		GND: { kind: 'ground', net: 'GND' },
		IO: { kind: 'signal', protocol: 'gpio', direction: 'in', nets: { IO: 'BUZZ/IO' }, supply: 'VCC', vih: 1.5, maxInput: 5.5 },
	},
};

const folders: string[] = [];
async function setup() {
	const folder = await mkdtemp(join(tmpdir(), 'magpie-bricks-'));
	folders.push(folder);
	const host = new FakeHost([]);
	host.userBricks = () => readUserBricks(folder);
	host.saveBrick = (id, json) => saveUserBrick(id, json, folder);
	const workspace = new Workspace(host);
	const current = workspace.current.bind(workspace);
	workspace.current = async () => {
		const read = await current();
		return { ...read, snapshot: { ...read.snapshot, components: structuredClone(sheet) } };
	};
	return { folder, ctx: { workspace, locale: 'zh' as const } };
}
afterEach(async () => {
	await Promise.all(folders.splice(0).map(f => rm(f, { recursive: true, force: true })));
});

describe('用户自己的积木', () => {
	it('图上的电路存成积木，马上就能在别的板子上用', async () => {
		const { ctx, folder } = await setup();
		const saved = await tool('save_brick').run(ctx, buzzer) as Record<string, any>;
		expect(saved).toMatchObject({ saved: true, id: 'sound.buzzer-active' });
		expect(await readdir(folder)).toEqual(['sound.buzzer-active.json']);
		const brick = await tool('get_brick').run(ctx, { id: 'sound.buzzer-active' }) as Record<string, any>;
		expect(brick.parts.map((p: any) => p.key)).toEqual(['BZ1', 'Q1', 'R1']);
		expect(brick.ports.IO.nets.IO).toBe('BUZZ_IO');
		expect(brick.parts[2].pins['1']).toBe('BUZZ_IO');
		const plan = await tool('plan_bricks').run(ctx, { instances: [{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'ldo', brick: 'power.ldo-3v3' }, { id: 'mcu', brick: 'mcu.esp32-c3-mini' }, { id: 'bz', brick: 'sound.buzzer-active' }] }) as Record<string, any>;
		expect(plan.problems.filter((p: any) => p.level === 'error')).toEqual([]);
		expect(plan.mcuPins.join()).toContain('bz.IO');
		await expect(tool('save_brick').run(ctx, buzzer)).rejects.toThrow('already has a brick');
	});

	it('和外面相连的网络没写端口就不存，说清楚是哪根', async () => {
		const { ctx, folder } = await setup();
		const { IO: _io, ...ports } = buzzer.ports;
		const out = await tool('save_brick').run(ctx, { ...buzzer, ports }) as Record<string, any>;
		expect(out.saved).toBe(false);
		expect(out.missingPorts).toEqual([{ net: 'BUZZ/IO', pins: ['R9.1'], outside: ['U1.12'] }]);
		expect(await readdir(folder)).toEqual([]);
	});

	it('别人的文件：坏的不装，盖不掉内置的，自称官方的按草稿算', async () => {
		const { ctx, folder } = await setup();
		await tool('save_brick').run(ctx, buzzer);
		const good = (await readUserBricks(folder))[0]!.brick as Record<string, unknown>;
		await writeFile(join(folder, 'a.json'), JSON.stringify({ ...good, id: 'sound.other', status: 'official' }));
		await writeFile(join(folder, 'b.json'), JSON.stringify({ ...good, id: 'light.led' }));
		await writeFile(join(folder, 'c.json'), '{ not json');
		const found = await tool('find_bricks').run(ctx, {}) as Record<string, any>;
		expect(found.bricks.find((b: any) => b.id === 'sound.other').status).toBe('draft');
		expect(found.bricks.filter((b: any) => b.id === 'light.led')).toHaveLength(1);
		expect(found.bricks.find((b: any) => b.id === 'light.led').category).toBe('light');
		expect(Object.keys(found.notLoaded).sort()).toEqual(['b.json', 'c.json']);
		await expect(saveUserBrick('../evil', '{}', folder)).rejects.toThrow('Bad brick id');
	});
});
