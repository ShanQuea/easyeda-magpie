import type { Pt } from '@jlc-magpie/bricks';
import type { Board, Component, Snapshot } from '@jlc-magpie/model';
import type { ToolContext } from '../src/tools';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { builtinLibrary, planDesign, presetShape } from '@jlc-magpie/bricks';
import { bodyOf, createAnalysisContext, resolveConfig } from '@jlc-magpie/core';
import { createRouteRun } from '@jlc-magpie/router';
import { beforeAll, describe, expect, it } from 'vitest';
import { adjustBoard, growLayout, layoutBricks, restoreBrickRefs, rolesOf, Workspace } from '../src';
import { boardWith, carryOver, describePlaces, emptySpots, keepCopper, placedNow } from '../src/board-trial';
import { onlyWordsChanged, wipeBox } from '../src/brick-build';
import { movedParts } from '../src/brick-layout';
import { pickPin } from '../src/brick-tools';
import { measureTools } from '../src/measure-tools';

// 封装是从嘉立创里读出来的真尺寸
const foot = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/brick-footprints.json'), 'utf8')) as { refs: Record<string, string>; pins: Record<string, Array<{ number: string; name: string }>>; components: Component[]; board: Board };
const library = builtinLibrary();
const base = [{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'ldo', brick: 'power.ldo-3v3' }, { id: 'mcu', brick: 'mcu.esp32-c3-mini' }, { id: 'btn', brick: 'input.button' }];

function draw(instances: Array<{ id: string; brick: string }>) {
	const plan = planDesign({ instances }, id => library.get(id));
	expect(plan.ok).toBe(true);
	const parts = new Map<string, Array<{ key: string; ref: string }>>();
	const components: Component[] = [];
	const placed: Board['components'] = [];
	for (const sheet of plan.sheets) {
		for (const part of sheet.parts) {
			const table = foot.pins[part.lcsc]!;
			const nets = new Map<string, string>();
			for (const [pin, net] of Object.entries(part.nets)) {
				const got = pickPin(pin, table);
				table.filter(p => p.number === got || p.name.trim().toLowerCase() === got?.toLowerCase()).forEach(p => nets.set(p.number, net));
			}
			const ref = `${sheet.instance}_${part.key}`;
			const from = foot.refs[part.lcsc]!;
			const c = foot.components.find(x => x.ref === from)!;
			const b = foot.board.components.find(x => x.ref === from)!;
			components.push({ ...c, ref, pins: c.pins.map(p => ({ ...p, net: nets.get(p.number) })) });
			placed.push({ ...b, ref, uniqueId: undefined, pads: b.pads.map(p => ({ ...p, net: nets.get(p.number) })) });
			parts.set(sheet.instance, [...parts.get(sheet.instance) ?? [], { key: part.key, ref }]);
		}
	}
	return { parts, components, roles: rolesOf(plan.sheets.map(s => ({ id: s.instance, brick: s.brick })), id => library.get(id)), board: { ...foot.board, components: placed, tracks: [], vias: [], pours: [] } as Board };
}

const outlineOf = (w: number, h: number) => presetShape('rounded-rect', { width: w, height: h, cornerRadius: 3 }) as Pt[];
const outline = outlineOf(44, 36);
const options = { antenna: true, title: { aspect: 2, height: 6, min: 3 } };
const small = draw(base);
const first = layoutBricks(small.board, small.parts, small.roles, outline, options);
const at = (layout: typeof first, ref: string) => layout.requests.find(r => r.ref === ref)!;
const holdOf = (layout: typeof first) => new Map(layout.requests.map(r => [r.ref, r]));

/** 摆好的板子上，谁也不压谁 */
function clashes(board: Board): string[] {
	const boxes = board.components.map(c => ({ ref: c.ref, box: bodyOf(c) }));
	return boxes.flatMap((a, i) => boxes.slice(i + 1).filter(b => a.box[0] < b.box[2] - 0.05 && a.box[2] > b.box[0] + 0.05 && a.box[1] < b.box[3] - 0.05 && a.box[3] > b.box[1] + 0.05).map(b => `${a.ref} ${b.ref}`));
}

