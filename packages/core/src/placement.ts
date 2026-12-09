import type { BoardComponent, BoardPad, Component } from '@jlc-magpie/model';
import type { Layout } from './analyses/layout';
import type { AnalysisContext } from './engine/types';
import { isSupplyPin } from './rules/util';

export interface PlacementMove {
	ref: string;
	x: number;
	y: number;
	/** 角度，逆时针为正 */
	angle: number;
	/** 为谁服务，如 U1.7 */
	serves: string;
	role: 'decoupling' | 'crystal' | 'load-cap';
	distance: number;
}

export interface SatellitePlan {
	anchor: string;
	moves: PlacementMove[];
	/** 现在的位置已经不比算出来的差，不动 */
	kept: Array<{ ref: string; distance: number }>;
	skipped: Array<{ ref: string; why: string }>;
}

export interface PlacementOptions {
	/** 器件之间留的间隙 mm */
	clearance?: number;
	caps?: string[];
}

type Box = [number, number, number, number];
interface Placed { ref: string; x: number; y: number; angle: number; pads: BoardPad[]; body: Box }

function shape(c: BoardComponent): Placed {
	return { ref: c.ref, x: c.x, y: c.y, angle: c.angle, pads: c.pads, body: c.body ?? box(c.pads) };
}

function rotate(p: Placed, delta: number, x: number, y: number): Placed {
	const r = (delta * Math.PI) / 180;
	const rawCos = Math.cos(r);
	const rawSin = Math.sin(r);
	const cos = Math.abs(rawCos) < 1e-9 ? 0 : Math.abs(rawCos - 1) < 1e-9 ? 1 : Math.abs(rawCos + 1) < 1e-9 ? -1 : rawCos;
	const sin = Math.abs(rawSin) < 1e-9 ? 0 : Math.abs(rawSin - 1) < 1e-9 ? 1 : Math.abs(rawSin + 1) < 1e-9 ? -1 : rawSin;
	const at = (px: number, py: number) => [x + (px - p.x) * cos - (py - p.y) * sin, y + (px - p.x) * sin + (py - p.y) * cos] as const;
	const corners = [
		at(p.body[0], p.body[1]),
		at(p.body[2], p.body[1]),
		at(p.body[2], p.body[3]),
		at(p.body[0], p.body[3]),
	];
	return {
		ref: p.ref,
		x,
		y,
		angle: (((p.angle + delta) % 360) + 360) % 360,
		body: [
			Math.min(...corners.map(c => c[0])),
			Math.min(...corners.map(c => c[1])),
			Math.max(...corners.map(c => c[0])),
			Math.max(...corners.map(c => c[1])),
		],
		pads: p.pads.map((pad) => {
			const dx = pad.x - p.x;
			const dy = pad.y - p.y;
			const width = Math.abs(pad.width * cos) + Math.abs(pad.height * sin);
			const height = Math.abs(pad.width * sin) + Math.abs(pad.height * cos);
			return { ...pad, x: x + dx * cos - dy * sin, y: y + dx * sin + dy * cos, width, height };
		}),
	};
}

function box(pads: BoardPad[]): Box {
	return [
		Math.min(...pads.map(p => p.x - p.width / 2)),
		Math.min(...pads.map(p => p.y - p.height / 2)),
		Math.max(...pads.map(p => p.x + p.width / 2)),
		Math.max(...pads.map(p => p.y + p.height / 2)),
	];
}

function overlaps(a: Box, b: Box, gap: number): boolean {
	const g = gap - 1e-6;
	return a[0] < b[2] + g && b[0] < a[2] + g && a[1] < b[3] + g && b[1] < a[3] + g;
}

function inside(a: Box, outline: Box | undefined): boolean {
	return !outline || (a[0] >= outline[0] && a[1] >= outline[1] && a[2] <= outline[2] && a[3] <= outline[3]);
}

