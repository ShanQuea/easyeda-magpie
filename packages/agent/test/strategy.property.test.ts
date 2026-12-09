import type { Board, BoardComponent, Track } from '@jlc-magpie/model';
import type { RouteStrategy } from '@jlc-magpie/router/post';
import type { Rand } from '../../core/test/random';
import { bodyOf } from '@jlc-magpie/core';
import { describe, expect, it } from 'vitest';
import { forAll } from '../../core/test/random';
import { placeAt, placementOverlaps } from '../src/board-view';
import { routingStats, toBoard } from '../src/strategy';

type Box = [number, number, number, number];

function board(r: Rand, size: number): Board {
	const [ox, oy] = [r.snap(-100, 100, 0.5), r.snap(-100, 100, 0.5)];
	const [w, h] = [r.snap(10, 60, 0.5), r.snap(10, 60, 0.5)];
	const components: BoardComponent[] = Array.from({ length: 1 + size }, (_, i) => {
		const x = ox + r.snap(-5, w + 5, 0.1);
		const y = oy + r.snap(-5, h + 5, 0.1);
		const pads = Array.from({ length: r.int(1, 4) }, (_, k) => ({ number: String(k + 1), x: x + r.snap(-2, 2, 0.1), y: y + r.snap(-2, 2, 0.1), width: 0.8, height: 0.8, layer: r.pick(['top', 'top', 'all'] as const), net: r.pick(['A', 'B']) }));
		return { ref: `P${i + 1}`, x, y, angle: r.pick([0, 90, 180, 270]), side: r.pick(['top', 'top', 'bottom'] as const), pads, ...r.bool(0.4) && { body: [x - 1.5, y - 1, x + 1.5, y + 1] as Box } };
	});
	return { outline: [ox, oy, ox + w, oy + h], copperLayers: ['top', 'bottom'], copperThickness: {}, components, tracks: [], vias: [], pours: [] };
}

function strategy(r: Rand): RouteStrategy {
	return {
		...r.bool() && { directions: { top: 'horizontal', bottom: 'vertical' } },
		...r.bool() && { nets: { A: { ...r.bool() && { layers: ['top'] }, ...r.bool() && { maxVias: r.int(0, 3) }, ...r.bool() && { waypoints: [[r.snap(0, 30, 0.1), r.snap(0, 30, 0.1)]] as Array<[number, number]> } } } },
		...r.bool() && { keepouts: [{ box: [r.snap(0, 10, 0.1), r.snap(0, 10, 0.1), r.snap(11, 20, 0.1), r.snap(11, 20, 0.1)] as Box, ...r.bool() && { nets: ['B'] } }] },
		...r.bool() && { order: ['B', 'A'] },
	};
}

describe('性质：策略坐标换算 toBoard', () => {
	it('板框在原点或没有板框时原样返回；不改输入', () => {
		forAll((r, size) => ({ s: strategy(r), b: board(r, size) }), ({ s, b }) => {
			const copy = structuredClone(s);
			expect(toBoard(s, { ...b, outline: [0, 0, 10, 10] })).toEqual(s);
			expect(toBoard(s, { ...b, outline: undefined })).toEqual(s);
			toBoard(s, b);
			expect(s).toEqual(copy);
		}, { cases: 150, seed: 901 });
	});

	it('换过去再按板框原点减回来就是原来的；只动途经点和禁布框', () => {
		forAll((r, size) => ({ s: strategy(r), b: board(r, size) }), ({ s, b }) => {
			const [ox, oy] = b.outline!;
			const out = toBoard(s, b);
			expect(out.directions).toEqual(s.directions);
			expect(out.order).toEqual(s.order);
			for (const [net, rule] of Object.entries(s.nets ?? {})) {
				const got = out.nets![net]!;
				expect({ ...got, waypoints: undefined }).toEqual({ ...rule, waypoints: undefined });
				for (const [i, [x, y]] of (rule.waypoints ?? []).entries()) {
					expect(got.waypoints![i]![0] - ox).toBeCloseTo(x, 9);
					expect(got.waypoints![i]![1] - oy).toBeCloseTo(y, 9);
				}
			}
			for (const [i, k] of (s.keepouts ?? []).entries()) {
				const box = out.keepouts![i]!.box;
				expect([box[0] - ox, box[1] - oy, box[2] - ox, box[3] - oy].map((v, j) => Math.abs(v - k.box[j]!) < 1e-9)).toEqual([true, true, true, true]);
				expect(out.keepouts![i]!.nets).toEqual(k.nets);
			}
		}, { cases: 150, seed: 902 });
	});
});