describe('积木板摆件', () => {
	it('温湿度探头第一次摆就离稳压芯片、主控远远的；积木里写着也要躲开灯', () => {
		expect(library.get('sensor.aht20')!.place!.away).toEqual(['power', 'mcu', 'light']);
		const warm = draw([...base, { id: 'aht', brick: 'sensor.aht20' }]);
		const layout = layoutBricks(warm.board, warm.parts, warm.roles, outlineOf(60, 48), options);
		const boxes = new Map(boardWith(warm.board, layout, outlineOf(60, 48)).components.map(c => [c.ref, bodyOf(c)]));
		const probe = boxes.get('aht_U1')!;
		const gap = (box: readonly number[]) => Math.hypot(Math.max(0, box[0]! - probe[2], probe[0] - box[2]!), Math.max(0, box[1]! - probe[3], probe[1] - box[3]!));
		expect(gap(boxes.get('mcu_U1')!)).toBeGreaterThan(5);
		expect(gap(boxes.get('ldo_U1')!)).toBeGreaterThan(5);
	});

	it('初稿：都摆下、不相压，插座朝板外', () => {
		expect(first.unplaced).toEqual([]);
		expect(first.title).toBeDefined();
		expect(clashes(boardWith(small.board, first, outline))).toEqual([]);
		expect(first.plugSide).toBeDefined();
	});

	it('改板：什么都没变就一个不动', () => {
		const hold = holdOf(first);
		const again = layoutBricks(small.board, small.parts, small.roles, outline, { ...options, hold, holdTitle: first.title });
		expect(movedParts(again, hold)).toEqual([]);
		expect(again.title).toEqual(first.title);
	});

	it('加一块积木：板子长大一圈，老零件互相的位置不变，只给新的找地方', () => {
		const more = draw([...base, { id: 'buzzer', brick: 'sound.buzzer' }]);
		const wide = outlineOf(54, 42);
		const next = growLayout(more.board, more.parts, more.roles, wide, [44, 36], { ...options, hold: holdOf(first), holdTitle: first.title });
		expect(next.unplaced).toEqual([]);
		expect(clashes(boardWith(more.board, next, wide))).toEqual([]);
		const [dx, dy] = [at(next, 'mcu_U1').x - at(first, 'mcu_U1').x, at(next, 'mcu_U1').y - at(first, 'mcu_U1').y];
		const shifted = new Map(first.requests.map(r => [r.ref, { ...r, x: r.x + dx, y: r.y + dy }]));
		expect(movedParts(next, shifted)).toEqual(['usb_J1']);
		expect(Math.hypot(at(next, 'usb_J1').x - shifted.get('usb_J1')!.x, at(next, 'usb_J1').y - shifted.get('usb_J1')!.y)).toBeLessThan(8);
	});

	it('点名挪一个：它过去了，别的尽量不动', () => {
		const wide = outlineOf(54, 42);
		const roomy = layoutBricks(small.board, small.parts, small.roles, wide, options);
		const next = layoutBricks(small.board, small.parts, small.roles, wide, { ...options, hold: holdOf(roomy), holdTitle: roomy.title, wishes: [{ ref: 'btn_SW1', x: 8, y: 34 }] });
		expect(next.unplaced).toEqual([]);
		expect(Math.hypot(at(next, 'btn_SW1').x - 8, at(next, 'btn_SW1').y - 34)).toBeLessThan(6);
		expect(movedParts(next, holdOf(roomy)).length).toBeLessThan(roomy.requests.length / 2);
		expect(clashes(boardWith(small.board, next, wide))).toEqual([]);
	});

	describe('挪零件不乱动别人', () => {
		const wide = outlineOf(54, 42);
		const roomy = layoutBricks(small.board, small.parts, small.roles, wide, options);
		const move = (...wishes: Array<{ ref: string; x?: number; y?: number; angle?: number; near?: string }>) => layoutBricks(small.board, small.parts, small.roles, wide, { ...options, hold: holdOf(roomy), holdTitle: roomy.title, wishes });
		const lead = 'ldo_U1';
		const caps = small.parts.get('ldo')!.map(p => p.ref).filter(ref => ref !== lead);

		it('小电容点名放到芯片边上：芯片、插座一个不动', () => {
			for (const near of [lead, 'mcu_U1', 'usb_J1']) {
				const next = move({ ref: caps[0]!, near });
				expect(next.unplaced).toEqual([]);
				expect(movedParts(next, holdOf(roomy)).filter(ref => /_[UJ]\d/.test(ref))).toEqual([]);
				expect(clashes(boardWith(small.board, next, wide))).toEqual([]);
			}
		});

		it('点的位置正好压着主控：放到最近的空处，主控不动', () => {
			const mcu = at(roomy, 'mcu_U1');
			const next = move({ ref: caps[0]!, x: mcu.x + 5, y: mcu.y });
			expect(movedParts(next, holdOf(roomy))).not.toContain('mcu_U1');
			expect(clashes(boardWith(small.board, next, wide))).toEqual([]);
		});

		it('芯片点名放正中：占着正中的主控让开，主控的小件跟着主控走', () => {
			const mcu = at(roomy, 'mcu_U1');
			const next = move({ ref: lead, x: mcu.x, y: mcu.y });
			expect(next.unplaced).toEqual([]);
			expect(Math.hypot(at(next, lead).x - mcu.x, at(next, lead).y - mcu.y)).toBeLessThan(1.6);
			const now = at(next, 'mcu_U1');
			expect(Math.hypot(now.x - mcu.x, now.y - mcu.y)).toBeGreaterThan(5);
			const mates = small.parts.get('mcu')!.map(p => p.ref).filter(ref => /_C\d/.test(ref) && Math.hypot(at(roomy, ref).x - mcu.x, at(roomy, ref).y - mcu.y) < 14);
			for (const ref of mates)
				expect(Math.hypot(at(next, ref).x - now.x, at(next, ref).y - now.y)).toBeLessThan(18);
			expect(clashes(boardWith(small.board, next, wide))).toEqual([]);
		});

		it('芯片挪走、转向，它的小件照原来的队形跟着', () => {
			const old = at(roomy, lead);
			const next = move({ ref: lead, x: old.x, y: old.y, angle: ((old.angle ?? 0) + 90) % 360 });
			expect(clashes(boardWith(small.board, next, wide))).toEqual([]);
			const now = at(next, lead);
			const far = (layout: typeof first, ref: string, c: { x: number; y: number }) => Math.hypot(at(layout, ref).x - c.x, at(layout, ref).y - c.y);
			for (const ref of caps)
				expect(far(next, ref, now)).toBeLessThan(far(roomy, ref, old) + 3);
			expect(caps.some(ref => Math.abs(far(next, ref, now) - far(roomy, ref, old)) < 0.05)).toBe(true);
		});
	});
});

