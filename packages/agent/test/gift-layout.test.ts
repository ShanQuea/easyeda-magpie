import type { Pt } from '@jlc-magpie/bricks';
import type { Board, BoardComponent } from '@jlc-magpie/model';
import type { BrickParts } from '../src';
import { describe, expect, it } from 'vitest';
import { brickRefs, layoutGift, restoreBrickRefs, Workspace } from '../src';
import { layoutBricks, layoutChoices, mouthOf } from '../src/brick-layout';
import { brokenLinks, matchBrickRefs, reseat, seatParts } from '../src/brick-tools';

function part(ref: string, w: number, h: number, nets: Array<string | undefined>): BoardComponent {
	return {
		ref,
		x: 200,
		y: 200,
		angle: 0,
		side: 'top',
		body: [200 - w / 2, 200 - h / 2, 200 + w / 2, 200 + h / 2],
		pads: nets.map((net, i) => ({ number: String(i + 1), net, x: 200 + (i % 2 ? 1 : -1) * w / 3, y: 200 + (i < 2 ? 1 : -1) * h / 3, width: 0.5, height: 0.5 })),
	} as unknown as BoardComponent;
}

const lights = Array.from({ length: 8 }, (_, i) => part(`LED${i + 1}`, 3, 3, ['VBUS', `D${i}`, `D${i + 1}`, 'GND']));
const board = { components: [part('U1', 13, 16, ['3V3', 'KEY', 'D0', 'GND']), part('SW1', 6, 5, ['KEY', 'GND', undefined, undefined]), ...lights], tracks: [], vias: [], pours: [] } as unknown as Board;
const bricks: BrickParts = new Map<string, Array<{ key: string; unit?: number; ref: string }>>([
	['mcu', [{ key: 'U1', ref: 'U1' }]],
	['btn', [{ key: 'SW1', ref: 'SW1' }]],
	['strip', lights.map((l, i) => ({ key: `D1_${i + 1}`, unit: i, ref: l.ref }))],
]);
const outline: Pt[] = [[8, 0], [62, 0], [70, 25], [62, 50], [8, 50], [0, 25]];

describe('礼物板自动摆件', () => {
	const layout = layoutGift(board, bricks, outline, { textAspect: 2 });

	it('每个件都摆了，都在板子里，字也有地方', () => {
		expect(layout.unplaced).toEqual([]);
		expect(layout.requests.map(r => r.ref).sort()).toEqual(board.components.map(c => c.ref).sort());
		expect(layout.requests.every(r => r.x > 0 && r.x < 70 && r.y > 0 && r.y < 50)).toBe(true);
		expect(layout.title!.height).toBeGreaterThanOrEqual(3);
	});

	it('斜边上的灯也只转 90° 的倍数', () => {
		expect(layout.requests.every(r => (r.angle ?? 0) % 90 === 0)).toBe(true);
	});

	it('放不下就说出来，不会悄悄漏掉', () => {
		expect(layoutGift(board, bricks, [[0, 0], [16, 0], [16, 16], [0, 16]], {}).unplaced).toContain('U1');
	});
});

describe('编号被编辑器改过以后认回来', () => {
	const setup = () => {
		const ws = new Workspace({} as never);
		restoreBrickRefs(ws, [['btn', [{ key: 'SW1', ref: 'SW3', lcsc: 'C1' }]], ['mcu', [{ key: 'SW1', ref: 'SW2', lcsc: 'C1' }]]]);
		return ws;
	};

	it('只剩一个对得上的就是它', () => {
		const ws = setup();
		expect(matchBrickRefs(ws, [{ ref: 'SW1', lcsc: 'C1' }, { ref: 'SW2', lcsc: 'C1' }])).toEqual([]);
		expect(brickRefs(ws).get('btn')![0]!.ref).toBe('SW1');
	});

	it('编号还在、料换了：两颗对调过，各认各的', () => {
		const ws = new Workspace({} as never);
		restoreBrickRefs(ws, [['mcu', [{ key: 'C2', ref: 'C8', lcsc: 'C1570' }, { key: 'C6', ref: 'C7', lcsc: 'C1525' }]]]);
		expect(matchBrickRefs(ws, [{ ref: 'C7', lcsc: 'C1570' }, { ref: 'C8', lcsc: 'C1525' }])).toEqual([]);
		expect(brickRefs(ws).get('mcu')!.map(p => p.ref)).toEqual(['C7', 'C8']);
	});

	it('分不清时不猜', () => {
		expect(matchBrickRefs(setup(), [{ ref: 'SW7', lcsc: 'C1' }, { ref: 'SW8', lcsc: 'C1' }])).toEqual(['SW3', 'SW2']);
	});
});

