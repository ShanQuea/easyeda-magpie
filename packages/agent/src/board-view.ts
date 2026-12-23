import type { Board, BoardComponent, Component, Track, Via } from '@jlc-magpie/model';
import type { RouteStrategy } from '@jlc-magpie/router/post';
import { bodyOf, withMoves } from '@jlc-magpie/core';

type Box = [number, number, number, number];
const mm = (v: number) => Number(v.toFixed(2));
const mid = (b: Box) => ({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 });
const area = (b: Box) => (b[2] - b[0]) * (b[3] - b[1]);
export const overlap = (a: Box, b: Box) => a[0] < b[2] - 1e-6 && b[0] < a[2] - 1e-6 && a[1] < b[3] - 1e-6 && b[1] < a[3] - 1e-6;

interface RatsnestEdge { net: string; a: { x: number; y: number; at: string }; b: { x: number; y: number; at: string }; length: number }

export function ratsnest(board: Board, isGround: (net: string) => boolean, skip?: (net: string) => boolean): RatsnestEdge[] {
	const byNet = new Map<string, Array<{ x: number; y: number; at: string }>>();
	for (const c of board.components) {
		for (const p of c.pads) {
			if (p.net && !isGround(p.net) && !skip?.(p.net))
				byNet.set(p.net, [...byNet.get(p.net) ?? [], { x: p.x, y: p.y, at: `${c.ref}.${p.number}` }]);
		}
	}
	const edges: RatsnestEdge[] = [];
	for (const [net, pts] of byNet) {
		const tree = pts.slice(0, 1);
		const rest = pts.slice(1);
		while (rest.length) {
			let best = { a: tree[0]!, j: 0, d: Infinity };
			for (const a of tree) {
				for (const [j, q] of rest.entries()) {
					const d = Math.hypot(a.x - q.x, a.y - q.y);
					if (d < best.d)
						best = { a, j, d };
				}
			}
			const q = rest.splice(best.j, 1)[0]!;
			tree.push(q);
			if (best.d > 1e-6)
				edges.push({ net, a: best.a, b: q, length: best.d });
		}
	}
	return edges;
}

function crosses(p: RatsnestEdge, q: RatsnestEdge): boolean {
	const side = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
	const d1 = side(p.a, p.b, q.a);
	const d2 = side(p.a, p.b, q.b);
	const d3 = side(q.a, q.b, p.a);
	const d4 = side(q.a, q.b, p.b);
	return d1 * d2 < -1e-9 && d3 * d4 < -1e-9;
}

export function ratsnestQuality(board: Board, isGround: (net: string) => boolean) {
	const [ox, oy] = board.outline ?? [0, 0];
	const edges = ratsnest(board, isGround);
	const crossings: Array<{ nets: string; x: number; y: number }> = [];
	for (const [i, p] of edges.entries()) {
		for (const q of edges.slice(i + 1)) {
			if (p.net !== q.net && crosses(p, q))
				crossings.push({ nets: [p.net, q.net].sort().join(' × '), x: (p.a.x + p.b.x + q.a.x + q.b.x) / 4, y: (p.a.y + p.b.y + q.a.y + q.b.y) / 4 });
		}
	}
	const longest = [...edges].sort((a, b) => b.length - a.length).slice(0, 5);
	return {
		ratsnestMm: mm(edges.reduce((s, e) => s + e.length, 0)),
		crossings: crossings.length,
		...crossings.length > 0 && { crossingSamples: crossings.slice(0, 8).map(c => `${c.nets} near (${mm(c.x - ox)}, ${mm(c.y - oy)})`) },
		...longest.length > 0 && { longestConnections: longest.map(e => `${e.net} ${e.a.at}→${e.b.at} ${mm(e.length)}mm`) },
	};
}

export function qualityChange(before: Board, after: Board, isGround: (net: string) => boolean) {
	const a = ratsnestQuality(before, isGround);
	const b = ratsnestQuality(after, isGround);
	return {
		ratsnestMm: `${a.ratsnestMm} -> ${b.ratsnestMm}`,
		crossings: `${a.crossings} -> ${b.crossings}`,
		...b.crossingSamples && { crossingSamples: b.crossingSamples },
		...b.longestConnections && { longestConnections: b.longestConnections },
		note: 'Straight-line ratsnest, ground excluded. A design signal, not a verdict: a short hot loop or a crystal right at its pins matters more than a few mm of total length.',
	};
}

const SYMBOLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const RANK: Record<string, number> = { ic: 0, connector: 1, crystal: 2, switch: 3, led: 4 };

export function describeBoard(board: Board, components: Component[], options: { refs?: string[]; columns?: number } = {}) {
	const o = board.outline;
	if (!o)
		throw new Error('The PCB has no outline yet: set_board_outline first');
	const info = new Map(components.map(c => [c.ref, c]));
	const at = (x: number, y: number) => `(${mm(x - o[0])}, ${mm(y - o[1])})`;
	const parts = board.components.filter(c => c.pads.length);
	const shown = options.refs?.length ? parts.filter(c => options.refs!.includes(c.ref)) : parts;
	const list = shown.map((c) => {
		const b = bodyOf(c);
		const m = mid(b);
		const k = info.get(c.ref);
		return `${c.ref} ${k?.kind ?? '?'} ${at(m.x, m.y)} ${c.angle}° ${mm(b[2] - b[0])}×${mm(b[3] - b[1])}${c.side === 'bottom' ? ' bottom' : ''}`;
	});
	const pins = Object.fromEntries(shown.filter(c => c.pads.length > 2).map(c => [c.ref, pinSides(c, info.get(c.ref))]));
	return {
		coordinates: 'mm from the bottom-left corner of the board outline, x to the right, y up; positions are part body centres, angle counter-clockwise. place_parts uses the same.',
		board: `${mm(o[2] - o[0])} × ${mm(o[3] - o[1])}`,
		parts: list,
		pinSides: pins,
		...!options.refs?.length && map(board, parts, info, options.columns ?? 48),
	};
}

function pinSides(c: BoardComponent, k: Component | undefined): Record<string, string> {
	const b = bodyOf(c);
	const m = mid(b);
	const hw = Math.max((b[2] - b[0]) / 2, 1e-6);
	const hh = Math.max((b[3] - b[1]) / 2, 1e-6);
	const names = new Map(k?.pins.map(p => [p.number, p.name]));
	const sides: Record<string, string[]> = {};
	for (const p of c.pads) {
		if (!p.net)
			continue;
		const dx = (p.x - m.x) / hw;
		const dy = (p.y - m.y) / hh;
		// 本体中间的（散热焊盘）单算
		const side = Math.max(Math.abs(dx), Math.abs(dy)) < 0.5 ? 'center' : Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'bottom' : 'top');
		const name = names.get(p.number);
		(sides[side] ??= []).push(`${p.number}${name && name !== p.number ? ` ${name}` : ''}${name !== p.net ? `=${p.net}` : ''}`);
	}
	return Object.fromEntries(Object.entries(sides).map(([s, l]) => [s, l.join(', ')]));
}

function map(board: Board, parts: BoardComponent[], info: Map<string, Component>, columns: number) {
	const o = board.outline!;
	const cell = Math.max(o[2] - o[0], o[3] - o[1]) / columns;
	const cols = Math.ceil((o[2] - o[0]) / cell);
	const rows = Math.ceil((o[3] - o[1]) / cell);
	const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => '.'));
	const order = [...parts].sort((a, b) => (RANK[info.get(a.ref)?.kind ?? ''] ?? 9) - (RANK[info.get(b.ref)?.kind ?? ''] ?? 9) || area(bodyOf(b)) - area(bodyOf(a)));
	const legend: string[] = [];
	// 小件后画，叠在大件上也看得见
	for (const [i, c] of [...order].reverse().entries()) {
		const symbol = SYMBOLS[order.length - 1 - i] ?? '+';
		const b = bodyOf(c);
		const [c0, c1] = [Math.floor((b[0] - o[0]) / cell), Math.ceil((b[2] - o[0]) / cell) - 1];
		const [r0, r1] = [Math.floor((o[3] - b[3]) / cell), Math.ceil((o[3] - b[1]) / cell) - 1];
		for (let r = Math.max(0, r0); r <= Math.min(rows - 1, Math.max(r0, r1)); r++) {
			for (let col = Math.max(0, c0); col <= Math.min(cols - 1, Math.max(c0, c1)); col++)
				grid[r]![col] = symbol;
		}
	}
	for (const [i, c] of order.entries())
		legend.push(`${SYMBOLS[i] ?? '+'}=${c.ref}`);
	return { map: { cell: `${mm(cell)}mm`, rows: grid.map(r => r.join('')), legend: legend.join(' ') } };
}

