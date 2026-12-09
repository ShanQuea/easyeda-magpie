import type { Board, Track } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { trackDetours } from '../src/track-repair';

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