describe('板子说成文字', () => {
	const board = boardWith(small.board, first, outline);

	it('读回来的位置就是摆下去的位置', () => {
		const now = placedNow(board);
		for (const r of first.requests) {
			expect(now.get(r.ref)!.x).toBeCloseTo(r.x, 1);
			expect(now.get(r.ref)!.y).toBeCloseTo(r.y, 1);
		}
	});

	it('每块积木说清在哪；空地真是空的', () => {
		const text = describePlaces(board, small.parts, small.roles, id => id)!;
		expect(text.parts).toHaveLength(small.parts.size);
		expect(text.parts.find(p => p.startsWith('btn'))).toContain('btn_SW1 at (');
		for (const spot of emptySpots(board)) {
			const [, w, h, x, y] = /^(\d+) × (\d+) mm around \(([\d.]+), ([\d.]+)\)$/.exec(spot)!.map(Number);
			const box = [x! - w! / 2, y! - h! / 2, x! + w! / 2, y! + h! / 2];
			expect(board.components.filter(c => bodyOf(c)[0] < box[2]! && bodyOf(c)[2] > box[0]! && bodyOf(c)[1] < box[3]! && bodyOf(c)[3] > box[1]!).map(c => c.ref)).toEqual([]);
		}
	});
});

describe('改坏了照原样画回去', () => {
	const wired = (): Board => ({ ...boardWith(small.board, first, outline), tracks: [{ id: 't1', net: '3V3', layer: 'top', x1: 5, y1: 6, x2: 9, y2: 6, width: 0.3 }], vias: [{ net: '3V3', x: 9, y: 6, diameter: 0.6, drill: 0.3 }] });

	it('线和孔一根不差；板子在画布别处也对得上', () => {
		const before = wired();
		const kept = keepCopper(before, first, outline);
		const move = ([x1, y1, x2, y2]: [number, number, number, number]): [number, number, number, number] => [x1 + 100, y1 - 40, x2 + 100, y2 - 40];
		const elsewhere: Board = { ...before, outline: move(before.outline!), components: before.components.map(c => ({ ...c, x: c.x + 100, y: c.y - 40, pads: c.pads.map(p => ({ ...p, x: p.x + 100, y: p.y - 40 })) })), tracks: [], vias: [] };
		const back = carryOver(kept, elsewhere)!;
		expect(back.tracks).toEqual([{ net: '3V3', layer: 'top', x1: 105, y1: -34, x2: 109, y2: -34, width: 0.3 }]);
		expect(back.vias[0]).toMatchObject({ net: '3V3', x: 109, y: -34 });
	});

	it('擦板子连落在外面的线和孔一起擦', () => {
		const board = wired();
		const [w, h] = [board.outline![2] - board.outline![0], board.outline![3] - board.outline![1]];
		expect(wipeBox(board)).toEqual([-5, -5, w + 5, h + 5]);
		const stray = { ...board, vias: [...board.vias, { ...board.vias[0]!, x: board.outline![0] + 8, y: board.outline![1] - 30 }] };
		expect(wipeBox(stray)[1]).toBeCloseTo(-35, 5);
	});

	it('有零件没回到原位就不硬画', () => {
		const before = wired();
		const kept = keepCopper(before, first, outline);
		const off = { ...before, components: before.components.map((c, i) => (i ? c : { ...c, pads: c.pads.map(p => ({ ...p, x: p.x + 1 })) })) };
		expect(carryOver(kept, off)).toBeUndefined();
	});
});

