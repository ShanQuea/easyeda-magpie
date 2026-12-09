import type { Board, BoardComponent } from '@jlc-magpie/model';
import type { PlaceRequest } from './board-view';
import type { Tool } from './tools';
import { bodyOf, turnHints, withMoves } from '@jlc-magpie/core';
import { applyPlacement } from './layout-tools';

type Box = [number, number, number, number];
type Side = 'left' | 'right' | 'bottom' | 'top';
type Direction = 'right' | 'left' | 'up' | 'down';

const DEFAULT_CLEARANCE = 0.1524;

function padsBox(c: BoardComponent): Box {
	return [
		Math.min(...c.pads.map(p => p.x - p.width / 2)),
		Math.min(...c.pads.map(p => p.y - p.height / 2)),
		Math.max(...c.pads.map(p => p.x + p.width / 2)),
		Math.max(...c.pads.map(p => p.y + p.height / 2)),
	];
}

/** 本体和焊盘合起来占的地方 */
function extent(c: BoardComponent): Box {
	const b = bodyOf(c);
	if (!c.pads.length)
		return b;
	const p = padsBox(c);
	return [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[2]), Math.max(b[3], p[3])];
}

/** 原地转到 angle 后的样子 */
function turned(board: Board, c: BoardComponent, angle: number): BoardComponent {
	return withMoves(board, [{ ref: c.ref, x: c.x, y: c.y, angle }]).components.find(x => x.ref === c.ref)!;
}

function part(board: Board, ref: string): BoardComponent {
	const c = board.components.find(x => x.ref === ref);
	if (!c)
		throw new Error(`Not on the PCB: ${ref}`);
	return c;
}

function angleOf(v: unknown, fallback: number): number {
	if (v === undefined)
		return fallback;
	const a = Number(v);
	if (!Number.isFinite(a) || a % 90)
		throw new Error('angle must be a multiple of 90');
	return ((a % 360) + 360) % 360;
}

export function arrangeRow(board: Board, refs: string[], start: [number, number], direction: Direction, gap: number, angle?: number | Record<string, number>): PlaceRequest[] {
	const out: PlaceRequest[] = [];
	const horizontal = direction === 'right' || direction === 'left';
	const sign = direction === 'right' || direction === 'up' ? 1 : -1;
	let cursor = 0;
	for (const [i, ref] of refs.entries()) {
		const c = part(board, ref);
		const a = angleOf(typeof angle === 'object' ? angle[ref] : angle, c.angle);
		const t = turned(board, c, a);
		const e = extent(t);
		const b = bodyOf(t);
		const len = horizontal ? e[2] - e[0] : e[3] - e[1];
		const lead = horizontal ? (sign > 0 ? (b[0] + b[2]) / 2 - e[0] : e[2] - (b[0] + b[2]) / 2) : (sign > 0 ? (b[1] + b[3]) / 2 - e[1] : e[3] - (b[1] + b[3]) / 2);
		const across = horizontal ? (b[1] + b[3]) / 2 - (e[1] + e[3]) / 2 : (b[0] + b[2]) / 2 - (e[0] + e[2]) / 2;
		if (i === 0)
			cursor = -lead;
		const centre = cursor + lead;
		out.push({ ref, x: horizontal ? start[0] + sign * centre : start[0] + across, y: horizontal ? start[1] + across : start[1] + sign * centre, angle: a });
		cursor += len + gap;
	}
	return out;
}

export function arrangeAuto(board: Board, refs: string[], start: [number, number], direction: Direction, gap: number, isGround: (net: string) => boolean): PlaceRequest[] {
	const first = arrangeRow(board, refs, start, direction, gap);
	const o = board.outline!;
	const moved = withMoves(board, first.map((r) => {
		const c = part(board, r.ref);
		const b = bodyOf(c);
		return { ref: r.ref, x: c.x + o[0] + r.x - (b[0] + b[2]) / 2, y: c.y + o[1] + r.y - (b[1] + b[3]) / 2, angle: c.angle };
	}));
	const angles = Object.fromEntries(refs.map(r => [r, part(board, r).angle]));
	for (const h of turnHints(moved, isGround)) {
		if (h.ref in angles)
			angles[h.ref] = h.to;
	}
	return arrangeRow(board, refs, start, direction, gap, angles);
}