describe('整页重新编号后照接线认', () => {
	const chip = (ref: string, a: string, b: string) => ({ ref, lcsc: 'C9', pins: [{ number: '1', name: '1', net: a }, { number: '2', name: '2', net: b }] }) as never;
	const seat = (parts: Array<[string, string, string]>) => [{ instance: 'motor', named: new Set(['GND']), parts: parts.map(([key, a, b]) => ({ key, lcsc: 'C9', nets: { 1: a, 2: b } })) }];
	const seats = seat([['A', 'SO_A', 'GND'], ['B', 'SO_B', 'GND'], ['C', 'SO_C', 'GND']]);
	const before = new Map([['motor', [{ key: 'A', ref: 'U9' }, { key: 'B', ref: 'U10' }, { key: 'C', ref: 'U11' }]]]);

	it('编号整体错开，旧编号正好落在别的零件头上，也不会认错', () => {
		const { map, free } = seatParts(seats, [chip('U13', 'SO_C', 'GND'), chip('U11', 'SO_A', 'GND'), chip('U12', 'SO_B', 'GND')], before);
		expect(free).toEqual([]);
		expect(map.get('motor')!.map(p => p.ref)).toEqual(['U11', 'U12', 'U13']);
	});

	it('接线一样的几颗：没改号的留着原来的', () => {
		const same = seat([['A', 'VM', 'GND'], ['B', 'VM', 'GND']]);
		const { map } = seatParts(same, [chip('C1', 'VM', 'GND'), chip('C2', 'VM', 'GND')], new Map([['motor', [{ key: 'A', ref: 'C2' }, { key: 'B', ref: 'C1' }]]]));
		expect(map.get('motor')!.map(p => p.ref)).toEqual(['C2', 'C1']);
	});

	it('动手改线之前重新对号：对调过的认得回来，设计多要一根线也不会改到别人头上', () => {
		const cap = (ref: string, lcsc: string, a: string, b: string) => ({ ref, lcsc, pins: [{ number: '1', name: '1', net: a }, { number: '2', name: '2', net: b }] }) as never;
		const seats = [{ instance: 'mcu', named: new Set(['GND', '3V3', 'LED_IO']), parts: [
			{ key: 'C1', lcsc: 'C1570', nets: { 1: 'OSC_IN', 2: 'GND' } },
			{ key: 'C2', lcsc: 'C1570', nets: { 1: 'OSC_OUT', 2: 'GND' } },
			{ key: 'C6', lcsc: 'C1525', nets: { 1: '3V3', 2: 'GND' } },
			{ key: 'C8', lcsc: 'C1525', nets: { 1: 'RTS', 2: 'RST_P' } },
			{ key: 'R1', lcsc: 'C117', nets: { 1: 'LED_IO', 2: 'GND' } },
		] }];
		const before = new Map([['mcu', [{ key: 'C1', ref: 'C5', lcsc: 'C1570' }, { key: 'C2', ref: 'C8', lcsc: 'C1570' }, { key: 'C6', ref: 'C9', lcsc: 'C1525' }, { key: 'C8', ref: 'C7', lcsc: 'C1525' }, { key: 'R1', ref: 'R1', lcsc: 'C117' }]], ['gone', [{ key: 'C1', ref: 'C7', lcsc: 'C1525' }]]]);
		const real = [cap('C5', 'C1570', 'OSC_IN', 'GND'), cap('C7', 'C1570', 'OSC_OUT', 'GND'), cap('C8', 'C1525', '3V3', 'GND'), cap('C9', 'C1525', '$1', '$2'), cap('R1', 'C117', '$3', 'GND')];
		reseat(seats, real, before);
		expect(before.get('mcu')!.map(p => p.ref)).toEqual(['C5', 'C7', 'C8', 'C9', 'R1']);
		expect(before.get('gone')![0]!.ref).toBe('');
	});

	it('块里自己连的线断了、碰了都说得出来', () => {
		const chip = (ref: string, a: string, b: string) => ({ ref, lcsc: 'C9', pins: [{ number: '1', name: '1', net: a }, { number: '2', name: '2', net: b }] }) as never;
		const seats = seat([['A', 'X', 'GND'], ['B', 'X', 'Y'], ['C', 'Y', 'GND']]);
		const drawn = new Map([['motor', [{ key: 'A', ref: 'U1' }, { key: 'B', ref: 'U2' }, { key: 'C', ref: 'U3' }]]]);
		expect(brokenLinks(seats, [chip('U1', '$1', 'GND'), chip('U2', '$1', '$2'), chip('U3', '$2', 'GND')], drawn)).toEqual([]);
		expect(brokenLinks(seats, [chip('U1', '3V3', 'GND'), chip('U2', '$1', '$2'), chip('U3', '$2', 'GND')], drawn)).toEqual([expect.stringMatching(/U1\.1 \(3V3\), U2\.1 \(\$1\) belong on one net, X/)]);
		expect(brokenLinks(seats, [chip('U1', '$1', 'GND'), chip('U2', '$1', '$1'), chip('U3', '$1', 'GND')], drawn)).toEqual([expect.stringMatching(/X and Y are joined/)]);
	});

	it('少了一颗就不算认出，多出来的如实报', () => {
		const { map, free } = seatParts(seats, [chip('U11', 'SO_A', 'GND'), chip('U12', 'SO_B', 'GND')], before);
		expect(map.size).toBe(0);
		expect(free).toEqual(['U11', 'U12']);
	});
});

