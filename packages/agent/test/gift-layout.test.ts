import type { Pt } from '@jlc-magpie/bricks';
import type { Board, BoardComponent } from '@jlc-magpie/model';
import type { BrickParts } from '../src';
import { describe, expect, it } from 'vitest';
import { brickRefs, layoutGift, restoreBrickRefs, Workspace } from '../src';
import { matchBrickRefs } from '../src/brick-tools';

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

	it('分不清时不猜', () => {
		expect(matchBrickRefs(setup(), [{ ref: 'SW7', lcsc: 'C1' }, { ref: 'SW8', lcsc: 'C1' }])).toEqual(['SW3', 'SW2']);
	});
});