describe('adjust_board', () => {
	let ctx: ToolContext;
	const written: string[] = [];
	beforeAll(async () => {
		const route = async (task: never) => {
			const run = createRouteRun(task);
			while (!run.done)
				run.step(500);
			return { out: run.output(), error: run.error };
		};
		const touch = (name: string) => async () => {
			written.push(name);
			throw new Error(`${name} should not run`);
		};
		const host = { confirm: async () => true, route, supports: () => true, moveParts: touch('moveParts'), drawRouting: touch('drawRouting'), drawOutline: touch('drawOutline'), deleteCopper: touch('deleteCopper') };
		const workspace = new Workspace(host as never);
		const placed = boardWith(small.board, first, outline);
		const snapshot = { schemaVersion: 1, source: { kind: 'test' }, components: small.components, board: placed } as unknown as Snapshot;
		workspace.snapshot = snapshot;
		workspace.current = async () => ({ snapshot }) as never;
		workspace.analysis = async () => createAnalysisContext(snapshot, resolveConfig({}));
		restoreBrickRefs(workspace, small.parts as never);
		const { requests: _r, unplaced: _u, ...layout } = first;
		workspace.made = { spec: { design: { instances: base } }, layout };
		ctx = { workspace, locale: 'zh', vision: false };
	});
	const run = (input: Record<string, unknown>) => adjustBoard(ctx, input) as Promise<any>;

	it('只试不改：给出前后对比，真板子没碰', async () => {
		const out = await run({ moves: [{ part: 'btn', side: 'top-left' }], apply: 'never' });
		expect(out.applied).toBe(false);
		expect(out.tried.open).toEqual([]);
		expect(out.tried.wireMm).toBeGreaterThan(0);
		expect(out.moved.join()).toContain('btn_SW1');
		expect(written).toEqual([]);
	}, 30_000);

	it('放不下就说哪个放不下、哪里还空着', async () => {
		const out = await run({ moves: [], width: 24, height: 20 });
		expect(out).toMatchObject({ applied: false });
		expect(out.reason).toContain('no room for');
		expect(written).toEqual([]);
	}, 30_000);

	it('说错名字、没说往哪挪，都告诉它怎么改', async () => {
		await expect(run({ moves: [{ part: 'nose', x: 1, y: 1 }] })).rejects.toThrow('bricks: usb, ldo, mcu, btn');
		await expect(run({ moves: [{ part: 'btn' }] })).rejects.toThrow('Say where');
		await expect(run({ moves: [] })).rejects.toThrow('Nothing to try');
	});

	it('查错全过的那版记下来；没记过、图改过就不退', async () => {
		const { workspace } = ctx;
		expect(await run({ back: true })).toMatchObject({ applied: false, reason: expect.stringContaining('No version') });
		const board = { ...workspace.snapshot!.board!, tracks: [{ net: 'GND', layer: 'top' as const, x1: 1, y1: 1, x2: 5, y2: 1, width: 0.2 }] };
		const real = { snapshot: workspace.snapshot, refresh: workspace.refresh, runDrc: workspace.host.runDrc };
		let passed = true;
		workspace.snapshot = { ...workspace.snapshot!, board };
		workspace.refresh = async () => ({}) as never;
		workspace.host.runDrc = async () => ({ passed, total: passed ? 0 : 1, categories: passed ? [] : [{ name: 'Clearance Error', count: 1, samples: [] }] }) as never;
		try {
			const drc = () => measureTools.find(t => t.name === 'run_drc')!.run(ctx, {}) as Promise<any>;
			expect(await drc()).not.toHaveProperty('wayBack');
			expect(workspace.good).toBe(board);
			passed = false;
			expect((await drc()).wayBack).toContain('back: true');
			expect(workspace.good).toBe(board);
			const [first, ...rest] = board.components;
			workspace.snapshot = { ...workspace.snapshot, board: { ...board, components: [{ ...first!, pads: first!.pads.map(p => ({ ...p, net: 'OTHER' })) }, ...rest] } };
			expect(await drc()).not.toHaveProperty('wayBack');
			expect(await run({ back: true })).toMatchObject({ applied: false, reason: expect.stringContaining('circuit has changed') });
			expect(written).toEqual([]);
		}
		finally {
			workspace.snapshot = real.snapshot;
			workspace.refresh = real.refresh;
			workspace.host.runDrc = real.runDrc;
			workspace.good = undefined;
		}
	});

	it('只有字变了才算只改字；键的先后、摆在哪不算', () => {
		const spec = { design: { instances: [] }, sheet: { amps: { 'VBUS': 3, '5V': 1 } }, layers: 4 as const, title: '灵鹊旋钮' };
		expect(onlyWordsChanged({ ...spec, sheet: { amps: { '5V': 1, 'VBUS': 3 } }, title: '拧一下', spots: { U6: 'center' } }, spec)).toBe(true);
		expect(onlyWordsChanged(spec, spec)).toBe(false);
		expect(onlyWordsChanged({ ...spec, title: '拧一下', sheet: { amps: { VBUS: 5 } } }, spec)).toBe(false);
		expect(onlyWordsChanged({ ...spec, title: '拧一下' }, undefined)).toBe(false);
	});

	it('不是 make_board 做的板子不碰', async () => {
		const other = new Workspace({ confirm: async () => true } as never);
		expect(await adjustBoard({ workspace: other, locale: 'zh' }, { moves: [{ part: 'btn', x: 1, y: 1 }] })).toMatchObject({ applied: false });
	});
});

