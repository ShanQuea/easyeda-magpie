import type { Board } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import '../src/tools';

const { arrangeAuto, arrangeRow, placeByPin } = await import('../src/arrange-tools');

const pad = (number: string, x: number, y: number, w: number, h: number, net?: string) => ({ number, x, y, width: w, height: h, layer: 'top' as const, ...net && { net } });

function cap(ref: string, x: number, y: number, nets: [string, string] = ['A', 'B']) {
	return { ref, x, y, angle: 0, side: 'top', pads: [pad('1', x - 0.8, y, 0.8, 0.8, nets[0]), pad('2', x + 0.8, y, 0.8, 0.8, nets[1])], body: [x - 0.8, y - 0.4, x + 0.8, y + 0.4] };
}

const board = {
	outline: [100, 50, 140, 90],
	rules: { clearance: 0.15 },
	copperLayers: ['top', 'bottom'],
	components: [
		{ ref: 'U1', x: 120, y: 70, angle: 0, side: 'top', body: [115, 65, 125, 75], pads: [pad('1', 114.5, 72, 1, 0.5, 'VDD'), pad('2', 120, 75.5, 0.5, 1, 'GND')] },
		cap('C1', 105, 55, ['VDD', 'GND']),
		cap('C2', 108, 55),
		cap('C3', 111, 55),
	],
	tracks: [],
	vias: [],
} as unknown as Board;

describe('摆件操作', () => {
	it('arrange 按外沿等距排一行，中心对齐', () => {
		const row = arrangeRow(board, ['C1', 'C2', 'C3'], [10, 5], 'right', 0.5);
		expect(row.map(r => [Number(r.x.toFixed(6)), r.y])).toEqual([[10, 5], [12.9, 5], [15.8, 5]]);
		const down = arrangeRow(board, ['C1', 'C2'], [10, 20], 'down', 1, 90);
		expect(down.map(r => [r.x, Number(r.y.toFixed(6)), r.angle])).toEqual([[10, 20, 90], [10, 16.6, 90]]);
	});

	it('place_by_pin 放到脚外侧，同网络的焊盘朝芯片', () => {
		const at = placeByPin(board, { ref: 'C1', pin: 'U1.1' });
		expect(at.side).toBe('left');
		expect(at.angle).toBe(180);
		expect(at.x).toBeCloseTo(114 - 0.15 - 1.2 - 100);
		expect(at.y).toBeCloseTo(72 - 50);
		const top = placeByPin(board, { ref: 'C1', pin: 'U1.2', gap: 0.5, along: 1 });
		expect(top.side).toBe('top');
		expect(top.angle).toBe(270);
		expect(top.y).toBeCloseTo(75.5 + 0.5 + 0.5 + 1.2 - 50);
		expect(top.x).toBeCloseTo(120 + 1 - 100);
	});

	it('脚号写错、拿芯片自己放自己都报错', () => {
		expect(() => placeByPin(board, { ref: 'C1', pin: 'U1.9' })).toThrow('no pin 9');
		expect(() => placeByPin(board, { ref: 'C1', pin: 'U1' })).toThrow('REF.NUMBER');
		expect(() => placeByPin(board, { ref: 'U1', pin: 'U1.1' })).toThrow('another part');
	});
	it('arrange auto：两头一上一下连的件在横排里也竖着放', () => {
		const wired = {
			...board,
			components: [
				...board.components.filter(component => !['C2', 'C3'].includes(component.ref)),
				cap('C2', 108, 55, ['', '']),
				cap('C3', 111, 55, ['', '']),
				{ ...cap('R1', 130, 85, ['UP', 'DOWN']), ref: 'R1' },
				{ ref: 'U2', x: 112, y: 85, angle: 0, side: 'top', body: [111, 84, 113, 86], pads: [pad('1', 112, 85, 0.5, 0.5, 'UP')] },
				{ ref: 'U3', x: 112, y: 52, angle: 0, side: 'top', body: [111, 51, 113, 53], pads: [pad('1', 112, 52, 0.5, 0.5, 'DOWN')] },
			],
		} as unknown as Board;
		const row = arrangeAuto(wired, ['C2', 'R1', 'C3'], [10, 15], 'right', 0.5, () => false);
		expect(row.map(r => r.angle)).toEqual([0, 270, 0]);
		expect(row[2]!.x).toBeCloseTo(10 + 1.2 + 0.5 + 0.8 + 0.5 + 1.2);
	});
});