/** 焊盘靠芯片哪条边：返回朝外的单位方向 */
function outward(pad: { x: number; y: number }, body: Box): [number, number] {
	const gaps: Array<[number, [number, number]]> = [
		[pad.x - body[0], [-1, 0]],
		[body[2] - pad.x, [1, 0]],
		[pad.y - body[1], [0, -1]],
		[body[3] - pad.y, [0, 1]],
	];
	return gaps.sort((a, b) => a[0] - b[0])[0]![1];
}

const deg = (v: [number, number]) => (Math.atan2(v[1], v[0]) * 180) / Math.PI;
const snap = (a: number) => Math.round(a / 90) * 90;

export function planSatellites(ctx: AnalysisContext, anchorRef: string, options: PlacementOptions = {}): SatellitePlan {
	const pcb = ctx.get('layout');
	if (!pcb)
		throw new Error('no PCB');
	const anchor = pcb.component(anchorRef);
	const part = ctx.snapshot.components.find(c => c.ref === anchorRef);
	if (!anchor || !part || !anchor.pads.length)
		throw new Error(`${anchorRef} is not on the PCB`);
	const gap = options.clearance ?? 0.25;
	const topo = ctx.get('topology');
	const body = box(anchor.pads);
	const moves: PlacementMove[] = [];
	const skipped: SatellitePlan['skipped'] = [];
	const kept: SatellitePlan['kept'] = [];
	const outline = pcb.board.outline;

	const moving = new Set<string>();
	const planned: Placed[] = [];
	const obstacles = () => pcb.board.components
		.filter(c => !moving.has(c.ref) && c.side === anchor.side && c.pads.length && inside(box(c.pads), outline))
		.map(c => c.body ?? box(c.pads))
		.concat(planned.map(p => p.body));

	const place = (sat: BoardComponent, inner: BoardPad, target: { x: number; y: number }, edge: Box, dir: [number, number], preset?: Placed, score?: (pads: BoardPad[]) => number): Placed | undefined => {
		const outer = sat.pads.find(p => p !== inner && p.number !== inner.number);
		const delta = outer && sat.pads.length === 2 ? snap(deg(dir) - deg([outer.x - inner.x, outer.y - inner.y])) : 0;
		const turned = preset ?? rotate(shape(sat), delta, sat.x, sat.y);
		const b = turned.body;
		const tInner = turned.pads.find(p => p.number === inner.number)!;
		const horizontal = dir[0] !== 0;
		const sgn = horizontal ? dir[0] : dir[1];
		const rl = (v: { x: number; y: number }) => horizontal ? [v.x, v.y] as const : [v.y, v.x] as const;
		const [lo, hi] = horizontal ? [b[0], b[2]] : [b[1], b[3]];
		const [edgeLo, edgeHi] = horizontal ? [edge[0], edge[2]] : [edge[1], edge[3]];
		const radialSize = hi - lo;
		const lateralSize = horizontal ? b[3] - b[1] : b[2] - b[0];
		const center = rl(turned);
		const start = sgn > 0 ? edgeHi + gap - (lo - center[0]) : edgeLo - gap - (hi - center[0]);
		const lateral = rl(target)[1] - (rl(tInner)[1] - center[1]);
		const others = obstacles().concat([body, anchor.body ?? body]);
		let best: Placed | undefined;
		let bestScore = Infinity;
		for (let ring = 0; ring < 4; ring++) {
			const radial = start + sgn * ring * (radialSize + gap);
			for (let k = 0; k < 9; k++) {
				const across = lateral + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (lateralSize + gap);
				const moved = horizontal ? rotate(turned, 0, radial, across) : rotate(turned, 0, across, radial);
				const mb = moved.body;
				if (inside(mb, outline) && !others.some(o => overlaps(mb, o, gap))) {
					if (!score)
						return moved;
					const cost = score(moved.pads);
					if (cost < bestScore - 1e-6) {
						best = moved;
						bestScore = cost;
					}
				}
			}
		}
		return best;
	};

	const record = (p: Placed, serves: string, role: PlacementMove['role'], from: BoardPad, to: { x: number; y: number }) => {
		planned.push(p);
		const pad = p.pads.find(q => q.number === from.number)!;
		moves.push({ ref: p.ref, x: p.x, y: p.y, angle: p.angle, serves, role, distance: Math.hypot(pad.x - to.x, pad.y - to.y) });
	};

	const supplyPads = new Map<string, BoardPad[]>();
	for (const pin of part.pins) {
		if (!pin.net || topo.isGround(pin.net) || !isSupplyPin(pin.name))
			continue;
		const pads = anchor.pads.filter(p => p.number === pin.number && p.net === pin.net);
		supplyPads.set(pin.net, [...supplyPads.get(pin.net) ?? [], ...pads]);
	}
	for (const [net, pads] of supplyPads) {
		if (!pads.length)
			continue;
		const caps = (options.caps ? topo.componentsOn(net, 'capacitor').filter(c => options.caps!.includes(c.ref) && c.pins.length === 2 && topo.isGround(topo.otherEnd(c, net)) && isCeramic(c) && !!pcb.component(c.ref)) : claim(net, anchorRef, ctx, pcb)).sort((a, b) => (a.value?.value ?? 0) - (b.value?.value ?? 0));
		const load = new Map(pads.map(p => [p, 0]));
		for (const cap of caps) {
			const sat = pcb.component(cap.ref)!;
			if (sat.side !== anchor.side) {
				skipped.push({ ref: cap.ref, why: 'on the other side' });
				continue;
			}
			const pad = [...load].sort((a, b) => a[1] - b[1] || Math.hypot(a[0].x - sat.x, a[0].y - sat.y) - Math.hypot(b[0].x - sat.x, b[0].y - sat.y))[0]![0];
			load.set(pad, load.get(pad)! + 1);
			const inner = sat.pads.find(p => p.net === net);
			if (!inner)
				continue;
			const returnNet = topo.otherEnd(cap, net);
			const returnPad = sat.pads.find(p => p.net === returnNet);
			const returns = returnPad ? anchor.pads.filter(p => p.net === returnNet) : [];
			const loopCost = (candidate: BoardPad[], supply: BoardPad) => {
				const power = candidate.find(p => p.number === inner.number)!;
				const ground = returnPad && candidate.find(p => p.number === returnPad.number);
				const supplyLength = Math.hypot(power.x - supply.x, power.y - supply.y);
				const returnLength = ground && returns.length ? Math.min(...returns.map(p => Math.hypot(ground.x - p.x, ground.y - p.y))) : 0;
				return supplyLength + returnLength;
			};
			moving.add(cap.ref);
			const placed = place(sat, inner, pad, body, outward(pad, body), undefined, returns.length ? candidate => loopCost(candidate, pad) : undefined);
			const now = Math.min(...pads.map(p => loopCost(sat.pads, p)));
			const after = placed && loopCost(placed.pads, pad);
			const crowded = obstacles().concat([body, anchor.body ?? body]).some(o => overlaps(sat.body ?? box(sat.pads), o, 0));
			if (placed && (after! < now || crowded)) {
				record(placed, `${anchorRef}.${pad.number}`, 'decoupling', inner, pad);
			}
			else {
				moving.delete(cap.ref);
				if (placed || inside(box(sat.pads), outline))
					kept.push({ ref: cap.ref, distance: Math.min(...pads.map(p => Math.hypot(inner.x - p.x, inner.y - p.y))) });
				else skipped.push({ ref: cap.ref, why: 'no free spot next to the pin' });
			}
		}
	}

	for (const x of ctx.snapshot.components.filter(c => c.kind === 'crystal' && !c.pins.some(p => isSupplyPin(p.name)))) {
		const sat = pcb.component(x.ref);
		const signal = x.pins.filter(p => p.net && !topo.isGround(p.net));
		const targets = signal.map(p => anchor.pads.find(a => a.net === p.net)).filter((p): p is BoardPad => !!p);
		if (!sat || signal.length !== 2 || targets.length !== 2)
			continue;
		if (sat.side !== anchor.side) {
			skipped.push({ ref: x.ref, why: 'on the other side' });
			continue;
		}
		const dir = outward({ x: (targets[0]!.x + targets[1]!.x) / 2, y: (targets[0]!.y + targets[1]!.y) / 2 }, body);
		const inner = sat.pads.find(p => p.net === targets[0]!.net)!;
		moving.add(x.ref);
		const lateral: [number, number] = [dir[1] === 0 ? 0 : 1, dir[0] === 0 ? 0 : 1];
		const sign = (lateral[0] ? targets[1]!.x - targets[0]!.x : targets[1]!.y - targets[0]!.y) >= 0 ? 1 : -1;
		const preset = sat.pads.length === 2 ? alignPair(shape(sat), inner.number, [lateral[0] * sign, lateral[1] * sign]) : shape(sat);
		const fixed = place(sat, inner, targets[0]!, body, dir, preset);
		if (!fixed) {
			skipped.push({ ref: x.ref, why: 'no free spot next to the clock pins' });
			continue;
		}
		record(fixed, `${anchorRef}.${targets.map(t => t.number).join('/')}`, 'crystal', inner, targets[0]!);
		const xBox = fixed.body;
		for (const t of targets) {
			const cap = topo.componentsOn(t.net!, 'capacitor').find(c => topo.isGround(topo.otherEnd(c, t.net!)));
			const capPcb = cap && pcb.component(cap.ref);
			const xPad = fixed.pads.find(p => p.net === t.net);
			const capInner = capPcb?.pads.find(p => p.net === t.net);
			if (!capPcb || !xPad || !capInner || capPcb.side !== anchor.side)
				continue;
			moving.add(capPcb.ref);
			const placed = place(capPcb, capInner, xPad, xBox, dir);
			if (placed)
				record(placed, `${x.ref}.${xPad.number}`, 'load-cap', capInner, xPad);
			else skipped.push({ ref: capPcb.ref, why: 'no free spot next to the crystal' });
		}
	}
	return { anchor: anchorRef, moves, kept, skipped };
}