export interface PinPlacement { ref: string; pin: string; along?: number; gap?: number; angle?: number }

export function placeByPin(board: Board, req: PinPlacement): Omit<PlaceRequest, 'side'> & { side: Side } {
	const o = board.outline;
	if (!o)
		throw new Error('The PCB has no outline yet: set_board_outline first');
	const dot = req.pin.lastIndexOf('.');
	if (dot < 1)
		throw new Error(`pin is REF.NUMBER like U1.3, got ${req.pin}`);
	const owner = part(board, req.pin.slice(0, dot));
	const pad = owner.pads.find(p => p.number === req.pin.slice(dot + 1));
	if (!pad)
		throw new Error(`${owner.ref} has no pin ${req.pin.slice(dot + 1)} (pins ${owner.pads.map(p => p.number).slice(0, 20).join(', ')})`);
	if (req.ref === owner.ref)
		throw new Error('ref is the part to move, pin belongs to another part');
	const e = extent(owner);
	const sides: Array<[Side, number]> = [['left', pad.x - e[0]], ['right', e[2] - pad.x], ['bottom', pad.y - e[1]], ['top', e[3] - pad.y]];
	const side = sides.sort((a, b) => a[1] - b[1])[0]![0];
	const horizontal = side === 'left' || side === 'right';
	const out = side === 'right' || side === 'top' ? 1 : -1;
	const c = part(board, req.ref);
	const gap = req.gap ?? board.rules?.clearance ?? DEFAULT_CLEARANCE;
	// 同网络的焊盘：离芯片越近越好
	const near = (t: BoardComponent) => t.pads.find(p => p.net && p.net === pad.net);
	const candidates = req.angle !== undefined ? [angleOf(req.angle, c.angle)] : [c.angle, ...[0, 90, 180, 270].filter(a => a !== c.angle)];
	const score = (t: BoardComponent) => {
		if (t.pads.length !== 2)
			return 0;
		const [a, b] = t.pads as [typeof t.pads[0], typeof t.pads[0]];
		const along = horizontal ? Math.abs(a.x - b.x) : Math.abs(a.y - b.y);
		const across = horizontal ? Math.abs(a.y - b.y) : Math.abs(a.x - b.x);
		const n = near(t);
		const other = n && t.pads.find(p => p !== n)!;
		const inward = n && other ? out * ((horizontal ? n.x - other.x : n.y - other.y)) < 0 : true;
		return (along >= across ? 0 : 2) + (inward ? 0 : 1);
	};
	const shapes = candidates.map(a => ({ a, t: turned(board, c, a) }));
	const best = shapes.reduce((x, y) => (score(y.t) < score(x.t) ? y : x));
	const t = best.t;
	const te = extent(t);
	const b = bodyOf(t);
	const anchor = near(t);
	const shiftOut = horizontal ? (out > 0 ? e[2] + gap - te[0] : e[0] - gap - te[2]) : (out > 0 ? e[3] + gap - te[1] : e[1] - gap - te[3]);
	const lateralFrom = anchor ? (horizontal ? anchor.y : anchor.x) : (horizontal ? (b[1] + b[3]) / 2 : (b[0] + b[2]) / 2);
	const shiftLat = (horizontal ? pad.y : pad.x) + (req.along ?? 0) - lateralFrom;
	const cx = (b[0] + b[2]) / 2 + (horizontal ? shiftOut : shiftLat);
	const cy = (b[1] + b[3]) / 2 + (horizontal ? shiftLat : shiftOut);
	return { ref: req.ref, x: cx - o[0], y: cy - o[1], angle: best.a, side };
}

function num(v: unknown, what: string): number {
	const n = Number(v);
	if (!Number.isFinite(n))
		throw new Error(`${what} must be a number (mm)`);
	return n;
}

