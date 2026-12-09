import type { Board, BoardPad } from '@jlc-magpie/model';

interface Leg { net: string; from: string; to: string }
export interface PathCheck {
	name: string;
	legs: Leg[];
	maxSkewMm?: number;
	maxVias?: number;
	maxLengthMm?: number;
}

export const pathChecksSchema = {
	type: 'array',
	items: { type: 'object' },
	description: 'Named paths, each with one or two legs [{net,from,to}] using exact REF.PAD endpoints. Optional maxSkewMm (two legs), maxVias (per leg), maxLengthMm (per leg). Use separate entries for USB-C A/B orientations and signal branches. Supply limits only when justified.',
};

export function readPathChecks(input: unknown): PathCheck[] {
	if (input === undefined)
		return [];
	if (!Array.isArray(input) || !input.length || input.length > 12)
		throw new Error('Provide one to twelve named paths');
	const names = new Set<string>();
	const checks: PathCheck[] = [];
	for (const entry of input) {
		if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 96 || names.has(entry.name))
			throw new Error('Each path needs a unique, nonempty name of at most 96 characters');
		if (!Array.isArray(entry.legs) || entry.legs.length < 1 || entry.legs.length > 2)
			throw new Error(`${entry.name}: provide one or two legs`);
		const legs: Leg[] = entry.legs.map((leg: Leg) => {
			if (!leg || [leg.net, leg.from, leg.to].some(v => typeof v !== 'string' || !v.trim() || v.length > 128) || leg.from === leg.to)
				throw new Error(`${entry.name}: each leg needs a net and two distinct REF.PAD endpoints`);
			return { net: leg.net, from: leg.from, to: leg.to };
		});
		const check: PathCheck = { name: entry.name, legs };
		for (const key of ['maxSkewMm', 'maxVias', 'maxLengthMm'] as const) {
			const value = entry[key];
			if (value === undefined)
				continue;
			if (!Number.isFinite(value) || value < 0 || (key === 'maxVias' && !Number.isInteger(value)) || (key === 'maxSkewMm' && legs.length !== 2))
				throw new Error(`${entry.name}: invalid ${key}`);
			check[key] = value;
		}
		names.add(check.name);
		checks.push(check);
	}
	return checks;
}

const CONTACT = 0.003;
interface Node { x: number; y: number; layer: string }
interface Edge { to: number; length: number; vias: number }
interface PathGraph { nodes: Node[]; edges: Edge[][] }

function graphOf(board: Board, net: string): PathGraph {
	const nodes: Node[] = [];
	const edges: Edge[][] = [];
	const at = (x: number, y: number, layer: string) => {
		const found = nodes.findIndex(n => n.layer === layer && Math.hypot(n.x - x, n.y - y) <= CONTACT);
		if (found >= 0)
			return found;
		edges.push([]);
		return nodes.push({ x, y, layer }) - 1;
	};
	const link = (a: number, b: number, length: number, vias = 0) => {
		if (a === b)
			return;
		edges[a]!.push({ to: b, length, vias });
		edges[b]!.push({ to: a, length, vias });
	};
	const tracks = board.tracks.filter(t => t.net === net);
	for (const t of tracks) {
		at(t.x1, t.y1, t.layer);
		at(t.x2, t.y2, t.layer);
	}
	const plated = (x: number, y: number, via: boolean) => {
		const layers = board.copperLayers.map(layer => at(x, y, layer));
		for (const [i, a] of layers.entries()) {
			for (const b of layers.slice(i + 1))
				link(a, b, 0, Number(via));
		}
	};
	for (const via of board.vias.filter(v => v.net === net))
		plated(via.x, via.y, true);
	for (const { pads } of board.components) {
		for (const p of pads.filter(p => p.net === net)) {
			if (p.layer === 'all')
				plated(p.x, p.y, false);
			else
				at(p.x, p.y, p.layer);
		}
	}
	for (const t of tracks) {
		const dx = t.x2 - t.x1;
		const dy = t.y2 - t.y1;
		const length = Math.hypot(dx, dy);
		if (length <= CONTACT)
			continue;
		const joins: Array<{ node: number; along: number }> = [];
		for (const [node, p] of nodes.entries()) {
			if (p.layer !== t.layer)
				continue;
			const along = ((p.x - t.x1) * dx + (p.y - t.y1) * dy) / length;
			const across = Math.abs((p.x - t.x1) * dy - (p.y - t.y1) * dx) / length;
			if (along >= -CONTACT && along <= length + CONTACT && across <= CONTACT)
				joins.push({ node, along: Math.max(0, Math.min(length, along)) });
		}
		joins.sort((a, b) => a.along - b.along);
		for (let i = 1; i < joins.length; i++)
			link(joins[i - 1]!.node, joins[i]!.node, joins[i]!.along - joins[i - 1]!.along);
	}
	return { nodes, edges };
}

