import type { Pt } from '@jlc-magpie/bricks';
import { expect, it } from 'vitest';
import { packScene } from '../src';

it('印在板面上的字留在板子上，悬在空中又没有主的三角形不要', async () => {
	const outline: Pt[] = [[0, 0], [20, 0], [20, 20], [0, 20]];
	const triangle = (x: number, y: number, z: number) => [x, y, z, x + 1, y, z, x, y + 1, z];
	const pos = new Float32Array([...triangle(1, 1, 0), ...triangle(1, 1, -1.6), ...triangle(10, 10, 0.05), ...triangle(10, 10, -1.65), ...triangle(15, 15, 5), ...triangle(40, 40, 0.05)]);
	const scene = await packScene({ pos, tris: Uint32Array.from({ length: 18 }, (_, i) => i), color: new Float32Array(18).fill(1), boardTri: new Uint8Array([1, 1, 0, 0, 0, 0]), outline, parts: [{ ref: 'U1', box: [2, 15, 5, 18] }], keep: [] });
	expect(scene.indices / 3).toBe(4);
	expect(scene.groups[0]!.box.map(v => Number(v.toFixed(2)))).toEqual([1, 1, -1.65, 11, 11, 0.05]);
});