describe('只画了焊盘的插座', () => {
	const pad = (number: string, x: number, y: number, width: number, height = 3.5) => ({ number, x, y, width, height, ...number < '4' && { net: `PH${number}` } });
	const socket = { ref: 'CN1', x: 0, y: 0, angle: 0, side: 'top', body: [-6.15, -4.7, 6.15, 4.7], pads: [pad('1', -2, 2.95, 1), pad('2', 0, 2.95, 1), pad('3', 2, 2.95, 1), pad('4', 4.4, -2.95, 1.5), pad('5', -4.4, -2.95, 1.5)] } as unknown as BoardComponent;

	it('口在固定脚那一侧', () => {
		expect(mouthOf(socket)).toBe('bottom');
		// 立式排针：一排脚一样大，没有朝向可认
		expect(mouthOf({ ...socket, body: [-4.4, -1.8, 4.4, 1.8], pads: [-3.8, -1.3, 1.3, 3.8].map((x, i) => pad(String(i + 1), x, 0, 1)) as BoardComponent['pads'] })).toBeUndefined();
	});

	it('圆板上也放得下，铜离板边够远', () => {
		const round = Array.from({ length: 72 }, (_, i): Pt => [29 + 29 * Math.cos(i * Math.PI / 36), 29 + 29 * Math.sin(i * Math.PI / 36)]);
		const roles = new Map([['motor', { category: 'motor' as const, place: { edge: { J1: 'plug' as const } } }]]);
		const { requests, unplaced } = layoutBricks({ components: [socket], tracks: [], vias: [], pours: [] } as unknown as Board, new Map([['motor', [{ key: 'J1', ref: 'CN1' }]]]), roles, round);
		expect(unplaced).toEqual([]);
		expect(requests[0]!.angle).toBe(0);
		expect(Math.hypot(requests[0]!.x + 5.15 - 29, requests[0]!.y - 4.7 - 29)).toBeLessThan(29 - 0.34);
	});
});

describe('零件多的板子多摆几种再挑', () => {
	const pads = (n: number, pitch: number) => Array.from({ length: n }, (_, i) => ({ number: String(i + 1), net: i % 7 === 0 ? 'GND' : i % 5 === 0 ? '3V3' : `S${i}`, x: 200 + (i < n / 2 ? -3 : 3), y: 200 + (i % (n / 2) - n / 4) * pitch, width: 0.8, height: 0.2 }));
	const chip = { ref: 'U1', x: 200, y: 200, angle: 0, side: 'top', body: [196.5, 196.5, 203.5, 203.5], pads: pads(32, 0.4) } as unknown as BoardComponent;
	const small = Array.from({ length: 62 }, (_, i) => part(`R${i}`, 1.6, 0.8, [i % 2 ? '3V3' : `S${i % 31}`, i % 2 ? 'GND' : `S${(i + 9) % 31}`]));
	const big = { components: [chip, ...small], tracks: [], vias: [], pours: [] } as unknown as Board;
	const square: Pt[] = [[0, 0], [60, 0], [60, 60], [0, 60]];
	const roles = new Map([['mcu', { category: 'mcu' as const }], ['more', { category: 'interface' as const }]]);
	const parts: BrickParts = new Map([['mcu', [{ key: 'U1', ref: 'U1' }, ...small.slice(0, 12).map((c, i) => ({ key: i % 2 ? `C${i}` : `R${i}`, ref: c.ref }))]], ['more', small.slice(12).map((c, i) => ({ key: `R${i}`, ref: c.ref }))]]);

	it('主控换着地方各摆一种，都摆得下；点了名就只摆一种', async () => {
		const options = { polish: 300 };
		const all = await layoutChoices(big, parts, roles, square, options);
		expect(all.length).toBeGreaterThan(4);
		expect(all.every(l => !l.unplaced.length)).toBe(true);
		expect(new Set(all.map(l => l.requests.find(r => r.ref === 'U1')!).map(r => `${r.x},${r.y}`)).size).toBeGreaterThan(3);
		expect(await layoutChoices(big, parts, roles, square, { ...options, spots: { mcu: 'left' } })).toHaveLength(1);
	});

	it('主控的滤波电容贴着它，别的块离它远一点', () => {
		const { requests } = layoutBricks(big, parts, roles, square, { polish: 0 });
		const at = (ref: string) => requests.find(r => r.ref === ref)!;
		const far = (ref: string) => Math.max(Math.abs(at(ref).x - at('U1').x), Math.abs(at(ref).y - at('U1').y));
		const own = small.slice(0, 12).filter((_, i) => i % 2).map(c => far(c.ref));
		expect(Math.max(...own)).toBeLessThan(9);
		expect(Math.min(...small.slice(12).map(c => far(c.ref)))).toBeGreaterThan(3.5 + 2);
	});
});
