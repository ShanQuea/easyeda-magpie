import type { Snapshot } from '@jlc-magpie/model';
import { expect, it } from 'vitest';
import { boardView } from '../src/server/board-data';

it('四层板中间那层的线单独标出来，不混进正面', () => {
	const line = (layer: string) => ({ layer, x1: 10, y1: 10, x2: 20, y2: 10, width: 0.2, net: 'A' });
	const view = boardView({ schemaVersion: 1, components: [], board: { outline: [0, 0, 30, 30], components: [], vias: [], tracks: ['top', 'bottom', 'inner2'].map(line) } } as unknown as Snapshot);
	expect(view.tracks.map(t => t[5])).toEqual([0, 1, 2]);
});
