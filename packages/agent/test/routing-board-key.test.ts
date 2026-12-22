import type { Board } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { routingBoardChanges, routingBoardKey } from '../src/routing-diagnostics';

function board(dx = 0, net = 'GND', clearance = 0.15) {
	return routingBoardKey({
		outline: [0, 0, 40, 30],
		copperLayers: ['top', 'bottom'],
		layerIds: { top: 1, bottom: 2 },
		rules: { clearance },
		components: [{ ref: 'C2', x: 10, y: 5, angle: 90, side: 'top', pads: [{ number: '1', net, x: 10 + dx, y: 5, width: 1, height: 1, layer: 'top' }] }],
		tracks: [],
		vias: [],
		pours: [],
	} as unknown as Board);
}

describe('布线后板子动没动过', () => {
	it('嘉立创两种读法差一两微米不算动过，挪了、换了网络、改了规则才算', () => {
		expect(routingBoardChanges(board(), board(0.0013))).toEqual([]);
		expect(routingBoardChanges(board(), board(0.05))).toEqual(['parts (1 → 1, 1 differ: C2)']);
		expect(routingBoardChanges(board(), board(0, 'VBUS'))).toEqual(['parts (1 → 1, 1 differ: C2)']);
		expect(routingBoardChanges(board(), board(0, 'GND', 0.152))).toEqual(['rules']);
	});
});
