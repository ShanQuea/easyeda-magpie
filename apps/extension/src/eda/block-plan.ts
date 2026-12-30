import type { PinInfo } from './block-layout';
import { SCHEMATIC_GRID as GRID, labelLength, runs } from './block-layout';

export type Point = [number, number];
export type Rect = [number, number, number, number];
export type Rotation = 0 | 90 | 180 | 270;
export type FlagKind = 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround';

export interface Pose { pins: PinInfo[]; body: Rect }

export interface PlanPart {
	nets: Record<string, string>;
	poses: Partial<Record<Rotation, Pose>>;
	/** 连接器：它的信号多半要出块 */
	connector?: boolean;
	/** 指定排进主行 */
	row?: boolean;
}

export interface PinRef { part: number; pin: string }

export interface PlanInput {
	parts: PlanPart[];
	layout?: 'auto' | 'horizontal';
	/** 模型点名要直连的脚 */
	connections?: Array<{ from: PinRef; to: PinRef }>;
	interfaces?: Iterable<string>;
	railOf: (net: string) => FlagKind | undefined;
}

export interface PlannedPart { x: number; y: number; rotation: Rotation; pins: PinInfo[]; body: Rect }
/** 一组连通的导线，一次画出来 */
export interface PlannedWire { net: string; lines: Array<[Point, Point]> }
export interface PlannedFlag { net: string; kind: FlagKind; at: Point; rotation: number }
export interface PlannedLabel { net: string; at: Point; direction: number }
export interface BlockPlan {
	parts: PlannedPart[];
	wires: PlannedWire[];
	flags: PlannedFlag[];
	labels: PlannedLabel[];
	bounds: Rect;
	/** 没走通、退回网络标签的地方 */
	warnings: string[];
}

export const POWER_NET = /^(?:\+?\d+(?:\.\d+)?V\d*(?:_\w+)?|[+-]\d+V\w*|(?:VCC|VDD|AVCC|AVDD|DVCC|DVDD|PVDD|VDDA|VDDIO|VBUS|VBAT|VSYS|VIN|VOUT|VMOT|VM|VPP|VIO|VCORE|VLED)(?:_?\d\w*|_\w+)?)$/i;

/** 引出线长度 */
const STUB = 20;
/** 两脚件引脚外留的一小段 */
const LEAD = 10;
const DETOUR = 40;
/** 器件外形之间至少留的空 */
const GAP = 10;
const CHAR = 5;
/** 一行锚点排到这么宽就换行 */
const ROW_WIDTH = 1000;
/** 锚点群之间留的走线空间 */
const GROUP_GAP = 40;
const BEND = 8;
const CROSS = 20;
const MULTI = -1;
const DIRS: Point[] = [[1, 0], [0, 1], [-1, 0], [0, -1]];

export function norm(rotation: number): Rotation {
	return ((((Math.round(rotation / 90) * 90) % 360) + 360) % 360) as Rotation;
}

export function turned(pose: Pose): Pose {
	return {
		pins: pose.pins.map(p => ({ ...p, x: 0 - p.x, y: 0 - p.y, rotation: norm(p.rotation + 180) })),
		body: [0 - pose.body[2], 0 - pose.body[3], 0 - pose.body[0], 0 - pose.body[1]],
	};
}

function step(p: Point, rotation: number, length: number): Point {
	const [dx, dy] = DIRS[norm(rotation) / 90]!;
	return [p[0] + dx * length, p[1] + dy * length];
}

function box(points: Point[], margin = 0): Rect {
	const xs = points.map(p => p[0]);
	const ys = points.map(p => p[1]);
	return [Math.min(...xs) - margin, Math.min(...ys) - margin, Math.max(...xs) + margin, Math.max(...ys) + margin];
}

function hit(a: Rect, b: Rect, gap = 0): boolean {
	return a[0] < b[2] + gap && b[0] < a[2] + gap && a[1] < b[3] + gap && b[1] < a[3] + gap;
}

function shift(r: Rect, dx: number, dy: number): Rect {
	return [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy];
}

function ahead(base: Point, rotation: number, from: number, to: number, half: number): Rect {
	const a = step(base, rotation, from);
	const b = step(base, rotation, to);
	return norm(rotation) % 180 === 0
		? [Math.min(a[0], b[0]), base[1] - half, Math.max(a[0], b[0]), base[1] + half]
		: [base[0] - half, Math.min(a[1], b[1]), base[0] + half, Math.max(a[1], b[1])];
}

interface Terminal { segs: Array<[Point, Point]>; flag?: PlannedFlag; label?: PlannedLabel; reserve: Rect }

function terminal(pin: PinInfo, net: string, kind: FlagKind | 'label', siblings: PinInfo[], length = STUB, connector = false): Terminal {
	const at: Point = [pin.x, pin.y];
	const r = norm(pin.rotation);
	const base = step(at, r, length);
	const horizontal = r % 180 === 0;
	const text = labelLength(net, GRID, CHAR);
	const others = siblings.filter(q => q !== pin && norm(q.rotation) === r);
	const crowded = (dy: number) => others.some(q => Math.abs(q.x - pin.x) <= STUB && Math.sign(q.y - pin.y) === Math.sign(dy) && Math.abs(q.y - pin.y) <= Math.abs(dy));
	const tight = others.some(q => Math.abs(q.x - pin.x) <= 15 && Math.abs(q.y - pin.y) <= STUB);
	const segs: Array<[Point, Point]> = [[at, base]];
	const tall = step(at, r, length + 15);
	const upright = (): Terminal => tight
		? { segs: [[at, tall]], label: { net, at: tall, direction: r }, reserve: ahead(tall, r, GRID, text, GRID) }
		: { segs, label: { net, at: base, direction: r }, reserve: ahead(base, r, GRID, text, GRID) };
	if (kind === 'label')
		return horizontal ? { segs, label: { net, at: base, direction: r }, reserve: ahead(base, r, GRID, text, GRID) } : upright();
	if (kind === 'Power') {
		const half = tight ? GRID : Math.max(10, text / 2);
		if (r === 90 || (horizontal && !crowded(STUB + 10)))
			return { segs, flag: { net, kind, at: base, rotation: 0 }, reserve: [base[0] - half, base[1] + GRID, base[0] + half, base[1] + 25] };
		return horizontal ? { segs, label: { net, at: base, direction: r }, reserve: ahead(base, r, GRID, text, GRID) } : upright();
	}
	if (horizontal && !crowded(-(STUB + 10))) {
		const drop: Point = [base[0], base[1] - STUB];
		return { segs: [...segs, [base, drop]], flag: { net, kind, at: drop, rotation: 0 }, reserve: [drop[0] - 10, drop[1] - 15, drop[0] + 10, drop[1] - GRID] };
	}
	if (horizontal) {
		const near = connector ? base : step(at, r, Math.min(length, LEAD));
		return { segs: [[at, near]], label: { net, at: near, direction: r }, reserve: ahead(near, r, GRID, text, GRID) };
	}
	const half = tight ? GRID : 10;
	if (r === 270)
		return { segs, flag: { net, kind, at: base, rotation: 0 }, reserve: [base[0] - half, base[1] - 15, base[0] + half, base[1] - GRID] };
	if (r === 90)
		return upright();
	return { segs, flag: { net, kind, at: base, rotation: norm(r + 90) }, reserve: ahead(base, r, GRID, 15, GRID) };
}

function crowdedPin(p: PinInfo, pins: PinInfo[], skip: PinInfo[] = []): boolean {
	return pins.some(q => q !== p && !skip.includes(q) && norm(q.rotation) === norm(p.rotation)
		&& Math.abs(q.x - p.x) <= STUB && Math.abs(q.y - p.y) <= STUB);
}