describe('性质：按板框坐标摆件 placeAt', () => {
	const request = (r: Rand, b: Board) => {
		const refs = r.shuffle(b.components.map(c => c.ref)).slice(0, r.int(1, b.components.length));
		const [ox, oy, x2, y2] = b.outline!;
		return refs.map(ref => ({ ref, x: r.snap(-3, x2 - ox + 3, 0.1), y: r.snap(-3, y2 - oy + 3, 0.1), ...r.bool() && { angle: r.pick([0, 90, 180, 270, 450, -90, 45]) }, ...r.bool(0.2) && { side: r.pick(['top', 'bottom'] as const) } }));
	};

	it('本体中心落在板框原点加 (x, y)；角度规范到 [0, 360)；没点名的件不动', () => {
		forAll((r, size) => {
			const b = board(r, size);
			return { b, req: request(r, b) };
		}, ({ b, req }) => {
			const { moves, board: after } = placeAt(b, req);
			const [ox, oy] = b.outline!;
			for (const q of req) {
				const c = after.components.find(c => c.ref === q.ref)!;
				const body = bodyOf(c);
				expect((body[0] + body[2]) / 2 - ox, `${q.ref} 中心 x`).toBeCloseTo(q.x, 6);
				expect((body[1] + body[3]) / 2 - oy, `${q.ref} 中心 y`).toBeCloseTo(q.y, 6);
				const m = moves.find(m => m.ref === q.ref)!;
				expect(m.angle).toBeGreaterThanOrEqual(0);
				expect(m.angle).toBeLessThan(360);
				if (q.angle !== undefined)
					expect(((m.angle - q.angle) % 360 + 360) % 360).toBeCloseTo(0, 9);
			}
			const named = new Set(req.map(q => q.ref));
			for (const c of b.components.filter(c => !named.has(c.ref)))
				expect(after.components.find(x => x.ref === c.ref)).toEqual(c);
		}, { cases: 200, seed: 903 });
	});

	it('出框的报出来、没出框的不报；压件只报和挪过的件有关的，且确实压着', () => {
		forAll((r, size) => {
			const b = board(r, size);
			return { b, req: request(r, b) };
		}, ({ b, req }) => {
			const { outside, clashes, board: after } = placeAt(b, req);
			const o = b.outline!;
			const named = new Set(req.map(q => q.ref));
			for (const c of after.components.filter(c => named.has(c.ref))) {
				const x = bodyOf(c);
				const out = x[0] < o[0] - 1e-6 || x[1] < o[1] - 1e-6 || x[2] > o[2] + 1e-6 || x[3] > o[3] + 1e-6;
				expect(outside.includes(c.ref), `${c.ref} 出框报得不对`).toBe(out);
			}
			for (const pair of clashes) {
				const [a, c] = pair.split('/');
				expect(named.has(a!) || named.has(c!)).toBe(true);
			}
			const all = placementOverlaps(after).filter(p => p.split('/').some(ref => named.has(ref)));
			expect(new Set(clashes.map(p => p.split('/').sort().join('/')))).toEqual(new Set(all.map(p => p.split('/').sort().join('/'))));
		}, { cases: 200, seed: 904 });
	});
});

describe('性质：布线验收 routingStats 的禁布区检查', () => {
	const track = (x1: number, y1: number, x2: number, y2: number): Track => ({ net: 'A', layer: 'top', x1, y1, x2, y2, width: 0.2 });
	const flat: Board = { outline: [0, 0, 40, 40], copperLayers: ['top', 'bottom'], copperThickness: {}, components: [], tracks: [], vias: [], pours: [] };
	const reported = (t: Track, box: Box) => !!routingStats(flat, { tracks: [t], vias: [] }, { keepouts: [{ box }] }, []).strategyNotKept;

	it('端点或中点落在禁布框里的线一定报（b538ed5 禁布区）', () => {
		forAll((r) => {
			const box: Box = [r.snap(5, 15, 0.1), r.snap(5, 15, 0.1), r.snap(20, 30, 0.1), r.snap(20, 30, 0.1)];
			const inside: [number, number] = [r.float(box[0] + 0.01, box[2] - 0.01), r.float(box[1] + 0.01, box[3] - 0.01)];
			const far: [number, number] = [r.snap(0, 40, 0.1), r.snap(0, 40, 0.1)];
			return { box, t: r.bool() ? track(...inside, ...far) : track(...far, ...inside) };
		}, ({ box, t }) => {
			expect(reported(t, box)).toBe(true);
		}, { cases: 200, seed: 905 });
	});

	it('穿过禁布框的线都报出来（反例：两头和中点都在框外的长线漏报）', () => {
		forAll((r) => {
			const box: Box = [r.snap(5, 30, 0.1), r.snap(5, 30, 0.1), 0, 0];
			box[2] = box[0] + r.snap(0.5, 5, 0.1);
			box[3] = box[1] + r.snap(0.5, 5, 0.1);
			// 一条水平线从框的中线穿过去
			const y = (box[1] + box[3]) / 2;
			return { box, t: track(r.snap(0, box[0] - 0.1, 0.1), y, r.snap(box[2] + 0.1, 40, 0.1), y) };
		}, ({ box, t }) => {
			expect(reported(t, box), `${JSON.stringify(t)} 穿过 ${JSON.stringify(box)}`).toBe(true);
		}, { cases: 200, seed: 906 });
	});

	it('最小反例：(0,5)→(10,5) 横穿禁布框 [6,4,7,6]，没报', () => {
		expect(reported(track(0, 5, 10, 5), [6, 4, 7, 6])).toBe(true);
	});
});
