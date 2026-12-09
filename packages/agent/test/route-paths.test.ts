import type { Board } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { measurePaths, readPathChecks } from '../src/route-paths';

const pad = (number: string, net: string, x: number, y: number) => ({ number, net, x, y, width: 0.4, height: 0.4, layer: 'top' });
const track = (net: string, layer: string, x1: number, y1: number, x2: number, y2: number) => ({ net, layer, x1, y1, x2, y2, width: 0.2 });
const board: Board = {
	copperLayers: ['top', 'bottom'],
	copperThickness: {},
	pours: [],
	components: [
		{ ref: 'J1', x: 0, y: 0, angle: 0, side: 'top', pads: [pad('A', 'DATA_P', 0, 0), pad('B', 'DATA_N', 0, 4)] },
		{ ref: 'U1', x: 4, y: 0, angle: 0, side: 'top', pads: [pad('1', 'DATA_P', 4, 0), pad('2', 'DATA_N', 4, 4)] },
		{ ref: 'TP1', x: 2, y: 1, angle: 0, side: 'top', pads: [pad('1', 'DATA_P', 2, 1)] },
	],
	tracks: [
		track('DATA_P', 'top', 0, 0, 4, 0),
		track('DATA_P', 'top', 2, 0, 2, 1),
		track('DATA_N', 'top', 0, 4, 1, 4),
		track('DATA_N', 'bottom', 1, 4, 1, 5),
		track('DATA_N', 'bottom', 1, 5, 3, 5),
		track('DATA_N', 'bottom', 3, 5, 3, 4),
		track('DATA_N', 'top', 3, 4, 4, 4),
	],
	vias: [
		{ net: 'DATA_N', x: 1, y: 4, drill: 0.3, diameter: 0.6 },
		{ net: 'DATA_N', x: 3, y: 4, drill: 0.3, diameter: 0.6 },
	],
};

describe('route path checks', () => {
	const pair = { name: 'Main path', legs: [{ net: 'DATA_P', from: 'J1.A', to: 'U1.1' }, { net: 'DATA_N', from: 'J1.B', to: 'U1.2' }] };

	it('measures a branched net without adding the branch to the main path, and counts layer transitions', () => {
		const checks = readPathChecks([{ ...pair, maxSkewMm: 1, maxVias: 0 }, { name: 'Probe branch', legs: [{ net: 'DATA_P', from: 'J1.A', to: 'TP1.1' }] }]);
		expect(measurePaths(board, checks)).toMatchObject([
			{ accepted: false, skewMm: 2, legs: [{ lengthMm: 4, vias: 0 }, { lengthMm: 6, vias: 2 }] },
			{ accepted: true, legs: [{ lengthMm: 3, vias: 0 }] },
		]);
	});

	it('does not jump between layers when a via is missing', () => {
		const [result] = measurePaths({ ...board, vias: board.vias.slice(1) }, [pair]);
		expect(result).toMatchObject({ accepted: false, legs: [{ lengthMm: 4 }, { issue: expect.stringContaining('No measurable') }] });
		expect(result).not.toHaveProperty('skewMm');
	});

	it('rejects a nonnumeric threshold and an ambiguous endpoint', () => {
		expect(() => readPathChecks([{ ...pair, maxVias: '0' }])).toThrow('maxVias');
		expect(measurePaths(board, [{ name: 'Bad endpoint', legs: [{ net: 'DATA_P', from: 'J1.B', to: 'U1.1' }] }]))
			.toMatchObject([{ accepted: false, legs: [{ issue: expect.stringContaining('Endpoint') }] }]);
	});
});
