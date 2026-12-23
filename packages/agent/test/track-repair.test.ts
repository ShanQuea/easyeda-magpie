import type { Board, Track } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { locatable } from '../src/measure-tools';
import { trackDetours } from '../src/track-repair';

it('原生 DRC 样例换成板内坐标，带上能用的走线 ID', () => {
	const native = { passed: false, total: 1, categories: [{ name: 'Clearance Error', count: 1, samples: ['Slot Region to Track: Track(USB_CC2): e3140 - Slot Region: e32e56 11mil, should be >= 11.8mil on Bottom Layer at (109.7, -27.1)'], spots: [{ ids: ['d8b19a3578378fd5'], x: 27.857, y: -6.895 }] }] };
	const [category] = locatable(native, [20.793, -67.168, 110.793, 14.177]).categories;
	expect(category!.samples).toEqual(['Slot Region to Track: Track(USB_CC2): e3140 - Slot Region: e32e56 11mil, should be >= 11.8mil on Bottom Layer at (7.06, 60.27) mm, ids: d8b19a3578378fd5']);
	expect(category).not.toHaveProperty('spots');
});

const track: Track = { id: 'e829', net: 'VBUS', layer: 'top', x1: 1, y1: 2, x2: 4, y2: 2, width: 0.2 };
const board: Board = {
	outline: [0, 0, 6, 5],
	copperLayers: ['top', 'bottom'],
	copperThickness: {},
	tracks: [track],
	vias: [],
	pours: [],
	components: [{
		ref: 'USBC1',
		x: 2,
		y: 3,
		angle: 0,
		side: 'top',
		pads: [],
		holes: [[2, 2.344, 3, 2.8]],
	}],
};

describe('local track detours', () => {
	it('clears a USB mounting slot with a small move on the existing layer', () => {
		const choices = trackDetours(board, track, 0.35);
		expect(choices[0]).toMatchObject({ offset: -0.15 });
		expect(choices.every(c => (c.offset ?? 0) < 0)).toBe(true);
	});

	it('rejects slot detours that would disconnect an existing center branch', () => {
		const branch: Track = { ...track, id: 'branch', x1: 2.5, x2: 2.5, y2: 2.4, width: 0.05 };
		expect(trackDetours({ ...board, tracks: [track, branch] }, track, 0.35)).toEqual([]);
	});

	it('validates a custom path and rejects one that still crosses the slot', () => {
		expect(trackDetours(board, track, 0.35, [[1.2, 1.8], [3.8, 1.8]])).toHaveLength(1);
		expect(trackDetours(board, track, 0.35, [[1.2, 2.2], [3.8, 2.2]])).toEqual([]);
	});
});