export function brokenNets(before: Board, refs: string[]): string[] {
	const moved = new Set(refs);
	const poured = new Set(before.pours.map(p => p.net).filter(Boolean));
	const routed = new Set([...before.tracks, ...before.vias].map(t => t.net).filter(Boolean));
	const nets = new Set<string>();
	for (const c of before.components.filter(c => moved.has(c.ref))) {
		for (const p of c.pads) {
			if (p.net && routed.has(p.net) && !poured.has(p.net))
				nets.add(p.net);
		}
	}
	return [...nets].sort();
}

const REROUTE = 'Tracks of these nets no longer reach the moved pads: route_board with reroute set to them (and apply_routing) before DRC.';

/** 挪件工具结果里带上要重布的网络 */
export function rerouteHint(before: Board | undefined, refs: string[]): { rerouteNets?: string[]; reroute?: string } {
	const nets = before ? brokenNets(before, refs) : [];
	return nets.length ? { rerouteNets: nets, reroute: REROUTE } : {};
}

export interface PlaceRequest { ref: string; x: number; y: number; angle?: number; side?: BoardComponent['side'] }

export function placementOverlaps(board: Board, moved?: ReadonlySet<string>): string[] {
	const parts = board.components.filter(c => c.pads.length || c.body).map(c => ({
		ref: c.ref,
		side: c.side,
		box: bodyOf(c),
		through: c.pads.some(p => p.layer === 'all'),
	}));
	const clashes: string[] = [];
	for (const [i, a] of parts.entries()) {
		for (const b of parts.slice(i + 1)) {
			if (moved && !moved.has(a.ref) && !moved.has(b.ref))
				continue;
			if ((a.side === b.side || a.through || b.through) && overlap(a.box, b.box))
				clashes.push(moved?.has(b.ref) && !moved.has(a.ref) ? `${b.ref}/${a.ref}` : `${a.ref}/${b.ref}`);
		}
	}
	return clashes;
}

function inPolygon(x: number, y: number, poly: Array<[number, number]>): boolean {
	let inside = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [xi, yi] = poly[i]!;
		const [xj, yj] = poly[j]!;
		if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi)
			inside = !inside;
	}
	return inside;
}

export function shapedOutline(board: Board): Array<[number, number]> | undefined {
	const shape = board.outlineShape;
	const o = board.outline;
	if (!shape || shape.length < 4 || !o)
		return undefined;
	let twice = 0;
	shape.forEach(([x1, y1], i) => {
		const [x2, y2] = shape[(i + 1) % shape.length]!;
		twice += x1 * y2 - x2 * y1;
	});
	return Math.abs(twice) / 2 < 0.98 * (o[2] - o[0]) * (o[3] - o[1]) ? shape : undefined;
}

function boxInShape([x0, y0, x1, y1]: Box, shape: Array<[number, number]>): boolean {
	const e = 0.01;
	const samples: Array<[number, number]> = [[x0 + e, y0 + e], [x1 - e, y0 + e], [x1 - e, y1 - e], [x0 + e, y1 - e], [(x0 + x1) / 2, y0 + e], [(x0 + x1) / 2, y1 - e], [x0 + e, (y0 + y1) / 2], [x1 - e, (y0 + y1) / 2]];
	return samples.every(([x, y]) => inPolygon(x, y, shape)) && !shape.some(([x, y]) => x > x0 + e && x < x1 - e && y > y0 + e && y < y1 - e);
}