export const arrangeTools: Tool[] = [
	{
		name: 'arrange',
		description: 'Line parts up the way a designer would: refs in order along one direction, the first centred on start (mm from the bottom-left corner of the outline), the rest following with the same gap between their outlines (body and pads), centres on one line, all at the same angle when given. Use it for rows of resistors, LEDs, buttons, decoupling caps along a chip edge, test points. Several rows: call it once per row. Refuses on overlaps or parts off the board unless force; check: true only reports. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				refs: { type: 'array', items: { type: 'string' }, description: 'In order along the row' },
				start: { type: 'array', items: { type: 'number' }, description: '[x, y] in mm: centre of the first part' },
				direction: { type: 'string', enum: ['right', 'left', 'up', 'down'] },
				gap: { type: 'number', description: 'mm between neighbours (edge to edge); keep it the same within a block' },
				angle: { type: 'string', description: '"0", "90", "180" or "270" for all of them, or "auto": each two-pin part turned so its pads point toward what they connect to (a part wired up and down stands vertically even in a horizontal row); default keeps each part\'s angle' },
				check: { type: 'boolean' },
				force: { type: 'boolean' },
			},
			required: ['refs', 'start', 'direction', 'gap'],
		},
		write: true,
		async run(ctx, input) {
			const board = (await ctx.workspace.analysis()).snapshot.board;
			if (!board?.outline)
				throw new Error(`No PCB outline (${ctx.workspace.boardStatus})`);
			const refs = Array.isArray(input.refs) ? input.refs.map(String) : [];
			if (!refs.length || new Set(refs).size !== refs.length)
				throw new Error('refs: the parts in order, each once');
			const start = Array.isArray(input.start) ? input.start.map(Number) : [];
			if (start.length !== 2 || start.some(v => !Number.isFinite(v)))
				throw new Error('start is [x, y] in mm');
			const direction = String(input.direction) as Direction;
			if (!['right', 'left', 'up', 'down'].includes(direction))
				throw new Error('direction is right, left, up or down');
			const gap = num(input.gap, 'gap');
			if (gap < 0)
				throw new Error('gap must be 0 or more');
			const requests = input.angle === 'auto'
				? arrangeAuto(board, refs, start as [number, number], direction, gap, (await ctx.workspace.analysis()).get('topology').isGround)
				: arrangeRow(board, refs, start as [number, number], direction, gap, input.angle === undefined ? undefined : Number(input.angle));
			return applyPlacement(ctx, board, requests, input);
		},
	},
	{
		name: 'place_by_pin',
		description: 'Put small parts right outside the pin they serve: against that side of the chip (its body or pads, whichever reach further), lined up with the pin, as close as the copper clearance allows unless gap says otherwise. Two-pin parts are turned to point away from the chip with the pad on the pin\'s net toward it. For decoupling caps (pin = the supply pin), pull-ups, series resistors, crystal load caps. along slides a part sideways along the chip edge (mm, + is right or up) when two parts serve neighbouring pins; gap moves it further out to leave room for a track. Refuses on overlaps unless force; check: true only reports. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				parts: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"ref":"C3","pin":"U1.3"},{"ref":"C4","pin":"U1.3","along":1.2},{"ref":"R5","pin":"U2.12","gap":0.6}]' },
				check: { type: 'boolean' },
				force: { type: 'boolean' },
			},
			required: ['parts'],
		},
		write: true,
		async run(ctx, input) {
			const board = (await ctx.workspace.analysis()).snapshot.board;
			if (!board?.outline)
				throw new Error(`No PCB outline (${ctx.workspace.boardStatus})`);
			const raw = Array.isArray(input.parts) ? input.parts as Array<Record<string, unknown>> : [];
			if (!raw.length)
				throw new Error('parts: [{"ref":"C3","pin":"U1.3"}, ...]');
			const placed = raw.map(p => placeByPin(board, {
				ref: String(p.ref ?? ''),
				pin: String(p.pin ?? ''),
				...p.along !== undefined && { along: num(p.along, 'along') },
				...p.gap !== undefined && { gap: num(p.gap, 'gap') },
				...p.angle !== undefined && { angle: Number(p.angle) },
			}));
			return applyPlacement(ctx, board, placed.map(({ side: _, ...r }) => r), input, { sides: placed.map(p => `${p.ref}: ${p.side} side of its chip`) });
		},
	},
];
