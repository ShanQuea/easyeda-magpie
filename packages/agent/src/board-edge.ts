import type { Board, BoardComponent } from '@jlc-magpie/model';
import { bodyOf } from '@jlc-magpie/core';

type Side = 'left' | 'bottom' | 'right' | 'top';
type Box = [number, number, number, number];

const mm = (v: number) => Number(v.toFixed(2));
const ROUND = 0.005;
const OPPOSITE: Record<Side, Side> = { left: 'right', right: 'left', bottom: 'top', top: 'bottom' };
const SIDES: Side[] = ['left', 'bottom', 'right', 'top'];

function inside(b: Box, o: Box, side: Side): number {
	return side === 'left' ? b[0] - o[0] : side === 'bottom' ? b[1] - o[1] : side === 'right' ? o[2] - b[2] : o[3] - b[3];
}

function padBox(c: BoardComponent): Box {
	const xs = c.pads.flatMap(p => [p.x - p.width / 2, p.x + p.width / 2]);
	const ys = c.pads.flatMap(p => [p.y - p.height / 2, p.y + p.height / 2]);
	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function facing(c: BoardComponent): Side | undefined {
	if (!c.body || !c.pads.length)
		return undefined;
	const p = padBox(c);
	const beyond = (s: Side) => -inside(c.body!, p, s);
	const [best, lead] = SIDES.map(s => [s, beyond(s) - beyond(OPPOSITE[s])] as const).sort((a, b) => b[1] - a[1])[0]!;
	return lead > ROUND ? best : undefined;
}

export function edgeReport(board: Board, isConnector: (ref: string) => boolean): { crossingEdge?: string[]; connectors?: string[]; connectorIssues?: string[] } {
	const o = board.outline;
	if (!o)
		return {};
	const edgeRule = board.rules?.edge ?? 0;
	const crossing: string[] = [];
	const connectors: string[] = [];
	const issues: string[] = [];
	for (const c of board.components) {
		if (!c.pads.length)
			continue;
		const b = bodyOf(c);
		const [side, gap] = SIDES.map(s => [s, inside(b, o, s)] as const).sort((x, y) => x[1] - y[1])[0]!;
		if (!isConnector(c.ref)) {
			if (gap < 0)
				crossing.push(`${c.ref} ${mm(-gap)}mm past the ${side} edge`);
			continue;
		}
		const mouth = facing(c);
		if (!mouth) {
			connectors.push(`${c.ref} ${side} edge: ${gap < 0 ? `body sticks out ${mm(-gap)}mm` : `body ${mm(gap)}mm inside`}; plug side unknown from the footprint`);
			continue;
		}
		const out = inside(b, o, mouth);
		const room = Math.min(out, inside(padBox(c), o, mouth) - edgeRule);
		connectors.push(`${c.ref} plug side faces ${mouth}: ${out < 0 ? `sticks out ${mm(-out)}mm past` : `${mm(out)}mm inside`} the ${mouth} edge`);
		if (out > gap + ROUND)
			issues.push(`${c.ref} plug faces ${mouth} but the part sits at the ${side} edge (${mm(gap)}mm): turn it so the plug faces ${side}, or move it to the ${mouth} edge`);
		else if (room > ROUND)
			issues.push(`${c.ref} plug ${mm(out)}mm inside the ${mouth} edge: move it ${mm(room)}mm toward the edge${room < out - ROUND ? ` (then its pads reach the ${mm(edgeRule)}mm copper-to-edge rule)` : ''}`);
	}
	return { ...crossing.length && { crossingEdge: crossing }, ...connectors.length && { connectors }, ...issues.length && { connectorIssues: issues } };
}
