export interface PinInfo {
	number: string;
	x: number;
	y: number;
	rotation: number;
}

export interface BlockPart {
	nets: Record<string, string>;
}

export function isBig(part: BlockPart): boolean {
	return Object.keys(part.nets).length > 2;
}

export function ownersOf(parts: BlockPart[], isGround: (net: string) => boolean): number[] {
	const members = new Map<string, number>();
	for (const p of parts) {
		for (const net of new Set(Object.values(p.nets)))
			members.set(net, (members.get(net) ?? 0) + 1);
	}
	return parts.map((part, i) => {
		if (isBig(part))
			return i;
		let best = -1;
		let score = 0;
		parts.forEach((other, j) => {
			if (!isBig(other))
				return;
			const shared = new Set(Object.values(other.nets));
			const s = [...new Set(Object.values(part.nets))].filter(n => !isGround(n) && shared.has(n)).reduce((sum, n) => sum + 1 / members.get(n)!, 0);
			if (s > score) {
				score = s;
				best = j;
			}
		});
		return best;
	});
}

export function topNet(part: BlockPart, owner: BlockPart | undefined, isGround: (net: string) => boolean): string | undefined {
	const nets = Object.values(part.nets);
	const shared = owner ? new Set(Object.values(owner.nets)) : new Set<string>();
	return nets.find(n => !isGround(n) && shared.has(n)) ?? nets.find(n => !isGround(n)) ?? nets[0];
}

export function turnUp(top: PinInfo, other: PinInfo): number {
	const angle = Math.atan2(top.y - other.y, top.x - other.x) * 180 / Math.PI;
	return (((Math.round((90 - angle) / 90) * 90) % 360) + 360) % 360;
}

export function groundStub([x, y]: [number, number], rotation: number, length: number): Array<[number, number]> {
	const direction = ((rotation % 360) + 360) % 360;
	switch (direction) {
		case 0: return [[x, y], [x + length, y], [x + length, y - length]];
		case 90: return [[x, y], [x, y + length], [x + length, y + length], [x + length, y]];
		case 180: return [[x, y], [x - length, y], [x - length, y - length]];
		default: return [[x, y], [x, y - length]];
	}
}

export function directConnectionPath(a: PinInfo, b: PinInfo, stub: number): Array<[number, number]> {
	const lead = (pin: PinInfo): [number, number] => {
		const angle = pin.rotation * Math.PI / 180;
		return [snapSchematic(pin.x + Math.round(Math.cos(angle)) * stub), snapSchematic(pin.y + Math.round(Math.sin(angle)) * stub)];
	};
	const start = lead(a);
	const end = lead(b);
	const horizontalA = a.rotation % 180 === 0;
	const horizontalB = b.rotation % 180 === 0;
	let corners: Array<[number, number]>;

	if (start[0] === end[0] || start[1] === end[1]) {
		corners = [];
	}
	else if (horizontalA === horizontalB) {
		if (horizontalA) {
			const lane = snapSchematic((start[1] + end[1]) / 2);
			corners = [[start[0], lane], [end[0], lane]];
		}
		else {
			const lane = snapSchematic((start[0] + end[0]) / 2);
			corners = [[lane, start[1]], [lane, end[1]]];
		}
	}
	else {
		const horizontal = horizontalA ? a : b;
		const vertical = horizontalA ? b : a;
		const hLead = horizontalA ? start : end;
		const vLead = horizontalA ? end : start;
		const hRight = ((horizontal.rotation % 360) + 360) % 360 === 0;
		const vUp = ((vertical.rotation % 360) + 360) % 360 === 90;
		const xLane = hRight ? Math.max(hLead[0], vLead[0]) : Math.min(hLead[0], vLead[0]);
		const yLane = vUp ? Math.max(hLead[1], vLead[1]) : Math.min(hLead[1], vLead[1]);
		corners = horizontalA
			? [[xLane, start[1]], [xLane, yLane], [end[0], yLane]]
			: [[start[0], yLane], [xLane, yLane], [xLane, end[1]]];
	}

	const points = [[snapSchematic(a.x), snapSchematic(a.y)], start, ...corners, end, [snapSchematic(b.x), snapSchematic(b.y)]] as Array<[number, number]>;
	return points.filter((point, index) => !index || point[0] !== points[index - 1]![0] || point[1] !== points[index - 1]![1]);
}

export function labelLength(net: string, grid: number, charWidth: number): number {
	const width = [...net].reduce((w, ch) => w + (ch.charCodeAt(0) > 0xFF ? 2 : 1), 0) * charWidth + grid * 2;
	return Math.ceil(width / (grid * 2)) * grid * 2;
}

export function labelOrientation(pinRotation: number): { rotation: number; alignMode: 3 | 9 } {
	const direction = ((pinRotation % 360) + 360) % 360;
	return { rotation: direction % 180 === 0 ? 0 : direction, alignMode: direction < 180 ? 3 : 9 };
}

export function runs<T extends PinInfo>(pins: T[], netOf: (pin: T) => string | undefined): Array<{ net: string; pins: T[] }> {
	const out: Array<{ net: string; pins: T[] }> = [];
	const sides = new Map<number, T[]>();
	for (const p of pins) {
		if (netOf(p))
			sides.set(p.rotation, [...sides.get(p.rotation) ?? [], p]);
	}
	for (const [rotation, list] of sides) {
		const along = (p: T) => rotation % 180 === 0 ? p.y : p.x;
		list.sort((a, b) => along(a) - along(b));
		const gaps = list.slice(1).map((p, i) => Math.abs(along(p) - along(list[i]!))).filter(g => g > 0);
		const pitch = gaps.length ? Math.min(...gaps) : 0;
		for (const p of list) {
			const last = out.at(-1);
			const prev = last?.pins.at(-1);
			if (last && prev && prev.rotation === rotation && last.net === netOf(p) && Math.abs(along(p) - along(prev)) <= pitch + 1e-6)
				last.pins.push(p);
			else out.push({ net: netOf(p)!, pins: [p] });
		}
	}
	return out;
}

export const SCHEMATIC_GRID = 5;

export function snapSchematic(value: number): number {
	return Math.round(value / SCHEMATIC_GRID) * SCHEMATIC_GRID;
}