it('插彩屏的板子：屏幕横平竖直，继电器、按键和天线都不在屏幕底下，舵机的大电容挨着它的插座', () => {
	const d = draw([{ id: 'usb', brick: 'power.usb-c-5v' }, { id: 'ldo', brick: 'power.ldo-3v3' }, { id: 'mcu', brick: 'mcu.esp32-s3' }, { id: 'lcd', brick: 'display.tft-spi-header' }, { id: 'pump', brick: 'interface.relay-5v' }, { id: 'arm', brick: 'motor.servo-header' }, { id: 'btn', brick: 'input.button' }]);
	const layout = layoutBricks(d.board, d.parts, d.roles, outlineOf(72, 58), { antenna: true, heavy: ['VBUS', 'PUMP_COM', 'PUMP_NO', 'PUMP_NC'] });
	expect(layout.unplaced).toEqual([]);
	const board = boardWith(d.board, layout, outlineOf(72, 58));
	expect(clashes(board)).toEqual([]);
	const [screen] = layout.covers;
	expect([screen![2] - screen![0], screen![3] - screen![1]].map(Math.round)).toEqual([32, 44]);
	const box = (ref: string) => bodyOf(board.components.find(c => c.ref === ref)!);
	const under = (b: readonly number[]) => b[0]! < screen![2] - 0.1 && b[2]! > screen![0] + 0.1 && b[1]! < screen![3] - 0.1 && b[3]! > screen![1] + 0.1;
	expect(['pump_K1', 'btn_SW1'].filter(ref => under(box(ref)))).toEqual([]);
	expect(layout.keepouts.filter(under)).toEqual([]);
	expect(Math.hypot(at(layout, 'arm_C1').x - at(layout, 'arm_J1').x, at(layout, 'arm_C1').y - at(layout, 'arm_J1').y)).toBeLessThan(14);
});