interface Item {
	rect: Rect;
	kind: 'body' | 'wire';
	clear?: string;
}
interface Seg { c: string; net: string; a: Point; b: Point }
interface Laid {
	placed: PlannedPart;
	segs: Seg[];
	flags: PlannedFlag[];
	labels: PlannedLabel[];
	reserves: Array<{ c: string; rect: Rect }>;
	items: Item[];
}

function clash(a: Item, b: Item): boolean {
	return hit(a.rect, b.rect, a.kind === 'body' && b.kind === 'body' ? GAP : GRID);
}

function move(l: Laid, dx: number, dy: number): void {
	const p = (q: Point): Point => [q[0] + dx, q[1] + dy];
	l.placed = {
		...l.placed,
		x: l.placed.x + dx,
		y: l.placed.y + dy,
		pins: l.placed.pins.map(pin => ({ ...pin, x: pin.x + dx, y: pin.y + dy })),
		body: shift(l.placed.body, dx, dy),
	};
	l.segs = l.segs.map(s => ({ ...s, a: p(s.a), b: p(s.b) }));
	l.flags = l.flags.map(f => ({ ...f, at: p(f.at) }));
	l.labels = l.labels.map(f => ({ ...f, at: p(f.at) }));
	l.reserves = l.reserves.map(r => ({ ...r, rect: shift(r.rect, dx, dy) }));
	l.items = l.items.map(it => ({ ...it, rect: shift(it.rect, dx, dy) }));
}

function cutAtJoints(lines: Array<[Point, Point]>): Array<[Point, Point]> {
	const inside = ([x, y]: Point, [[ax, ay], [bx, by]]: [Point, Point]) =>
		ax === bx ? x === ax && y > Math.min(ay, by) && y < Math.max(ay, by) : y === ay && x > Math.min(ax, bx) && x < Math.max(ax, bx);
	const out = new Map<string, [Point, Point]>();
	for (const line of lines) {
		const [a, b] = line;
		const upright = a[0] === b[0];
		const cuts = lines.flatMap((other): Point[] => {
			// 垂直相交的那一点，或者对方的线头
			const cross: Point = upright ? [a[0], other[0][1]] : [other[0][0], a[1]];
			const meets = (other[0][0] === other[1][0]) !== upright && (inside(cross, other) || other.some(p => p[0] === cross[0] && p[1] === cross[1]));
			return [...other, ...meets ? [cross] : []].filter(p => inside(p, line));
		});
		const along = upright ? 1 : 0;
		const stops = [a, ...cuts.sort((p, q) => (p[along] - q[along]) * Math.sign(b[along] - a[along])), b];
		for (let i = 1; i < stops.length; i++) {
			const [p, q] = [stops[i - 1]!, stops[i]!];
			const key = [String(p), String(q)].sort().join(' ');
			if (String(p) !== String(q) && !out.has(key))
				out.set(key, [p, q]);
		}
	}
	return [...out.values()];
}

function islands(lines: Array<[Point, Point]>): Array<Array<[Point, Point]>> {
	const on = ([x, y]: Point, [[ax, ay], [bx, by]]: [Point, Point]) =>
		(bx - ax) * (y - ay) === (by - ay) * (x - ax) && x >= Math.min(ax, bx) && x <= Math.max(ax, bx) && y >= Math.min(ay, by) && y <= Math.max(ay, by);
	const crossing = ([a, b]: [Point, Point], [c, d]: [Point, Point]) =>
		a[0] === b[0] && c[1] === d[1] && on([a[0], c[1]], [a, b]) && on([a[0], c[1]], [c, d]);
	const touch = (p: [Point, Point], q: [Point, Point]) => p.some(x => on(x, q)) || q.some(x => on(x, p)) || crossing(p, q) || crossing(q, p);
	const out: Array<Array<[Point, Point]>> = [];
	const left = [...lines];
	while (left.length) {
		const group = [left.shift()!];
		for (let i = 0; i < group.length; i++) {
			for (let k = left.length - 1; k >= 0; k--) {
				if (touch(group[i]!, left[k]!))
					group.push(...left.splice(k, 1));
			}
		}
		out.push(lines.filter(l => group.includes(l)));
	}
	return out;
}

export function splitCrosses(lines: Array<[Point, Point]>): Array<Array<[Point, Point]>> {
	const straight = lines.every(([a, b]) => a[0] === b[0] || a[1] === b[1]);
	const pieces = straight ? cutAtJoints(lines) : lines;
	const ends = new Map<string, number>();
	const main: Array<[Point, Point]> = [];
	const later: Array<Array<[Point, Point]>> = [];
	for (const line of pieces) {
		const keys = line.map(String);
		if (keys.some(k => (ends.get(k) ?? 0) >= 3)) {
			later.push([line]);
			continue;
		}
		keys.forEach(k => ends.set(k, (ends.get(k) ?? 0) + 1));
		main.push(line);
	}
	return later.length ? [...islands(main), ...later] : [lines];
}

export function planBlock(input: PlanInput): BlockPlan {
	const first = planOnce(input);
	const messy = messyLabels(first);
	if (!messy.size)
		return first;
	const near = new Set([...messy, ...crowdedNets(first, input)]);
	const nets = input.parts.map(p => p.nets);
	const sound = (plan: BlockPlan) => !conflicts(plan, nets).length && !loose(plan, nets).length;
	let best = first;
	for (let tags = messy, round = 0; round < 3; round++) {
		const next = planOnce(input, tags);
		// 字再清楚，线碰了、脚悬空了都不能要
		if (crowding(next).length < crowding(best).length && sound(next))
			best = next;
		if (!crowding(best).length)
			break;
		tags = round ? new Set([...near, ...messyLabels(best)]) : near;
	}
	return best;
}

/** 字压到别处的信号标签 */
function messyLabels(plan: BlockPlan): Set<string> {
	const said = crowding(plan);
	return new Set(plan.labels.map(l => l.net).filter(net => said.some(line => line.includes(`标签 ${net} `) || line.includes(`标签 ${net} 叠`))));
}

/** 被标签压着的两脚件自己接的信号 */
function crowdedNets(plan: BlockPlan, { parts, railOf }: PlanInput): string[] {
	const under = crowding(plan).flatMap(line => /压在器件 (\d+)/.exec(line)?.[1] ?? []).map(Number);
	return under.map(k => Object.values(parts[k]!.nets)).filter(nets => nets.length <= 2).flat().filter(net => !railOf(net));
}