export function placeAt(board: Board, requests: PlaceRequest[]) {
	const o = board.outline;
	if (!o)
		throw new Error('The PCB has no outline yet: set_board_outline first');
	if (new Set(requests.map(request => request.ref)).size !== requests.length)
		throw new Error('Each part may appear only once in a placement request');
	const byRef = new Map(board.components.map(c => [c.ref, c]));
	const unknown = requests.filter(r => !byRef.has(r.ref)).map(r => r.ref);
	if (unknown.length)
		throw new Error(`Not on the PCB: ${unknown.join(', ')}`);
	const moves = requests.map((r) => {
		const c = byRef.get(r.ref)!;
		if (r.angle !== undefined && !Number.isFinite(r.angle))
			throw new Error(`${r.ref}: angle must be a finite number in degrees`);
		const angle = (((r.angle ?? c.angle) % 360) + 360) % 360;
		if (r.side !== undefined && r.side !== 'top' && r.side !== 'bottom')
			throw new Error(`${r.ref}: side must be top or bottom`);
		if (r.side && r.side !== c.side && !c.pads.length)
			throw new Error(`${r.ref}: footprint geometry is unavailable for checking a side change`);
		const turned = withMoves(board, [{ ref: c.ref, x: c.x, y: c.y, angle, side: r.side }]).components.find(x => x.ref === c.ref)!;
		const m = mid(bodyOf(turned));
		return { ref: c.ref, x: c.x + (o[0] + r.x - m.x), y: c.y + (o[1] + r.y - m.y), angle, ...r.side && { side: r.side } };
	});
	const after = withMoves(board, moves);
	const moved = new Set(moves.map(m => m.ref));
	const outside: string[] = [];
	const shape = shapedOutline(board);
	for (const a of after.components) {
		if (!moved.has(a.ref))
			continue;
		const ba = bodyOf(a);
		if (ba[0] < o[0] - 1e-6 || ba[1] < o[1] - 1e-6 || ba[2] > o[2] + 1e-6 || ba[3] > o[3] + 1e-6 || (shape && !boxInShape(ba, shape)))
			outside.push(a.ref);
	}
	return { moves, clashes: placementOverlaps(after, moved), outside, board: after };
}