function measureLeg(board: Board, graph: PathGraph, leg: Leg): Leg & { lengthMm?: number; vias?: number; issue?: string } {
	const padsAt = (ref: string): BoardPad[] => board.components.flatMap(c => c.pads.filter(p => `${c.ref}.${p.number}` === ref && p.net === leg.net));
	const from = padsAt(leg.from);
	const to = padsAt(leg.to);
	if (from.length !== 1 || to.length !== 1)
		return { ...leg, issue: 'Endpoint is missing, duplicated, or assigned to another net' };
	const nodesAt = (p: BoardPad) => graph.nodes.flatMap((n, i) =>
		(p.layer === 'all' || n.layer === p.layer) && Math.hypot(n.x - p.x, n.y - p.y) <= CONTACT ? [i] : [],
	);
	const targets = new Set(nodesAt(to[0]!));
	const best = graph.nodes.map(() => ({ length: Infinity, vias: Infinity }));
	const pending = new Set(nodesAt(from[0]!));
	for (const i of pending)
		best[i] = { length: 0, vias: 0 };
	const compare = (a: typeof best[number], b: typeof best[number]) => a.length - b.length || a.vias - b.vias;
	while (pending.size) {
		let next = -1;
		for (const i of pending) {
			if (next < 0 || compare(best[i]!, best[next]!) < 0)
				next = i;
		}
		pending.delete(next);
		const current = best[next]!;
		if (targets.has(next))
			return { ...leg, lengthMm: current.length, vias: current.vias };
		for (const edge of graph.edges[next]!) {
			const candidate = { length: current.length + edge.length, vias: current.vias + edge.vias };
			if (compare(candidate, best[edge.to]!) < 0) {
				best[edge.to] = candidate;
				pending.add(edge.to);
			}
		}
	}
	return { ...leg, issue: 'No measurable centerline path (open, unsupported copper, or off-center contact)' };
}

export function measurePaths(board: Board, checks: PathCheck[]) {
	const graphs = new Map<string, PathGraph>();
	return checks.map((check) => {
		const legs = check.legs.map((leg) => {
			if (!graphs.has(leg.net))
				graphs.set(leg.net, graphOf(board, leg.net));
			return measureLeg(board, graphs.get(leg.net)!, leg);
		});
		const [a, b] = legs;
		const skewMm = a?.lengthMm !== undefined && b?.lengthMm !== undefined ? Math.abs(a.lengthMm - b.lengthMm) : undefined;
		const violations: string[] = [];
		for (const leg of legs) {
			if (leg.issue)
				violations.push(`${leg.net} ${leg.from} to ${leg.to}: ${leg.issue}`);
			if (leg.vias !== undefined && check.maxVias !== undefined && leg.vias > check.maxVias)
				violations.push(`${leg.net} exceeds maxVias`);
			if (leg.lengthMm !== undefined && check.maxLengthMm !== undefined && leg.lengthMm > check.maxLengthMm + 1e-6)
				violations.push(`${leg.net} exceeds maxLengthMm`);
		}
		if (skewMm !== undefined && check.maxSkewMm !== undefined && skewMm > check.maxSkewMm + 1e-6)
			violations.push('Pair exceeds maxSkewMm');
		return {
			name: check.name,
			legs: legs.map(leg => leg.lengthMm === undefined ? leg : { ...leg, lengthMm: Number(leg.lengthMm.toFixed(3)) }),
			...skewMm !== undefined && { skewMm: Number(skewMm.toFixed(3)) },
			accepted: !violations.length,
			violations,
		};
	});
}

export function pathRegressions(before: ReturnType<typeof measurePaths>, draft: ReturnType<typeof measurePaths>) {
	return before.flatMap((path, i) => path.legs.flatMap((leg, j) => {
		const next = draft[i]!.legs[j]!;
		if (leg.lengthMm === undefined)
			return [];
		const lengthIncreaseMm = next.lengthMm === undefined ? undefined : Number((next.lengthMm - leg.lengthMm).toFixed(3));
		const addedVias = (next.vias ?? 0) - (leg.vias ?? 0);
		if (lengthIncreaseMm !== undefined && lengthIncreaseMm <= 0.02 && addedVias <= 0)
			return [];
		return [{
			path: path.name,
			net: leg.net,
			from: leg.from,
			to: leg.to,
			beforeMm: leg.lengthMm,
			...(lengthIncreaseMm === undefined
				? { issue: next.issue }
				: { draftMm: next.lengthMm, lengthIncreaseMm, addedVias }),
		}];
	}));
}