function planOnce(input: PlanInput, tagged: Set<string> = new Set()): BlockPlan {
	const { parts } = input;
	const horizontal = input.layout === 'horizontal';
	const warnings: string[] = [];
	const key = (part: number, pin: string) => `${part}:${pin}`;
	const rotationsOf = (i: number) => ([0, 90, 180, 270] as Rotation[]).filter(r => parts[i]!.poses[r]);
	for (const i of parts.keys()) {
		if (!rotationsOf(i).length)
			throw new Error(`parts[${i}] 没有量到形状`);
	}
	const firstPose = (i: number) => parts[i]!.poses[rotationsOf(i)[0]!]!;
	const kindOf = (net: string | undefined): FlagKind | 'label' | undefined => !net ? undefined : input.railOf(net) ?? (tagged.has(net) ? 'label' : undefined);
	const grounded = (net: string) => {
		const k = kindOf(net);
		return !!k && k !== 'Power' && k !== 'label';
	};
	const anchor = parts.map((p, i) => !!p.row || !!p.connector || Object.keys(p.nets).length > 2 || firstPose(i).pins.length !== 2);
	const anchors = [...parts.keys()].filter(i => anchor[i]);

	const members = new Map<string, PinRef[]>();
	for (const [i, p] of parts.entries()) {
		for (const [pin, net] of Object.entries(p.nets))
			members.set(net, [...members.get(net) ?? [], { part: i, pin }]);
	}
	const count = (net: string) => members.get(net)?.length ?? 0;

	const outside = new Set(input.interfaces ?? []);
	const interfaces = new Set<string>();
	for (const [net, list] of members) {
		if (kindOf(net))
			continue;
		const inner = list.filter(m => !parts[m.part]!.connector);
		const viaConnector = inner.length < list.length && (!inner.length || inner.some(m => anchor[m.part]));
		if (outside.has(net) || list.length < 2 || viaConnector)
			interfaces.add(net);
	}
	const labelAt = new Map<string, string>();
	for (const net of interfaces) {
		let best = '';
		let score = -Infinity;
		for (const m of members.get(net)!) {
			const pin = firstPose(m.part).pins.find(p => p.number === m.pin);
			let s = -1 + m.part / 1000;
			if (anchor[m.part]) {
				const at = anchors.indexOf(m.part);
				const r = norm(pin?.rotation ?? 0);
				s = (r === 0 ? at + 1 : r === 180 ? anchors.length - at : 0.5) + (parts[m.part]!.connector ? 0 : 0.25);
			}
			if (s > score) {
				score = s;
				best = key(m.part, m.pin);
			}
		}
		labelAt.set(net, best);
	}

	const parent = new Map<string, string>();
	const find = (k: string): string => {
		let r = k;
		while (parent.has(r) && parent.get(r) !== r)
			r = parent.get(r)!;
		return r;
	};
	const union = (a: string, b: string) => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb)
			parent.set(rb, ra);
	};
	for (const list of members.values()) {
		for (const m of list)
			parent.set(key(m.part, m.pin), key(m.part, m.pin));
	}
	for (const [net, list] of members) {
		if (!kindOf(net)) {
			for (const m of list.slice(1))
				union(key(list[0]!.part, list[0]!.pin), key(m.part, m.pin));
		}
	}
	for (const { from, to } of input.connections ?? [])
		union(key(from.part, from.pin), key(to.part, to.pin));
	const netOfPin = (i: number) => (p: PinInfo) => parts[i]!.nets[p.number];
	for (const i of anchors) {
		for (const run of runs(firstPose(i).pins.filter(p => parts[i]!.nets[p.number]), netOfPin(i))) {
			for (const p of run.pins.slice(1))
				union(key(i, run.pins[0]!.number), key(i, p.number));
		}
	}

	const host: Array<{ pin: string; at: PinRef } | undefined> = parts.map(() => undefined);
	/** 在去耦电容排里的第几个 */
	const bank: Array<number | undefined> = parts.map(() => undefined);
	const group: number[] = parts.map((_, i) => anchor[i] ? i : -1);
	const order: number[] = [...anchors];
	const lifted = (i: number) => Object.entries(parts[i]!.nets)
		.filter(([, net]) => !grounded(net))
		.sort(([, a], [, b]) => (count(a) - count(b)) || (Number(!!kindOf(a)) - Number(!!kindOf(b))));
	const adopt = (s: number, pin: string, at: PinRef) => {
		host[s] = { pin, at };
		group[s] = group[at.part]!;
		order.push(s);
		if (kindOf(parts[s]!.nets[pin]))
			union(key(s, pin), key(at.part, at.pin));
	};
	const roles: Array<{ in?: string; out?: string; up?: string }> = parts.map(() => ({}));
	if (horizontal) {
		group.fill(0);
		order.splice(0, order.length, ...parts.keys());
		let current: string | undefined;
		let previous: string | undefined;
		for (const [i, part] of parts.entries()) {
			const later = new Set(parts.slice(i + 1).flatMap(p => Object.values(p.nets)));
			const pins = firstPose(i).pins.filter(p => part.nets[p.number]);
			const join = (pin: string) => {
				if (previous && part.nets[pin] === current)
					union(previous, key(i, pin));
			};
			if (!anchor[i] && pins.length === 2) {
				const [p, q] = pins as [PinInfo, PinInfo];
				const shunt = current && later.has(current) && [p, q].find((x) => {
					const other = x === p ? q : p;
					return part.nets[x.number] === current && !!kindOf(part.nets[other.number]);
				});
				if (shunt) {
					roles[i] = { up: shunt.number };
					join(shunt.number);
					continue;
				}
				const into = [p, q].find(x => part.nets[x.number] === current) ?? [p, q].find(x => !later.has(part.nets[x.number]!)) ?? p;
				const out = into === p ? q : p;
				roles[i] = { in: into.number, out: out.number };
				join(into.number);
				current = part.nets[out.number];
				previous = key(i, out.number);
				continue;
			}
			const into = pins.find(p => part.nets[p.number] === current && norm(p.rotation) === 180) ?? pins.find(p => part.nets[p.number] === current);
			const out = pins.find(p => norm(p.rotation) === 0 && later.has(part.nets[p.number]!) && !grounded(part.nets[p.number]!));
			roles[i] = { in: into?.number, out: out?.number };
			if (into)
				join(into.number);
			if (out) {
				current = part.nets[out.number];
				previous = key(i, out.number);
			}
		}
	}
	else {
		const load = new Map<string, number>();
		for (const { from, to } of input.connections ?? []) {
			for (const [s, t] of [[from, to], [to, from]] as const) {
				if (!anchor[s.part] && anchor[t.part] && group[s.part]! < 0)
					adopt(s.part, s.pin, t);
			}
		}
		const banks = new Map<string, Array<{ s: number; pin: string; at: PinRef }>>();
		for (const s of parts.keys()) {
			if (group[s]! >= 0)
				continue;
			for (const [pin, net] of lifted(s)) {
				const targets = members.get(net)!.filter(m => anchor[m.part]);
				if (!targets.length)
					continue;
				const at = targets.reduce((a, b) => (load.get(key(b.part, b.pin)) ?? 0) < (load.get(key(a.part, a.pin)) ?? 0) ? b : a);
				const pins = firstPose(at.part).pins;
				if (Object.values(parts[s]!.nets).every(n => kindOf(n)) && crowdedPin(pins.find(p => p.number === at.pin)!, pins)) {
					banks.set(net, [...banks.get(net) ?? [], { s, pin, at }]);
					break;
				}
				load.set(key(at.part, at.pin), (load.get(key(at.part, at.pin)) ?? 0) + 1);
				adopt(s, pin, at);
				break;
			}
		}
		for (const entries of banks.values()) {
			// 只有一个就还是挂到脚上
			if (entries.length < 2) {
				for (const { s, pin, at } of entries)
					adopt(s, pin, at);
				continue;
			}
			const list = entries.map(e => e.s);
			const first = list[0]!;
			const lead = (s: number) => key(s, Object.entries(parts[s]!.nets).find(([, n]) => kindOf(n) === 'Power')?.[0] ?? Object.keys(parts[s]!.nets)[0]!);
			for (const [index, s] of list.entries()) {
				group[s] = first;
				order.push(s);
				bank[s] = index;
				union(lead(first), lead(s));
			}
		}
		for (;;) {
			let found = false;
			for (const s of parts.keys()) {
				if (group[s]! >= 0)
					continue;
				for (const [pin, net] of lifted(s)) {
					const at = members.get(net)!.find(m => m.part !== s && group[m.part]! >= 0);
					if (at) {
						adopt(s, pin, at);
						found = true;
						break;
					}
				}
			}
			if (found)
				continue;
			const root = [...parts.keys()].find(s => group[s]! < 0);
			if (root === undefined)
				break;
			group[root] = root;
			order.push(root);
		}
	}

	const rep = new Map<string, string>();
	const terminalOf = (i: number, pin: string, claim: boolean): FlagKind | 'label' | undefined => {
		const net = parts[i]!.nets[pin];
		if (!net)
			return undefined;
		const self = key(i, pin);
		const k = kindOf(net);
		if (!k)
			return labelAt.get(net) === self ? 'label' : undefined;
		const owner = rep.get(find(self));
		if (owner && owner !== self)
			return undefined;
		if (claim)
			rep.set(find(self), self);
		return k;
	};
	const hostedOn = new Map<string, Array<{ part: number; pin: string }>>();
	for (const [s, h] of host.entries()) {
		if (h)
			hostedOn.set(key(h.at.part, h.at.pin), [...hostedOn.get(key(h.at.part, h.at.pin)) ?? [], { part: s, pin: h.pin }]);
	}
	const handOver = (i: number, group: PinInfo[], pins: PinInfo[]) => {
		const heirs = group.flatMap(p => hostedOn.get(key(i, p.number)) ?? []);
		if (!heirs.length || !group.some(p => crowdedPin(p, pins, group)))
			return false;
		const net = parts[i]!.nets[group[0]!.number]!;
		if (!kindOf(net) && group.some(p => labelAt.get(net) === key(i, p.number)))
			labelAt.set(net, key(heirs[0]!.part, heirs[0]!.pin));
		return true;
	};
	const lean = (net: string | undefined, rotation: number) => {
		if (!net)
			return 0;
		const k = kindOf(net);
		const r = norm(rotation);
		if (k === 'Power')
			return r === 90 ? 0 : r === 270 ? 60 : 25;
		if (k && k !== 'label')
			return r === 270 ? 0 : r === 90 ? 60 : 25;
		return r % 180 === 0 ? 0 : 10;
	};

	const layPart = (i: number, rotation: Rotation, x: number, y: number, claim: boolean): Laid => {
		const pose = parts[i]!.poses[rotation]!;
		const pins = pose.pins.map(p => ({ ...p, x: p.x + x, y: p.y + y, rotation: norm(p.rotation) }));
		const body = shift(pose.body, x, y);
		const l: Laid = { placed: { x, y, rotation, pins, body }, segs: [], flags: [], labels: [], reserves: [], items: [{ rect: body, kind: 'body' }] };
		const netOf = netOfPin(i);
		const cluster = (p: PinInfo) => find(key(i, p.number));
		const seg = (p: PinInfo, a: Point, b: Point) => {
			l.segs.push({ c: cluster(p), net: netOf(p)!, a, b });
			l.items.push({ rect: box([a, b], 2), kind: 'wire' });
		};
		const attach = (p: PinInfo, kind: FlagKind | 'label', withLead: boolean) => {
			const t = terminal(p, netOf(p)!, kind, pins, STUB, !!parts[i]!.connector);
			for (const [n, [a, b]] of t.segs.entries()) {
				if (withLead || n)
					seg(p, a, b);
			}
			if (t.flag)
				l.flags.push(t.flag);
			if (t.label)
				l.labels.push(t.label);
			l.reserves.push({ c: cluster(p), rect: t.reserve });
			l.items.push({ rect: t.reserve, kind: 'wire' });
		};
		const connected = pins.filter(p => netOf(p));
		const done = new Set<string>();
		if (anchor[i]) {
			for (const run of runs(connected, netOf)) {
				if (run.pins.length < 2)
					continue;
				const k = kindOf(run.net);
				const sided = norm(run.pins[0]!.rotation) % 180 === 0;
				const preferred = k && sided ? [...run.pins].sort((a, b) => k === 'Power' ? b.y - a.y : a.y - b.y) : run.pins;
				let chosen: PinInfo | undefined;
				let kind: FlagKind | 'label' | undefined;
				for (const p of claim && handOver(i, run.pins, pins) ? [] : preferred) {
					kind = terminalOf(i, p.number, claim);
					if (kind) {
						chosen = p;
						break;
					}
				}
				const tips = run.pins.map(p => step([p.x, p.y], p.rotation, STUB));
				for (const [n, p] of run.pins.entries()) {
					done.add(p.number);
					if (p !== chosen)
						seg(p, [p.x, p.y], tips[n]!);
				}
				for (let n = 1; n < tips.length; n++)
					seg(run.pins[n]!, tips[n - 1]!, tips[n]!);
				if (chosen)
					attach(chosen, kind!, true);
			}
		}
		for (const p of connected) {
			if (done.has(p.number))
				continue;
			const kind = anchor[i] && claim && handOver(i, [p], pins) ? undefined : terminalOf(i, p.number, claim);
			if (kind) {
				attach(p, kind, true);
				continue;
			}
			const at: Point = [p.x, p.y];
			const tip = step(at, p.rotation, anchor[i] ? STUB : LEAD);
			l.items.push({ rect: box([at, tip], 2), kind: 'wire' });
			if (anchor[i])
				l.items.push({ rect: box([tip, step(tip, p.rotation, LEAD)], 2), kind: 'wire', clear: key(i, p.number) });
		}
		return l;
	};

	const laid: Array<Laid | undefined> = parts.map(() => undefined);
	const tipsOf = (c: string): Point[] => laid.flatMap((l, i) => l
		? l.placed.pins.filter(p => parts[i]!.nets[p.number] && find(key(i, p.number)) === c).map(p => step([p.x, p.y], p.rotation, LEAD))
		: []);

	const rootRotation = (i: number): Rotation => {
		let best = rotationsOf(i)[0]!;
		let score = Infinity;
		for (const r of rotationsOf(i)) {
			const s = parts[i]!.poses[r]!.pins.reduce((sum, p) => sum + lean(parts[i]!.nets[p.number], p.rotation), 0);
			if (s < score) {
				score = s;
				best = r;
			}
		}
		return best;
	};

	const placeSatellite = (i: number, taken: Item[]) => {
		const { pin: pinA, at } = host[i]!;
		const hostPin = laid[at.part]!.placed.pins.find(p => p.number === at.pin)!;
		const d = norm(hostPin.rotation);
		const target = step([hostPin.x, hostPin.y], d, anchor[at.part] ? STUB : LEAD);
		const forward = DIRS[d / 90]!;
		const side = DIRS[(d / 90 + 1) % 4]!;
		const dense = anchor[at.part] && crowdedPin(hostPin, laid[at.part]!.placed.pins);
		const shapes = new Map<Rotation, Laid>();
		const candidates: Array<{ cost: number; r: Rotation; x: number; y: number }> = [];
		for (const r of rotationsOf(i)) {
			const pose = parts[i]!.poses[r]!;
			const a = pose.pins.find(p => p.number === pinA)!;
			const b = pose.pins.find(p => p !== a);
			const ra = norm(a.rotation);
			if (ra === d)
				continue;
			shapes.set(r, layPart(i, r, 0, 0, false));
			const bNet = b && parts[i]!.nets[b.number];
			const bKind = b && terminalOf(i, b.number, false);
			const aKind = terminalOf(i, pinA, false);
			const rb = b ? norm(b.rotation) : 0;
			const bTips = b && bNet && !bKind ? tipsOf(find(key(i, b.number))) : [];
			const [ux, uy] = DIRS[ra / 90]!;
			for (let k = 0; k <= 120; k += GRID) {
				for (let off = -100; off <= 100; off += GRID) {
					const lead: Point = [target[0] + forward[0] * k + side[0] * off, target[1] + forward[1] * k + side[1] * off];
					const pa: Point = [lead[0] - ux * LEAD, lead[1] - uy * LEAD];
					const vx = target[0] - lead[0];
					const vy = target[1] - lead[1];
					let cost = Math.abs(vx) + Math.abs(vy) + (vx && vy ? 15 : 0) + k * 0.1 + Math.abs(off) * (dense ? 1.5 : 0.05);
					const facing = ux * vx + uy * vy;
					if (aKind && aKind !== 'label')
						cost += lean(parts[i]!.nets[pinA], ra) / 2;
					if (facing < 0)
						cost += 80;
					else if (!facing && (vx || vy))
						cost += 10;
					if (b) {
						const pb: Point = [pa[0] + b.x - a.x, pa[1] + b.y - a.y];
						if (bKind === 'label') {
							cost += rb === d ? 0 : rb % 180 === 0 ? 10 : 15;
						}
						else if (bKind) {
							cost += lean(bNet, rb);
						}
						else if (bTips.length) {
							const tip = step(pb, rb, LEAD);
							cost += 0.5 * Math.min(...bTips.map(t => Math.abs(t[0] - tip[0]) + Math.abs(t[1] - tip[1])));
						}
						else if (bNet) {
							cost += rb === d ? 0 : rb === norm(d + 180) ? 30 : 8;
						}
					}
					candidates.push({ cost, r, x: pa[0] - a.x, y: pa[1] - a.y });
				}
			}
		}
		candidates.sort((p, q) => p.cost - q.cost);
		const own = key(at.part, at.pin);
		const blockers = taken.filter(t => t.clear !== own);
		for (const c of candidates) {
			const items = shapes.get(c.r)!.items.map(it => ({ ...it, rect: shift(it.rect, c.x, c.y) }));
			if (items.every(a => blockers.every(b => !clash(a, b)))) {
				const l = layPart(i, c.r, c.x, c.y, true);
				laid[i] = l;
				taken.push(...l.items);
				return;
			}
		}
		const r = rootRotation(i);
		const shape = layPart(i, r, 0, 0, false);
		const below = box(taken.flatMap(t => [[t.rect[0], t.rect[1]], [t.rect[2], t.rect[3]]] as Point[]));
		const mine = box(shape.items.flatMap(t => [[t.rect[0], t.rect[1]], [t.rect[2], t.rect[3]]] as Point[]));
		const l = layPart(i, r, snap(target[0] - mine[0]), snap(below[1] - GROUP_GAP - mine[3]), true);
		laid[i] = l;
		taken.push(...l.items);
		warnings.push(`parts[${i}] 在宿主脚旁边放不下，放到了下面`);
	};

	const extent = (items: Item[]) => box(items.flatMap(t => [[t.rect[0], t.rect[1]], [t.rect[2], t.rect[3]]] as Point[]));

	if (horizontal) {
		// 从左往右一个接一个，主线在同一高度
		let cursor = 0;
		let line = 0;
		for (const [i, part] of parts.entries()) {
			const role = roles[i]!;
			const want = role.up ? { pin: role.up, rotation: 90 } : role.in && !anchor[i] ? { pin: role.in, rotation: 180 } : undefined;
			const r = (want && rotationsOf(i).find(q => norm(part.poses[q]!.pins.find(p => p.number === want.pin)?.rotation ?? -1) === want.rotation)) ?? rootRotation(i);
			const pose = part.poses[r]!;
			const pinY = (number: string | undefined) => pose.pins.find(p => p.number === number)?.y;
			let y: number;
			if (role.up !== undefined)
				y = line - STUB - pinY(role.up)!;
			else if (role.in !== undefined && pinY(role.in) !== undefined)
				y = line - pinY(role.in)!;
			else if (role.out !== undefined && pinY(role.out) !== undefined)
				y = line - pinY(role.out)!;
			else y = line - pose.body[3];
			const shape = extent(layPart(i, r, 0, y, false).items);
			const l = layPart(i, r, snap(cursor - shape[0]), snap(y), true);
			laid[i] = l;
			cursor = extent(l.items)[2] + GAP * 2;
			const out = role.out !== undefined && l.placed.pins.find(p => p.number === role.out);
			if (out)
				line = out.y;
		}
	}
	else {
		let cursor = 0;
		let top = 0;
		let bottom = 0;
		for (const g of [...new Set(order.map(i => group[i]!))]) {
			const taken: Item[] = [];
			for (const i of order.filter(i => group[i] === g)) {
				if (host[i]) {
					placeSatellite(i, taken);
					continue;
				}
				if (bank[i] !== undefined && bank[i]! > 0) {
					const previous = extent(taken);
					const r = rootRotation(i);
					const shape = extent(layPart(i, r, 0, 0, false).items);
					const l = layPart(i, r, snap(previous[2] + GAP - shape[0]), 0, true);
					laid[i] = l;
					taken.push(...l.items);
					continue;
				}
				const l = layPart(i, rootRotation(i), 0, 0, true);
				laid[i] = l;
				taken.push(...l.items);
			}
			const area = extent(taken);
			if (cursor > 0 && cursor + area[2] - area[0] > ROW_WIDTH) {
				cursor = 0;
				top = bottom - GROUP_GAP;
			}
			const dx = snap(cursor - area[0]);
			const dy = snap(top - area[3]);
			for (const i of order.filter(i => group[i] === g))
				move(laid[i]!, dx, dy);
			cursor = area[2] + dx + GROUP_GAP;
			bottom = Math.min(bottom, area[1] + dy);
		}
	}

	return route(laid.map(l => l!));

	function route(all: Laid[]): BlockPlan {
		const items = all.flatMap(l => l.items);
		const outer = extent(items);
		const margin = 60;
		const gx = Math.floor((outer[0] - margin) / GRID) * GRID;
		const gy = Math.floor((outer[1] - margin) / GRID) * GRID;
		const w = Math.ceil((outer[2] + margin - gx) / GRID) + 1;
		const h = Math.ceil((outer[3] + margin - gy) / GRID) + 1;
		const size = w * h;
		const node = (p: Point) => {
			const cx = Math.round((p[0] - gx) / GRID);
			const cy = Math.round((p[1] - gy) / GRID);
			return cx < 0 || cy < 0 || cx >= w || cy >= h ? -1 : cx + cy * w;
		};
		const point = (n: number): Point => [gx + (n % w) * GRID, gy + Math.floor(n / w) * GRID];
		const next = (n: number, dir: number) => {
			const cx = n % w;
			if (dir === 0)
				return cx + 1 < w ? n + 1 : -1;
			if (dir === 2)
				return cx > 0 ? n - 1 : -1;
			if (dir === 1)
				return n + w < size ? n + w : -1;
			return n - w >= 0 ? n - w : -1;
		};
		const body = new Uint8Array(size);
		const pinAt = new Int32Array(size);
		const vertex = new Int32Array(size);
		const hs = new Int32Array(size);
		const vs = new Int32Array(size);
		const reserved = new Int32Array(size);
		const ray = new Int32Array(size);
		/** 要走线的脚，引出的那一小段留给它自己 */
		const keep = new Int32Array(size);
		const mark = (arr: Int32Array, n: number, id: number) => {
			if (n >= 0)
				arr[n] = arr[n] === 0 || arr[n] === id ? id : MULTI;
		};
		const fill = (r: Rect, visit: (n: number) => void) => {
			for (let x = Math.ceil(r[0] / GRID) * GRID; x <= r[2]; x += GRID) {
				for (let y = Math.ceil(r[1] / GRID) * GRID; y <= r[3]; y += GRID) {
					const n = node([x, y]);
					if (n >= 0)
						visit(n);
				}
			}
		};
		const walk = (a: Point, b: Point) => {
			const out: number[] = [];
			const dx = Math.sign(b[0] - a[0]) * GRID;
			const dy = Math.sign(b[1] - a[1]) * GRID;
			for (let p: Point = [a[0], a[1]]; ; p = [p[0] + dx, p[1] + dy]) {
				out.push(node(p));
				if (p[0] === b[0] && p[1] === b[1])
					break;
			}
			return out;
		};

		const ids = new Map<string, number>();
		const idOf = (c: string) => {
			if (!ids.has(c))
				ids.set(c, ids.size + 1);
			return ids.get(c)!;
		};
		const netOf = new Map<number, string>();
		const segsOf = new Map<number, Array<[Point, Point]>>();
		const addSegment = (id: number, a: Point, b: Point) => {
			if (a[0] === b[0] && a[1] === b[1])
				return;
			segsOf.set(id, [...segsOf.get(id) ?? [], [a, b]]);
			const nodes = walk(a, b);
			const lane = a[1] === b[1] ? hs : vs;
			for (const [k, n] of nodes.entries()) {
				if (!k || k === nodes.length - 1)
					mark(vertex, n, id);
				else mark(lane, n, id);
			}
		};
		const split = (id: number, p: Point) => {
			const list = segsOf.get(id) ?? [];
			const index = list.findIndex(([a, b]) => between(p, a, b) && !same(p, a) && !same(p, b));
			if (index < 0)
				return;
			const [a, b] = list[index]!;
			list.splice(index, 1, [a, p], [p, b]);
			mark(vertex, node(p), id);
		};

		for (const l of all)
			fill(l.placed.body, (n) => { body[n] = 1; });
		interface PinEntry { n: number; dir: number; pin: PinInfo; part: number }
		const pinsOf = new Map<number, PinEntry[]>();
		for (const [i, l] of all.entries()) {
			for (const p of l.placed.pins) {
				const net = parts[i]!.nets[p.number];
				const n = node([p.x, p.y]);
				if (!net) {
					mark(pinAt, n, MULTI);
					continue;
				}
				const id = idOf(find(key(i, p.number)));
				netOf.set(id, net);
				mark(pinAt, n, id);
				pinsOf.set(id, [...pinsOf.get(id) ?? [], { n, dir: norm(p.rotation) / 90, pin: p, part: i }]);
				for (let m = n, guard = 0; m >= 0 && body[m] && guard < 100; m = next(m, norm(p.rotation) / 90), guard++)
					mark(ray, m, id);
				for (let m = next(n, norm(p.rotation) / 90), k = GRID; m >= 0 && k <= (anchor[i] ? STUB : LEAD); m = next(m, norm(p.rotation) / 90), k += GRID)
					mark(keep, m, id);
			}
		}
		const flags: PlannedFlag[] = all.flatMap(l => l.flags);
		const labels: PlannedLabel[] = all.flatMap(l => l.labels);
		for (const l of all) {
			for (const s of l.segs)
				addSegment(idOf(s.c), s.a, s.b);
			for (const r of l.reserves)
				fill(r.rect, n => mark(reserved, n, idOf(r.c)));
		}

		const foreign = (v: number, id: number) => v !== 0 && v !== id;
		/** 一簇里已经连在一起的几块 */
		const pieces = (id: number) => {
			const up = new Map<number, number>();
			const root = (n: number): number => {
				let r = n;
				while (up.has(r) && up.get(r) !== r)
					r = up.get(r)!;
				return r;
			};
			const join = (a: number, b: number) => {
				up.set(root(b), root(a));
			};
			const own = new Set<number>();
			for (const [a, b] of segsOf.get(id) ?? []) {
				const nodes = walk(a, b);
				for (const n of nodes)
					own.add(n);
				for (let k = 1; k < nodes.length; k++)
					join(nodes[0]!, nodes[k]!);
			}
			for (const p of pinsOf.get(id) ?? [])
				own.add(p.n);
			const groups = new Map<number, { nodes: Set<number>; pins: PinEntry[] }>();
			for (const n of own) {
				const r = root(n);
				if (!groups.has(r))
					groups.set(r, { nodes: new Set(), pins: [] });
				groups.get(r)!.nodes.add(n);
			}
			for (const p of pinsOf.get(id) ?? [])
				groups.get(root(p.n))!.pins.push(p);
			return [...groups.values()];
		};

		const search = (id: number, from: { nodes: Set<number>; pins: PinEntry[] }, tree: Set<number>, treePins: Map<number, number>): number[] | undefined => {
			const states = size * 5;
			const cost = new Float64Array(states).fill(Infinity);
			const prev = new Int32Array(states).fill(-1);
			const goal = new Uint8Array(states);
			const heap = new Heap();
			const wired = new Set((segsOf.get(id) ?? []).flatMap(([a, b]) => walk(a, b)));
			const forced = new Map(from.pins.filter(p => !wired.has(p.n)).map(p => [p.n, p.dir]));
			for (const n of from.nodes) {
				if (foreign(hs[n]!, id) || foreign(vs[n]!, id))
					continue;
				cost[n * 5 + 4] = 0;
				heap.push(n * 5 + 4, 0);
			}
			const target = (n: number, dir: number) => {
				if (!tree.has(n) || foreign(hs[n]!, id) || foreign(vs[n]!, id))
					return false;
				const pd = treePins.get(n);
				return pd === undefined || pd === (dir + 2) % 4;
			};
			const enter = (n: number, dir: number) => {
				if (body[n] && ray[n] !== id)
					return false;
				if (pinAt[n] || vertex[n] || reserved[n] || foreign(keep[n]!, id))
					return false;
				const along = dir % 2 === 0 ? hs : vs;
				const across = dir % 2 === 0 ? vs : hs;
				return !along[n] && across[n] !== id && across[n] !== MULTI;
			};
			const near = (n: number) => {
				let extra = 0;
				for (let dir = 0; dir < 4; dir++) {
					const m = next(n, dir);
					if (m >= 0 && (foreign(pinAt[m]!, id) || foreign(vertex[m]!, id)))
						extra += 2;
				}
				return extra;
			};
			while (heap.size) {
				const [s, c] = heap.pop();
				if (c > cost[s]!)
					continue;
				if (goal[s]) {
					const path: number[] = [];
					for (let t = s; t >= 0; t = prev[t]!)
						path.push(Math.floor(t / 5));
					return path.reverse();
				}
				const n = Math.floor(s / 5);
				const d = s % 5;
				const crossing = d < 4 && foreign((d % 2 === 0 ? vs : hs)[n]!, id);
				const dirs = crossing ? [d] : d === 4 && forced.has(n) ? [forced.get(n)!] : [0, 1, 2, 3].filter(x => d === 4 || x !== (d + 2) % 4);
				for (const dir of dirs) {
					const m = next(n, dir);
					if (m < 0 || from.nodes.has(m))
						continue;
					const t = m * 5 + dir;
					const bend = d < 4 && dir !== d ? BEND : 0;
					if (target(m, dir)) {
						const total = c + 1 + bend;
						if (total < cost[t]!) {
							cost[t] = total;
							prev[t] = s;
							goal[t] = 1;
							heap.push(t, total);
						}
						continue;
					}
					if (!enter(m, dir))
						continue;
					const across = dir % 2 === 0 ? vs : hs;
					const total = c + 1 + bend + (foreign(across[m]!, id) ? CROSS : 0) + near(m);
					if (total < cost[t]!) {
						cost[t] = total;
						prev[t] = s;
						heap.push(t, total);
					}
				}
			}
			return undefined;
		};

		const choose = (id: number, piece: { pins: PinEntry[] }) => {
			const net = netOf.get(id)!;
			const kind = kindOf(net) ?? 'label';
			const wired = new Set((segsOf.get(id) ?? []).flatMap(([a, b]) => walk(a, b)));
			const clean = (t: Terminal) => t.segs.every(([a, b]) => walk(a, b).every(n => n >= 0 && !foreign(pinAt[n]!, id) && !foreign(vertex[n]!, id) && !foreign(hs[n]!, id) && !foreign(vs[n]!, id) && (!body[n] || ray[n] === id || wired.has(n))));
			const roomy = (t: Terminal) => {
				let free = true;
				fill(t.reserve, (n) => {
					if (body[n] || foreign(pinAt[n]!, id) || foreign(vertex[n]!, id) || foreign(hs[n]!, id) || foreign(vs[n]!, id) || foreign(reserved[n]!, id))
						free = false;
				});
				return free;
			};
			const options = [...piece.pins].sort((a, b) => Number(wired.has(a.n)) - Number(wired.has(b.n)));
			const tries = options.flatMap(p => [STUB, LEAD, STUB + LEAD, STUB * 2, STUB * 3].map(length => ({ p, t: terminal(p.pin, net, kind, all[p.part]!.placed.pins, length, !!parts[p.part]!.connector) })));
			const best = tries.find(o => clean(o.t) && roomy(o.t));
			return { pick: best ?? tries.find(o => clean(o.t)) ?? tries[0]!, fits: !!best, wired };
		};

		const fallback = (id: number, piece: { pins: PinEntry[] }, quiet = false) => {
			const net = netOf.get(id)!;
			const kind = kindOf(net) ?? 'label';
			const { pick, wired } = choose(id, piece);
			for (const [n, [a, b]] of pick.t.segs.entries()) {
				if (n || !walk(a, b).every(k => wired.has(k)))
					addSegment(id, a, b);
			}
			const end = pick.t.label?.at ?? pick.t.flag?.at;
			if (end)
				split(id, end);
			fill(pick.t.reserve, n => mark(reserved, n, id));
			if (pick.t.flag)
				flags.push(pick.t.flag);
			if (pick.t.label)
				labels.push(pick.t.label);
			if (!quiet)
				warnings.push(`${net} 有一段在块内没走通，改挂${kind === 'label' ? '网络标签' : '电源/地符号'}`);
		};

		const detour = (id: number, path: number[], corners: Point[]): boolean => {
			const a = corners[0]!;
			const b = corners.at(-1)!;
			const direct = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
			let length = 0;
			for (let k = 1; k < corners.length; k++)
				length += Math.abs(corners[k]![0] - corners[k - 1]![0]) + Math.abs(corners[k]![1] - corners[k - 1]![1]);
			const crosses = path.some((n, k) => k > 0 && k < path.length - 1 && (foreign(hs[n]!, id) || foreign(vs[n]!, id)));
			const bends = corners.length - 2;
			return length > direct * 1.5 + DETOUR || bends >= 5 || (crosses && bends >= 3);
		};

		// 先连跨度小的簇，长的再绕开它们
		const span = (id: number) => {
			const ps = (pinsOf.get(id) ?? []).map(p => point(p.n));
			const b = box(ps.length ? ps : [[0, 0]]);
			return b[2] - b[0] + b[3] - b[1];
		};
		const clusters = [...pinsOf.keys()].sort((a, b) => span(a) - span(b));
		const relabelled = new Set<number>();
		for (const id of clusters) {
			const bits = pieces(id);
			if (bits.length < 2)
				continue;
			const owner = rep.get([...ids].find(([, v]) => v === id)![0]);
			const net = netOf.get(id)!;
			const labelled = labelAt.get(net);
			const start = bits.find(p => p.pins.some(e => [owner, labelled].includes(key(e.part, e.pin.number))))
				?? bits.find(p => p.pins.some(e => anchor[e.part] && !roles[e.part]!.up))
				?? bits[0]!;
			const tree = new Set(start.nodes);
			const treePins = new Map(start.pins.map(p => [p.n, p.dir]));
			const treeEntries = [...start.pins];
			let rest = bits.filter(p => p !== start);
			while (rest.length) {
				const distance = (p: { pins: PinEntry[] }) => {
					const late = p.pins.every(e => horizontal ? roles[e.part]!.up !== undefined : !anchor[e.part]) ? 1000 : 0;
					let best = Infinity;
					for (const e of p.pins) {
						const a = point(e.n);
						for (const n of tree) {
							const b = point(n);
							best = Math.min(best, Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]));
						}
					}
					return late + best;
				};
				const piece = rest.reduce((a, b) => distance(b) < distance(a) ? b : a);
				rest = rest.filter(p => p !== piece);
				const path = search(id, piece, tree, treePins);
				const net = netOf.get(id)!;
				const marked = input.railOf(net) ? flags.some(f => f.net === net) : labels.some(l => l.net === net);
				if (!path) {
					fallback(id, piece, relabelled.has(id));
					// 主干那头也要挂，只挂一头等于没接
					if (!marked)
						fallback(id, { pins: [...treeEntries] }, true);
					continue;
				}
				const corners = path.filter((n, k) => {
					if (!k || k === path.length - 1)
						return true;
					const a = point(path[k - 1]!);
					const b = point(n);
					const c = point(path[k + 1]!);
					return (a[0] === b[0]) !== (b[0] === c[0]);
				}).map(point);
				if (detour(id, path, corners) && choose(id, piece).fits && (marked || choose(id, { pins: [...treeEntries] }).fits)) {
					fallback(id, piece, true);
					relabelled.add(id);
					if (!marked)
						fallback(id, { pins: [...treeEntries] }, true);
					continue;
				}
				split(id, corners[0]!);
				split(id, corners.at(-1)!);
				for (let k = 1; k < corners.length; k++)
					addSegment(id, corners[k - 1]!, corners[k]!);
				for (const n of path)
					tree.add(n);
				for (const n of piece.nodes)
					tree.add(n);
				for (const p of piece.pins)
					treePins.set(p.n, p.dir);
				treeEntries.push(...piece.pins);
			}
		}

		// 每簇的线按连通分组，一组一次画出来
		const wires: PlannedWire[] = [];
		for (const [id, list] of segsOf) {
			const up = new Map<string, string>();
			const root = (k: string): string => {
				let r = k;
				while (up.has(r) && up.get(r) !== r)
					r = up.get(r)!;
				return r;
			};
			for (const [a, b] of list)
				up.set(root(String(b)), root(String(a)));
			const groups = new Map<string, Array<[Point, Point]>>();
			for (const line of list) {
				const r = root(String(line[0]));
				groups.set(r, [...groups.get(r) ?? [], line]);
			}
			for (const lines of groups.values())
				wires.push({ net: netOf.get(id)!, lines });
		}
		const placed = all.map(l => l.placed);
		const bounds = box([
			...items.flatMap(t => [[t.rect[0], t.rect[1]], [t.rect[2], t.rect[3]]] as Point[]),
			...wires.flatMap(wire => wire.lines.flat()),
			...[...labels.map(l => ahead(l.at, l.direction, 0, labelLength(l.net, GRID, CHAR), 5)), ...flags.map(flagRect)].flatMap(r => [[r[0], r[1]], [r[2], r[3]]] as Point[]),
		]);
		return { parts: placed, wires, flags, labels, bounds, warnings };
	}
}