export function layoutSvg(board: Board, isGround: (net: string) => boolean, size = 1024, routing?: { tracks: Track[]; vias: Via[]; strategy?: RouteStrategy; keptTracks?: Track[]; open?: string[]; pinches?: Track[] }): { svg: string; width: number; height: number } {
	const o = board.outline;
	if (!o)
		throw new Error('The PCB has no outline yet: set_board_outline first');
	const parts = board.components.filter(c => c.pads.length);
	const view = parts.map(bodyOf).reduce<Box>((v, b) => [Math.min(v[0], b[0]), Math.min(v[1], b[1]), Math.max(v[2], b[2]), Math.max(v[3], b[3])], o);
	const margin = 36;
	const scale = (size - 2 * margin) / Math.max(view[2] - view[0], view[3] - view[1]);
	const width = Math.ceil((view[2] - view[0]) * scale + 2 * margin);
	const height = Math.ceil((view[3] - view[1]) * scale + 2 * margin);
	const X = (x: number) => ((x - view[0]) * scale + margin).toFixed(1);
	const Y = (y: number) => ((view[3] - y) * scale + margin).toFixed(1);
	const rect = (b: Box, attrs: string) => `<rect x="${X(b[0])}" y="${Y(b[3])}" width="${Math.max(1, (b[2] - b[0]) * scale).toFixed(1)}" height="${Math.max(1, (b[3] - b[1]) * scale).toFixed(1)}" ${attrs}/>`;
	const shape = shapedOutline(board);
	const out: string[] = [shape
		? `<path d="M${shape.map(([x, y]) => `${X(x)},${Y(y)}`).join('L')}Z" fill="#12361c" stroke="#c6f" stroke-width="2"/>`
		: rect(o, 'fill="#12361c" stroke="#c6f" stroke-width="2"')];

	const span = Math.max(o[2] - o[0], o[3] - o[1]);
	const raw = span / 10;
	const pow = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 5, 10].map(k => k * pow).find(s => s >= raw)!;
	for (let v = 0; v <= o[2] - o[0] + 1e-6; v += step) {
		out.push(`<line x1="${X(o[0] + v)}" y1="${Y(o[1])}" x2="${X(o[0] + v)}" y2="${Y(view[1]) + 0}" stroke="#666"/>`);
		out.push(`<text x="${X(o[0] + v)}" y="${(Number(Y(view[1])) + 16).toFixed(1)}" fill="#aaa" font-size="12" text-anchor="middle">${mm(v)}</text>`);
	}
	for (let v = 0; v <= o[3] - o[1] + 1e-6; v += step) {
		out.push(`<line x1="${X(view[0])}" y1="${Y(o[1] + v)}" x2="${X(o[0])}" y2="${Y(o[1] + v)}" stroke="#666"/>`);
		out.push(`<text x="${(Number(X(view[0])) - 4).toFixed(1)}" y="${(Number(Y(o[1] + v)) + 4).toFixed(1)}" fill="#aaa" font-size="12" text-anchor="end">${mm(v)}</text>`);
	}

	// 走线画在器件下面，焊盘盖在线头上
	const routedNets = new Set(routing?.tracks.map(t => t.net));
	const openNets = new Set(routing?.open);
	const keptTracks = new Set(routing?.keptTracks);
	if (routing) {
		const bottom = board.copperLayers.length > 1 ? board.copperLayers.at(-1) : undefined;
		for (const t of [...routing.tracks].sort((a, b) => Number(a.layer !== bottom) - Number(b.layer !== bottom)))
			out.push(`<line x1="${X(t.x1)}" y1="${Y(t.y1)}" x2="${X(t.x2)}" y2="${Y(t.y2)}" stroke="${t.layer === bottom ? '#39f' : '#f53'}" stroke-width="${Math.max(1, t.width * scale).toFixed(1)}" stroke-linecap="round" opacity="${keptTracks.has(t) ? 0.4 : 0.9}"/>`);
		for (const t of routing.pinches ?? [])
			out.push(`<line x1="${X(t.x1)}" y1="${Y(t.y1)}" x2="${X(t.x2)}" y2="${Y(t.y2)}" stroke="#ff8" stroke-width="3" stroke-dasharray="3 2"/>`);
		for (const v of routing.vias)
			out.push(`<circle cx="${X(v.x)}" cy="${Y(v.y)}" r="${Math.max(2, (v.diameter / 2) * scale).toFixed(1)}" fill="#ccc" stroke="#333"/>`);
		for (const k of routing.strategy?.keepouts ?? [])
			out.push(rect(k.box, 'fill="#f0f" fill-opacity="0.12" stroke="#f0f" stroke-dasharray="6 4"'));
		for (const rule of Object.values(routing.strategy?.nets ?? {})) {
			for (const [x, y] of rule.waypoints ?? [])
				out.push(`<path d="M${X(x)} ${(Number(Y(y)) - 6).toFixed(1)}l6 6l-6 6l-6 -6z" fill="none" stroke="#0f0" stroke-width="2"/>`);
		}
	}

	for (const e of ratsnest({ ...board, components: parts }, isGround, net => !openNets.has(net) && routedNets.has(net)))
		out.push(`<line x1="${X(e.a.x)}" y1="${Y(e.a.y)}" x2="${X(e.b.x)}" y2="${Y(e.b.y)}" ${openNets.has(e.net) ? 'stroke="#fb5" stroke-dasharray="4 4"' : 'stroke="#6af"'} stroke-width="1" opacity="0.75"/>`);

	for (const c of parts) {
		const b = bodyOf(c);
		const bottom = c.side === 'bottom';
		out.push(rect(b, `fill="none" stroke="${bottom ? '#999' : '#fd4'}" stroke-width="1.5"`));
		for (const p of c.pads) {
			out.push(rect([p.x - p.width / 2, p.y - p.height / 2, p.x + p.width / 2, p.y + p.height / 2], `fill="${routing ? '#c93' : bottom ? '#47c' : '#d44'}" opacity="0.85"`));
			if (p.net && openNets.has(p.net))
				out.push(`<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="${(Math.max(p.width, p.height) * scale / 2 + 3).toFixed(1)}" fill="none" stroke="#fb5" stroke-width="2"/>`);
		}
		// 1 脚画个白点，看得出芯片朝向
		const one = c.pads.length > 2 && c.pads.find(p => p.number === '1');
		if (one)
			out.push(`<circle cx="${X(one.x)}" cy="${Y(one.y)}" r="3" fill="#fff"/>`);
		const m = mid(b);
		const font = Math.max(9, Math.min(16, Math.min(b[2] - b[0], b[3] - b[1]) * scale * 0.6));
		out.push(`<text x="${X(m.x)}" y="${(Number(Y(m.y)) + font / 3).toFixed(1)}" fill="#fff" font-size="${font.toFixed(0)}" font-weight="bold" text-anchor="middle" stroke="#000" stroke-width="2.5" paint-order="stroke">${c.ref.replace(/[<>&"]/g, '')}</text>`);
	}
	return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Arial, sans-serif"><rect width="100%" height="100%" fill="#111"/>${out.join('')}</svg>`, width, height };
}