function alignPair(p: Placed, pin: string, dir: [number, number]): Placed {
	const a = p.pads.find(q => q.number === pin)!;
	const b = p.pads.find(q => q !== a)!;
	const delta = snap(deg(dir) - deg([b.x - a.x, b.y - a.y]));
	return rotate(p, delta, p.x, p.y);
}

function claim(net: string, anchorRef: string, ctx: AnalysisContext, pcb: Layout): Component[] {
	const topo = ctx.get('topology');
	const ics = topo.componentsOn(net, 'ic').map(c => pcb.component(c.ref)).filter((c): c is BoardComponent => !!c);
	const nearest = (x: number, y: number) => ics
		.map(ic => ({ ref: ic.ref, d: Math.min(...ic.pads.filter(p => p.net === net).map(p => Math.hypot(p.x - x, p.y - y))) }))
		.sort((a, b) => a.d - b.d)[0]
		?.ref;
	return topo.componentsOn(net, 'capacitor').filter((c) => {
		const sat = pcb.component(c.ref);
		return !!sat && c.pins.length === 2 && topo.isGround(topo.otherEnd(c, net)) && isCeramic(c) && nearest(sat.x, sat.y) === anchorRef;
	});
}

function isCeramic(c: Component): boolean {
	const text = `${c.params['Temperature Coefficient'] ?? ''} ${c.description ?? ''} ${c.footprint ?? ''}`;
	return !/electrolytic|铝电解|钽|tantal|CASE-[A-E]|^CAP-TH/i.test(text);
}