function snap(value: number): number {
	return Math.round(value / GRID) * GRID;
}

function same(a: Point, b: Point): boolean {
	return a[0] === b[0] && a[1] === b[1];
}

/** p 在线段 ab 上（含端点） */
function between(p: Point, a: Point, b: Point): boolean {
	if (a[0] === b[0])
		return p[0] === a[0] && p[1] >= Math.min(a[1], b[1]) && p[1] <= Math.max(a[1], b[1]);
	if (a[1] === b[1])
		return p[1] === a[1] && p[0] >= Math.min(a[0], b[0]) && p[0] <= Math.max(a[0], b[0]);
	return false;
}

class Heap {
	private items: Array<[number, number]> = [];
	get size() {
		return this.items.length;
	}

	push(value: number, priority: number) {
		const items = this.items;
		items.push([value, priority]);
		for (let i = items.length - 1; i > 0;) {
			const up = (i - 1) >> 1;
			if (items[up]![1] <= items[i]![1])
				break;
			[items[up], items[i]] = [items[i]!, items[up]!];
			i = up;
		}
	}

	pop(): [number, number] {
		const items = this.items;
		const top = items[0]!;
		const last = items.pop()!;
		if (items.length) {
			items[0] = last;
			for (let i = 0; ;) {
				const l = i * 2 + 1;
				const r = l + 1;
				let m = i;
				if (l < items.length && items[l]![1] < items[m]![1])
					m = l;
				if (r < items.length && items[r]![1] < items[m]![1])
					m = r;
				if (m === i)
					break;
				[items[m], items[i]] = [items[i]!, items[m]!];
				i = m;
			}
		}
		return top;
	}
}

export function conflicts(plan: BlockPlan, nets: Array<Record<string, string>>): string[] {
	const out = new Set<string>();
	const points: Array<{ p: Point; net: string }> = [];
	plan.parts.forEach((part, i) => part.pins.forEach(pin => points.push({ p: [pin.x, pin.y], net: nets[i]?.[pin.number] ?? `#${i}.${pin.number}` })));
	const segs = plan.wires.flatMap(w => w.lines.map(([a, b]) => ({ net: w.net, a, b })));
	for (const s of segs)
		points.push({ p: s.a, net: s.net }, { p: s.b, net: s.net });
	for (const f of [...plan.flags, ...plan.labels])
		points.push({ p: f.at, net: f.net });
	for (const q of points) {
		for (const s of segs) {
			if (s.net !== q.net && between(q.p, s.a, s.b))
				out.add(`${q.net} 的 (${q.p.join(',')}) 碰到了 ${s.net} 的线`);
		}
	}
	const seen = new Map<string, string>();
	for (const q of points) {
		const k = q.p.join(',');
		const other = seen.get(k);
		if (other !== undefined && other !== q.net)
			out.add(`${q.net} 和 ${other} 在 (${k}) 碰头`);
		seen.set(k, q.net);
	}
	for (const [n, s] of segs.entries()) {
		for (const t of segs.slice(n + 1)) {
			if (s.net === t.net)
				continue;
			const overlap = (s.a[0] === s.b[0] && t.a[0] === t.b[0] && s.a[0] === t.a[0] && Math.max(Math.min(s.a[1], s.b[1]), Math.min(t.a[1], t.b[1])) < Math.min(Math.max(s.a[1], s.b[1]), Math.max(t.a[1], t.b[1])))
				|| (s.a[1] === s.b[1] && t.a[1] === t.b[1] && s.a[1] === t.a[1] && Math.max(Math.min(s.a[0], s.b[0]), Math.min(t.a[0], t.b[0])) < Math.min(Math.max(s.a[0], s.b[0]), Math.max(t.a[0], t.b[0])));
			if (overlap)
				out.add(`${s.net} 和 ${t.net} 的线重叠`);
		}
	}
	return [...out];
}

export function loose(plan: BlockPlan, nets: Array<Record<string, string>>): string[] {
	const up = new Map<string, string>();
	const root = (k: string): string => {
		let r = k;
		while (up.has(r) && up.get(r) !== r)
			r = up.get(r)!;
		return r;
	};
	for (const w of plan.wires) {
		for (const [a, b] of w.lines)
			up.set(root(String(b)), root(String(a)));
	}
	const marked = new Set([...plan.flags, ...plan.labels].map(m => `${m.net}@${root(String(m.at))}`));
	const groups = new Map<string, Map<string, string[]>>();
	for (const [i, part] of plan.parts.entries()) {
		for (const pin of part.pins) {
			const net = nets[i]?.[pin.number];
			if (!net)
				continue;
			const byRoot = groups.get(net) ?? new Map<string, string[]>();
			const r = root(String([pin.x, pin.y]));
			byRoot.set(r, [...byRoot.get(r) ?? [], `器件 ${i + 1} 的 ${pin.number} 脚`]);
			groups.set(net, byRoot);
		}
	}
	return [...groups].flatMap(([net, byRoot]) => byRoot.size < 2 ? [] : [...byRoot].filter(([r]) => !marked.has(`${net}@${r}`)).map(([, pins]) => `${pins.join('、')} 没接到 ${net}`));
}

export function nextSlot(size: Point, frames: Rect[], area: Rect, blocked: Rect[], gap = GROUP_GAP): Point | undefined {
	const spots: Point[] = [[area[0], area[3]]];
	for (const f of frames)
		spots.push([f[2] + gap, f[3]], [area[0], f[1] - gap]);
	const fits = ([x, y]: Point) => {
		const rect: Rect = [x, y - size[1], x + size[0], y];
		return rect[0] >= area[0] && rect[1] >= area[1] && rect[2] <= area[2] && rect[3] <= area[3]
			&& !blocked.some(b => hit(rect, b));
	};
	return spots
		.map(([x, y]) => [snap(x), snap(y)] as Point)
		.sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))
		.find(fits);
}

export function crowding(plan: BlockPlan): string[] {
	const marks = [
		...plan.labels.map(l => ({ what: `标签 ${l.net}`, rect: ahead(l.at, l.direction, 2, labelLength(l.net, GRID, CHAR), 3) })),
		...plan.flags.map(f => ({ what: `${f.kind === 'Power' ? '电源' : '地'}符号 ${f.net}`, rect: flagRect(f) })),
	];
	const out: string[] = [];
	const open = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
	for (const [i, m] of marks.entries()) {
		for (const [k, part] of plan.parts.entries()) {
			if (open(m.rect, part.body))
				out.push(`${m.what} 压在器件 ${k} 上`);
			if (part.pins.some(p => p.x > m.rect[0] && p.x < m.rect[2] && p.y > m.rect[1] && p.y < m.rect[3]))
				out.push(`${m.what} 压在器件 ${k} 的脚上`);
		}
		for (const w of plan.wires) {
			if (w.lines.some(([a, b]) => open(m.rect, [Math.min(a[0], b[0]) - 0.5, Math.min(a[1], b[1]) - 0.5, Math.max(a[0], b[0]) + 0.5, Math.max(a[1], b[1]) + 0.5])))
				out.push(`${m.what} 压在 ${w.net} 的线上`);
		}
		for (const other of marks.slice(i + 1)) {
			if (open(m.rect, other.rect))
				out.push(`${m.what} 和${other.what} 叠在一起`);
		}
	}
	return [...new Set(out)];
}

function flagRect(f: PlannedFlag): Rect {
	const [x, y] = f.at;
	const r = norm(f.rotation + (f.kind === 'Power' ? 0 : 180));
	return r === 0 ? [x - 8, y + 2, x + 8, y + 12] : r === 180 ? [x - 8, y - 12, x + 8, y - 2] : r === 90 ? [x - 12, y - 8, x - 2, y + 8] : [x + 2, y - 8, x + 12, y + 8];
}
