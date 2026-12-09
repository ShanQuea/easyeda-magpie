import type { RouteOutput } from './convert';
import type { StitchPad } from './pours';
import type { RouteProgress } from './run';
import type { RouteTask, SrjObstacle, SrjPoint } from './task';
import { inRings } from './pours';

const DIRS: Array<[number, number]> = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const MAX_CELLS = 1_500_000;
const VIA_FACTOR_STEP = 4;
const VIA_FACTOR_MAX = 64;
const DIAGONAL = 3;
const AGAINST = (1 + DIAGONAL) / 2;
const MAX_RIPS = 6;
const SAME_LAYER_LENGTH_RATIO = 1.25;
const SAME_LAYER_EXTRA_MM = 6;
const SAME_LAYER_EXTRA_BENDS = 2;

interface Pad { net: number; layers: number[]; rect: [number, number, number, number]; point: SrjPoint; landing?: StitchPad['landing'] }
interface GridPoint { layer: number; cell: number }
interface PathResult { path: GridPoint[]; blockers: Set<number>; reached: number; cost: number }
interface Route {
	net: number;
	cells: Array<{ layer: number; cell: number }>;
	vias: number[];
	paths: Array<Array<{ layer: number; cell: number }>>;
	shapes: number[];
	stubs: Array<{ layer: number; cell: number; at: [number, number] }>;
}
interface Cu { net: number; rect: boolean; x1: number; y1: number; x2: number; y2: number; r: number; fixed: boolean; alive: boolean; via?: boolean }

export class GridRun {
	readonly pitch: number;
	private readonly nx: number;
	private readonly ny: number;
	private readonly x0: number;
	private readonly y0: number;
	private readonly layerNames: string[];
	private readonly netNames: string[] = [''];
	private readonly own: Int32Array[];
	private readonly cu: Cu[] = [];
	private readonly buckets: Array<Map<number, number[]>>;
	private readonly bucket: number;
	private readonly routes = new Map<number, Route>();
	/** 铺铜网络焊盘的缝合线和过孔，固定不拆 */
	private readonly stitches: Route[] = [];
	private stitchPads: Pad[] = [];
	private readonly queue: number[];
	private readonly rips = new Map<number, number>();
	private readonly failed = new Set<number>();
	private readonly halfWidth = new Map<number, number>();
	private readonly minHalf = new Map<number, number>();
	private readonly points = new Map<number, Pad[]>();
	private readonly viaCost: number;
	private readonly allowed = new Map<number, Set<number>>();
	private readonly viaFactor = new Map<number, number>();
	private readonly maxVias = new Map<number, number>();
	private readonly waypoints = new Map<number, Pad[]>();
	private readonly keepouts: Array<{ box: [number, number, number, number]; layers: Set<number>; nets?: Set<number> }> = [];
	private readonly avoid: Array<{ box: [number, number, number, number]; layer: number; except: Set<number>; pins: Map<number, Array<[number, number]>>; escape: number }> = [];
	private readonly against: Array<'x' | 'y' | undefined>;
	private readonly turnCost: number[];
	private readonly layerCost: number[];
	private started = 0;
	private spent = 0;
	stopped = false;

	constructor(readonly task: RouteTask) {
		const srj = task.srj;
		const clearance = task.clearance;
		this.pitch = (srj.minTraceWidth + clearance) / 2;
		const b = srj.bounds;
		const cells = ((b.maxX - b.minX) / this.pitch + 1) * ((b.maxY - b.minY) / this.pitch + 1);
		if (cells > MAX_CELLS)
			this.pitch *= Math.sqrt(cells / MAX_CELLS);
		const p = this.pitch;
		this.x0 = b.minX;
		this.y0 = b.minY;
		this.nx = Math.floor((b.maxX - b.minX) / p) + 1;
		this.ny = Math.floor((b.maxY - b.minY) / p) + 1;
		this.layerNames = layerNames(task);
		const n = this.nx * this.ny;
		const L = this.layerNames.length;
		this.own = Array.from({ length: L }, () => new Int32Array(n));
		this.buckets = Array.from({ length: L }, () => new Map());
		this.bucket = 8 * p;

		const idOf = new Map<string, number>();
		const id = (name: string) => {
			if (!idOf.has(name)) {
				idOf.set(name, this.netNames.length);
				this.netNames.push(name);
			}
			return idOf.get(name)!;
		};
		for (const c of srj.connections) {
			const net = id(c.name);
			this.halfWidth.set(net, c.nominalTraceWidth / 2);
			this.minHalf.set(net, Math.min(c.nominalTraceWidth, Math.max(srj.minTraceWidth, c.minTraceWidth ?? 0)) / 2);
		}
		for (const o of srj.obstacles) {
			const net = o.connectedTo[0] ? id(o.connectedTo[0]) : -1;
			const layers = o.layers.map(l => this.layerNames.indexOf(l)).filter(l => l >= 0);
			this.add({ net, rect: true, x1: o.center.x - o.width / 2, y1: o.center.y - o.height / 2, x2: o.center.x + o.width / 2, y2: o.center.y + o.height / 2, r: 0, fixed: true, alive: true }, layers);
			if (net > 0)
				this.stamp(o, net, this.own);
		}
		for (const c of srj.connections) {
			const net = id(c.name);
			this.points.set(net, c.pointsToConnect.map(pt => this.padOf(pt, net, srj.obstacles)));
		}

		this.stitchPads = task.stitch.map(st => ({ ...this.padOf({ x: st.x, y: st.y, layer: st.layer }, id(st.net), srj.obstacles), landing: st.landing }));
		for (const pd of this.stitchPads) {
			if (!this.halfWidth.has(pd.net))
				this.halfWidth.set(pd.net, srj.nominalTraceWidth / 2);
		}

		const st = task.strategy ?? {};
		const layerIndex = (names: string[] | undefined) => new Set((names ?? this.layerNames).map(l => this.layerNames.indexOf(l)).filter(l => l >= 0));
		for (const [name, rule] of Object.entries(st.nets ?? {})) {
			if (!idOf.has(name))
				continue;
			const net = idOf.get(name)!;
			if (rule.layers?.length)
				this.allowed.set(net, layerIndex(rule.layers));
			if (rule.maxVias !== undefined)
				this.maxVias.set(net, rule.maxVias);
			if (rule.waypoints?.length) {
				const layers = [...this.allowed.get(net) ?? layerIndex(undefined)];
				this.waypoints.set(net, rule.waypoints.map(([x, y]) => ({ net, layers, rect: [x, y, x, y], point: { x, y, layers: layers.map(l => this.layerNames[l]!) } })));
			}
		}
		for (const k of st.keepouts ?? [])
			this.keepouts.push({ box: k.box, layers: layerIndex(k.layers), ...k.nets?.length && { nets: new Set(k.nets.filter(n => idOf.has(n)).map(n => idOf.get(n)!)) } });
		for (const a of task.avoid ?? []) {
			if (!this.layerNames.includes(a.layer))
				continue;
			const pins = new Map<number, Array<[number, number]>>();
			for (const p of a.pins.filter(p => idOf.has(p.net)))
				pins.set(idOf.get(p.net)!, [...pins.get(idOf.get(p.net)!) ?? [], [p.x, p.y]]);
			this.avoid.push({ box: a.box, layer: this.layerNames.indexOf(a.layer), except: new Set(a.nets.filter(n => idOf.has(n)).map(n => idOf.get(n)!)), pins, escape: a.escape });
		}
		this.against = this.layerNames.map(l => st.directions?.[l] === 'horizontal' ? 'y' : st.directions?.[l] === 'vertical' ? 'x' : undefined);

		this.viaCost = Math.min(6, Math.max(3, 10 * task.viaDiameter));
		this.turnCost = [0, 2 * p, 10 * p, 55 * p, 1e9];
		this.layerCost = this.layerNames.map((_, i) => L === 2 && task.pour.length && i === L - 1 ? 1.3 : 1);

		const hpwl = (net: number) => {
			const pts = this.points.get(net)!.map(pd => pd.point);
			const xs = pts.map(q => q.x);
			const ys = pts.map(q => q.y);
			return Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys);
		};
		// 策略里点名先布的排最前
		const rank = (net: number) => {
			const i = st.order?.indexOf(this.netNames[net]!) ?? -1;
			return i < 0 ? Infinity : i;
		};
		this.queue = [...this.points.keys()].sort((a, b) => rank(a) - rank(b) || this.halfWidth.get(b)! - this.halfWidth.get(a)! || hpwl(a) - hpwl(b));
	}

	get done(): boolean {
		return this.stopped || (!this.queue.length && !this.stitchPads.length);
	}

	get error(): string | undefined {
		return undefined;
	}

	step(budget = 50): RouteProgress {
		const t0 = Date.now();
		this.started ||= t0;
		while (this.stitchPads.length && !this.stopped && Date.now() - t0 < budget)
			this.stitch(this.stitchPads.shift()!);
		while (!this.done && Date.now() - t0 < budget)
			this.routeNet(this.queue.shift()!);
		this.spent += Date.now() - t0;
		return this.progress();
	}

	progress(): RouteProgress {
		const total = this.points.size;
		if (this.stitchPads.length)
			return { phase: 'stitch', progress: 0, elapsed: this.spent, iterations: this.stitches.length };
		return { phase: this.done ? 'done' : 'gridRoute', progress: total ? this.routes.size / total : 1, elapsed: this.spent, iterations: this.routes.size };
	}

	stop(): void {
		this.stopped = true;
	}

	sketch(limit = Infinity): Array<Array<[number, number]>> {
		const out: Array<Array<[number, number]>> = [];
		for (const r of this.routes.values()) {
			for (const path of r.paths) {
				if (out.length >= limit)
					return out;
				out.push(path.map(s => this.xy(s.cell)));
			}
		}
		return out;
	}

	/** 布不通的网络（拆了好几次还是不行的） */
	get unrouted(): string[] {
		return [...this.failed].map(n => this.netNames[n]!);
	}

	output(): RouteOutput | undefined {
		const tracks: RouteOutput['tracks'] = [];
		const vias: RouteOutput['vias'] = [];
		for (const r of [...this.stitches, ...this.routes.values()]) {
			const net = this.netNames[r.net]!;
			const width = 2 * this.halfWidth.get(r.net)!;
			for (const path of r.paths) {
				for (const [layer, a, b] of runs(path)) {
					const [x1, y1] = this.xy(a);
					const [x2, y2] = this.xy(b);
					tracks.push({ net, layer: this.layerNames[layer] as never, x1, y1, x2, y2, width });
				}
			}
			for (const st of r.stubs) {
				const [x, y] = this.xy(st.cell);
				const [ax, ay] = st.at;
				const d = Math.min(Math.abs(ax - x), Math.abs(ay - y));
				const mid: [number, number] = [x + Math.sign(ax - x) * d, y + Math.sign(ay - y) * d];
				const layer = this.layerNames[st.layer] as never;
				for (const [p, q] of [[[x, y], mid], [mid, st.at]] as Array<[[number, number], [number, number]]>) {
					if (Math.hypot(q[0] - p[0], q[1] - p[1]) > 1e-6)
						tracks.push({ net, layer, x1: p[0], y1: p[1], x2: q[0], y2: q[1], width });
				}
			}
			for (const cell of r.vias) {
				const [x, y] = this.xy(cell);
				vias.push({ net, x, y, diameter: this.task.viaDiameter, drill: this.task.srj.minViaHoleDiameter });
			}
		}
		return { tracks, vias };
	}

	// ---- 布一个网络 ----

	private routeNet(net: number): void {
		this.failed.delete(net);
		const all = this.points.get(net)!;
		const route: Route = { net, cells: [], vias: [], paths: [], shapes: [], stubs: [] };
		const via = [...this.waypoints.get(net) ?? []];
		const away = (pd: Pad) => via.length ? Math.hypot(pd.point.x - via[0]!.point.x, pd.point.y - via[0]!.point.y) : 0;
		const first = all.reduce((best, pd) => away(pd) < away(best) ? pd : best, all[0]!);
		const pads = [first, ...all.filter(pd => pd !== first)];
		const tree = this.padCells(pads[0]!).filter(c => this.layerOk(net, c.layer));
		const left = pads.slice(1);
		const blockers = new Set<number>();
		let chain: Array<{ layer: number; cell: number }> | undefined;
		while (left.length || via.length) {
			const goal = via.length ? [via[0]!] : left;
			const origin = chain ?? tree;
			const direct = this.search(net, origin, goal, false);
			const found = direct ? this.preferSameLayer(net, origin, goal, direct) : this.search(net, origin, goal, true);
			const min = this.minHalf.get(net) ?? this.task.srj.minTraceWidth / 2;
			if (found && !this.task.preferFullWidth?.includes(this.netNames[net]!) && this.halfWidth.get(net)! > min + 1e-9) {
				const thin = this.search(net, origin, goal, false, min);
				if (thin && thin.cost + this.viaCost < found.cost) {
					this.halfWidth.set(net, min);
					this.routeNet(net);
					return;
				}
			}
			if (!found) {
				if (this.halfWidth.get(net)! > min + 1e-9) {
					this.halfWidth.set(net, min);
					this.routeNet(net);
					return;
				}
				this.failed.add(net);
				break;
			}
			for (const b of found.blockers)
				blockers.add(b);
			const reachedVia = via.length > 0;
			const [pad] = reachedVia ? via.splice(0, 1) : left.splice(found.reached, 1);
			chain = reachedVia ? [found.path.at(-1)!] : undefined;
			route.paths.push(found.path);
			const first = found.path[0]!;
			const last = found.path.at(-1)!;
			const from = pads.find(pd => !left.includes(pd) && pd !== pad && this.covers(pd, first));
			const isWaypoint = (pd?: Pad) => !!pd && !!this.waypoints.get(net)?.includes(pd);
			for (const [pd, st] of [[from, first], [pad, last]] as const) {
				if (pd && !isWaypoint(pd))
					route.stubs.push({ layer: st.layer, cell: st.cell, at: [(pd.rect[0] + pd.rect[2]) / 2, (pd.rect[1] + pd.rect[3]) / 2] });
			}
			for (const [i, st] of found.path.entries()) {
				tree.push(st);
				route.cells.push(st);
				const prev = found.path[i - 1];
				if (prev && prev.layer !== st.layer && !route.vias.includes(st.cell))
					route.vias.push(st.cell);
			}
			// 刚连上的焊盘整块都算树上的点
			tree.push(...this.padCells(pad!).filter(c => this.layerOk(net, c.layer)));
		}
		const max = this.maxVias.get(net);
		const factor = this.viaFactor.get(net) ?? 1;
		if (max !== undefined && route.vias.length > max && factor < VIA_FACTOR_MAX) {
			this.viaFactor.set(net, factor * VIA_FACTOR_STEP);
			this.routeNet(net);
			return;
		}
		// 挡路的拆掉，排到后面重布
		for (const b of blockers) {
			this.unroute(b);
			this.rips.set(b, (this.rips.get(b) ?? 0) + 1);
			if (!this.queue.includes(b))
				this.queue.push(b);
		}
		if (!route.paths.length)
			return;
		this.routes.set(net, route);
		this.mark(route, net);
	}

	private preferSameLayer(net: number, origin: GridPoint[], goals: Pad[], routed: PathResult): PathResult {
		if (!routed.path.some((point, i) => i > 0 && point.layer !== routed.path[i - 1]!.layer))
			return routed;
		const goal = goals[routed.reached]!;
		const start = origin.filter(point => goal.layers.includes(point.layer));
		if (!start.length)
			return routed;
		const routedShape = this.pathShape(routed.path);
		const maxLength = Math.min(routedShape.length * SAME_LAYER_LENGTH_RATIO, routedShape.length + SAME_LAYER_EXTRA_MM);
		const same = this.search(net, start, [goal], false, undefined, true, maxLength * DIAGONAL * Math.max(...this.layerCost));
		if (!same)
			return routed;
		const sameShape = this.pathShape(same.path);
		return sameShape.length <= maxLength + 1e-6 && sameShape.bends <= routedShape.bends + SAME_LAYER_EXTRA_BENDS
			? { ...same, reached: routed.reached }
			: routed;
	}

	private pathShape(path: GridPoint[]): { length: number; bends: number } {
		let length = 0;
		let bends = 0;
		let direction: number | undefined;
		for (let i = 1; i < path.length; i++) {
			const { cell, layer } = path[i]!;
			const previous = path[i - 1]!;
			if (layer !== previous.layer) {
				direction = undefined;
				continue;
			}
			const dx = cell % this.nx - previous.cell % this.nx;
			const dy = Math.floor(cell / this.nx) - Math.floor(previous.cell / this.nx);
			const next = dx + 3 * dy;
			length += Math.hypot(dx, dy) * this.pitch;
			if (direction !== undefined && direction !== next)
				bends++;
			direction = next;
		}
		return { length, bends };
	}

	private stitch(pad: Pad): void {
		const net = pad.net;
		const hw = this.halfWidth.get(net)!;
		const layer = pad.layers[0]!;
		const n = this.nx * this.ny;
		const dist = new Float64Array(n).fill(Infinity);
		const from = new Int32Array(n).fill(-1);
		const heap = new Heap();
		for (const st of this.padCells(pad)) {
			dist[st.cell] = 0;
			heap.push(st.cell, 0);
		}
		const viaOk = (cell: number) => {
			const [x, y] = this.xy(cell);
			return (!pad.landing || pad.landing.some(rings => inRings(rings, x, y))) && this.layerNames.every((_, l) => this.viaBlocked(net, l, cell, false, 0) === 0);
		};
		let end = -1;
		while (heap.size) {
			const cell = heap.pop()!;
			if (viaOk(cell)) {
				end = cell;
				break;
			}
			const x = cell % this.nx;
			for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
				const nx = x + dx;
				const next = cell + dy * this.nx + dx;
				if (nx < 0 || nx >= this.nx || next < 0 || next >= n)
					continue;
				const d = dist[cell]! + this.pitch;
				if (pad.landing && d > 2)
					continue;
				if (d >= dist[next]! || this.blockedBy(net, layer, next, hw) !== 0)
					continue;
				dist[next] = d;
				from[next] = cell;
				heap.push(next, d);
			}
		}
		if (end < 0)
			return;
		const path: Array<{ layer: number; cell: number }> = [];
		for (let c = end; c >= 0; c = from[c]!)
			path.unshift({ layer, cell: c });
		const at: [number, number] = [(pad.rect[0] + pad.rect[2]) / 2, (pad.rect[1] + pad.rect[3]) / 2];
		const route: Route = { net, cells: path, vias: [end], paths: path.length > 1 ? [path] : [], shapes: [], stubs: [{ layer, cell: path[0]!.cell, at }] };
		this.mark(route, net);
		for (const k of route.shapes)
			this.cu[k]!.fixed = true;
		this.stitches.push(route);
	}

	private search(net: number, tree: GridPoint[], left: Pad[], soft: boolean, width?: number, stayOnLayer = false, costLimit = Infinity): PathResult | undefined {
		const n = this.nx * this.ny;
		const L = this.layerNames.length;
		const g = new Float64Array(n * L).fill(Infinity);
		const from = new Int32Array(n * L).fill(-1);
		const dir = new Int8Array(n * L).fill(-1);
		const heap = new Heap();
		const targets = new Map<number, number>();
		for (const [i, pd] of left.entries()) {
			for (const st of this.padCells(pd).filter(c => this.layerOk(net, c.layer)))
				targets.set(st.layer * n + st.cell, i);
		}
		if (!targets.size)
			return undefined;
		const goals = left.map(pd => this.cellOf(pd.point.x, pd.point.y));
		const minLayer = Math.min(...this.layerCost);
		const h = (cell: number) => {
			const x = cell % this.nx;
			const y = (cell - x) / this.nx;
			let best = Infinity;
			for (const gc of goals) {
				const dx = Math.abs(gc % this.nx - x);
				const dy = Math.abs(Math.floor(gc / this.nx) - y);
				best = Math.min(best, (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)) * this.pitch * minLayer);
			}
			return best;
		};
		const hw = width ?? this.halfWidth.get(net)!;
		const ripCost = 50 * (this.nx + this.ny) * this.pitch;
		const costOf = (layer: number, cell: number): number => {
			const r = this.blockedBy(net, layer, cell, hw);
			if (r === 0)
				return 0;
			return soft && r > 0 && (this.rips.get(r) ?? 0) < MAX_RIPS ? ripCost : Infinity;
		};
		const seen = new Float64Array(n * L).fill(Number.NaN);
		const viaSeen = new Float64Array(n).fill(Number.NaN);
		const cost = (layer: number, cell: number): number => {
			const k = layer * n + cell;
			if (!Number.isNaN(seen[k]!))
				return seen[k]!;
			return (seen[k] = costOf(layer, cell));
		};
		const edgeSeen = new Float64Array(n * L * 4).fill(Number.NaN);
		const edge = (layer: number, a: number, d: number, b: number): number => {
			const [from, dd] = d < 4 ? [a, d] : [b, d - 4];
			const k = (layer * n + from) * 4 + dd;
			if (!Number.isNaN(edgeSeen[k]!))
				return edgeSeen[k]!;
			let v = 0;
			if (this.own[layer]![a] !== net || this.own[layer]![b] !== net) {
				const [x1, y1] = this.xy(a);
				const [x2, y2] = this.xy(b);
				const r = this.clearAt(net, layer, (x1 + x2) / 2, (y1 + y2) / 2, hw);
				v = r === 0 ? 0 : soft && r > 0 && (this.rips.get(r) ?? 0) < MAX_RIPS ? ripCost : Infinity;
			}
			return (edgeSeen[k] = v);
		};
		for (const s of tree) {
			const k = s.layer * n + s.cell;
			if (g[k] === 0)
				continue;
			g[k] = 0;
			heap.push(k, h(s.cell));
		}
		let end = -1;
		while (heap.size) {
			const k = heap.pop();
			if (targets.has(k)) {
				end = k;
				break;
			}
			const layer = Math.floor(k / n);
			const cell = k - layer * n;
			const x = cell % this.nx;
			const y = (cell - x) / this.nx;
			const d0 = dir[k]!;
			for (let d = 0; d < 8; d++) {
				const [dx, dy] = DIRS[d]!;
				const xx = x + dx;
				const yy = y + dy;
				if (xx < 0 || yy < 0 || xx >= this.nx || yy >= this.ny)
					continue;
				const c2 = yy * this.nx + xx;
				const k2 = layer * n + c2;
				let extra = cost(layer, c2);
				if (extra === Infinity)
					continue;
				extra = Math.max(extra, edge(layer, cell, d, c2));
				if (extra === Infinity)
					continue;
				const turn = d0 < 0 ? 0 : this.turnCost[Math.min(Math.abs(d - d0), 8 - Math.abs(d - d0))]!;
				const against = this.against[layer] === 'x' ? dx && !dy : this.against[layer] === 'y' ? dy && !dx : false;
				const step = (dx && dy ? Math.SQRT2 * DIAGONAL : against ? AGAINST : 1) * this.pitch * this.layerCost[layer]!;
				const g2 = g[k]! + step + turn + extra;
				if (g2 >= g[k2]!)
					continue;
				const estimate = g2 + h(c2);
				if (estimate <= costLimit) {
					g[k2] = g2;
					from[k2] = k;
					dir[k2] = d;
					heap.push(k2, estimate);
				}
			}
			// 换层：同一格打过孔，各层都要放得下
			if (stayOnLayer)
				continue;
			for (let l2 = 0; l2 < L; l2++) {
				if (l2 === layer || !this.layerOk(net, l2) || this.maxVias.get(net) === 0)
					continue;
				const k2 = l2 * n + cell;
				let extra = viaSeen[cell]!;
				if (Number.isNaN(extra)) {
					extra = 0;
					for (let l = 0; l < L && extra !== Infinity; l++)
						extra = Math.max(extra, this.viaBlocked(net, l, cell, soft, ripCost));
					viaSeen[cell] = extra;
				}
				if (extra === Infinity)
					continue;
				const g2 = g[k]! + this.viaCost * (this.viaFactor.get(net) ?? 1) + extra;
				if (g2 < g[k2]!) {
					g[k2] = g2;
					from[k2] = k;
					dir[k2] = -1;
					heap.push(k2, g2 + h(cell));
				}
			}
		}
		if (end < 0)
			return undefined;
		const path: Array<{ layer: number; cell: number }> = [];
		for (let k = end; k >= 0; k = from[k]!) {
			const layer = Math.floor(k / n);
			path.push({ layer, cell: k - layer * n });
		}
		path.reverse();
		const blockers = new Set<number>();
		if (soft) {
			for (const [i, st] of path.entries()) {
				const via = i > 0 && path[i - 1]!.layer !== st.layer;
				this.collectBlockers(net, via ? -1 : st.layer, st.cell, via ? this.task.viaDiameter / 2 : hw, blockers);
			}
		}
		return { path, blockers, reached: targets.get(end)!, cost: g[end]! };
	}

	private blockedBy(net: number, layer: number, cell: number, hw: number): number {
		if (this.own[layer]![cell] === net)
			return 0;
		const [x, y] = this.xy(cell);
		if (this.inKeepout(net, layer, x, y, hw) || this.inRing(net, layer, x, y))
			return -1;
		return this.clearAt(net, layer, x, y, hw);
	}

	private viaBlocked(net: number, layer: number, cell: number, soft: boolean, ripCost: number): number {
		if (this.own[layer]![cell] === net)
			return Infinity;
		const [x, y] = this.xy(cell);
		// 中心在盘外、边压到盘上也算盘中孔
		if (this.onOwnPad(net, layer, x, y, this.task.viaDiameter / 2) || this.nearVia(layer, x, y) || this.inKeepout(net, layer, x, y, this.task.viaDiameter / 2) || this.inRing(net, layer, x, y))
			return Infinity;
		const r = this.clearAt(net, layer, x, y, this.task.viaDiameter / 2);
		return r === 0 ? 0 : soft && r > 0 && (this.rips.get(r) ?? 0) < MAX_RIPS ? ripCost : Infinity;
	}

	private clearAt(net: number, layer: number, x: number, y: number, r: number, into?: Set<number>): number {
		const b = this.task.srj.bounds;
		if (x - r < b.minX - 1e-9 || x + r > b.maxX + 1e-9 || y - r < b.minY - 1e-9 || y + r > b.maxY + 1e-9)
			return -1;
		const reach = r + this.task.clearance;
		const B = this.bucket;
		const grid = this.buckets[layer]!;
		let rip = 0;
		for (let i = Math.floor((x - reach) / B); i <= Math.floor((x + reach) / B); i++) {
			for (let j = Math.floor((y - reach) / B); j <= Math.floor((y + reach) / B); j++) {
				for (const k of grid.get(i * 100003 + j) ?? []) {
					const c = this.cu[k]!;
					if (!c.alive || c.net === net || distance(c, x, y) >= reach - 1e-9)
						continue;
					if (c.fixed)
						return -1;
					rip = c.net;
					into?.add(c.net);
				}
			}
		}
		return rip;
	}

	private inRing(net: number, layer: number, x: number, y: number): boolean {
		for (const a of this.avoid) {
			if (a.layer !== layer || a.except.has(net) || x <= a.box[0] || x >= a.box[2] || y <= a.box[1] || y >= a.box[3])
				continue;
			if (!(a.pins.get(net) ?? []).some(([px, py]) => Math.hypot(px - x, py - y) <= a.escape))
				return true;
		}
		return false;
	}

	private layerOk(net: number, layer: number): boolean {
		return this.allowed.get(net)?.has(layer) ?? true;
	}

	private inKeepout(net: number, layer: number, x: number, y: number, r: number): boolean {
		for (const k of this.keepouts) {
			if (!k.layers.has(layer) || (k.nets && !k.nets.has(net)))
				continue;
			const [x1, y1, x2, y2] = k.box;
			if (Math.hypot(Math.max(0, x1 - x, x - x2), Math.max(0, y1 - y, y - y2)) < r - 1e-9)
				return true;
		}
		return false;
	}

	private nearVia(layer: number, x: number, y: number): boolean {
		const reach = this.task.srj.minViaHoleDiameter + this.task.holeToHole;
		const B = this.bucket;
		const grid = this.buckets[layer]!;
		for (let i = Math.floor((x - reach) / B); i <= Math.floor((x + reach) / B); i++) {
			for (let j = Math.floor((y - reach) / B); j <= Math.floor((y + reach) / B); j++) {
				for (const k of grid.get(i * 100003 + j) ?? []) {
					const c = this.cu[k]!;
					if (c.alive && c.via && Math.hypot(c.x1 - x, c.y1 - y) < reach - 1e-9)
						return true;
				}
			}
		}
		return false;
	}

	private onOwnPad(net: number, layer: number, x: number, y: number, r: number): boolean {
		const B = this.bucket;
		const grid = this.buckets[layer]!;
		for (let i = Math.floor((x - r) / B); i <= Math.floor((x + r) / B); i++) {
			for (let j = Math.floor((y - r) / B); j <= Math.floor((y + r) / B); j++) {
				for (const k of grid.get(i * 100003 + j) ?? []) {
					const c = this.cu[k]!;
					if (c.alive && c.fixed && c.rect && c.net === net && distance(c, x, y) < r - 1e-9)
						return true;
				}
			}
		}
		return false;
	}

	private collectBlockers(net: number, layer: number, cell: number, r: number, into: Set<number>): void {
		const [x, y] = this.xy(cell);
		for (const l of layer < 0 ? this.layerNames.map((_, i) => i) : [layer])
			this.clearAt(net, l, x, y, r, into);
	}

	private mark(route: Route, net: number): void {
		const hw = this.halfWidth.get(net)!;
		for (const path of route.paths) {
			for (const [layer, a, b] of runs(path)) {
				const [x1, y1] = this.xy(a);
				const [x2, y2] = this.xy(b);
				route.shapes.push(this.add({ net, rect: false, x1, y1, x2, y2, r: hw, fixed: false, alive: true }, [layer]));
			}
		}
		for (const cell of route.vias) {
			const [x, y] = this.xy(cell);
			route.shapes.push(this.add({ net, rect: false, x1: x, y1: y, x2: x, y2: y, r: this.task.viaDiameter / 2, fixed: false, alive: true, via: true }, this.layerNames.map((_, i) => i)));
		}
	}

	private unroute(net: number): void {
		const r = this.routes.get(net);
		if (!r)
			return;
		this.routes.delete(net);
		for (const k of r.shapes)
			this.cu[k]!.alive = false;
	}

	private add(c: Cu, layers: number[]): number {
		const k = this.cu.push(c) - 1;
		const grow = c.rect ? 0 : c.r;
		const B = this.bucket;
		for (const l of layers) {
			const grid = this.buckets[l]!;
			for (let i = Math.floor((Math.min(c.x1, c.x2) - grow) / B); i <= Math.floor((Math.max(c.x1, c.x2) + grow) / B); i++) {
				for (let j = Math.floor((Math.min(c.y1, c.y2) - grow) / B); j <= Math.floor((Math.max(c.y1, c.y2) + grow) / B); j++) {
					const key = i * 100003 + j;
					const list = grid.get(key);
					if (list)
						list.push(k);
					else grid.set(key, [k]);
				}
			}
		}
		return k;
	}

	// ---- 几何 ----

	private readonly discs = new Map<number, Array<[number, number]>>();
	private disc(r: number): Array<[number, number]> {
		const key = Math.round(r * 1e4);
		let d = this.discs.get(key);
		if (!d) {
			const k = Math.ceil(r / this.pitch);
			d = [];
			for (let i = -k; i <= k; i++) {
				for (let j = -k; j <= k; j++) {
					if (Math.hypot(i, j) * this.pitch <= r + 1e-9)
						d.push([i, j]);
				}
			}
			this.discs.set(key, d);
		}
		return d;
	}

	private at(cell: number, dx: number, dy: number): number {
		const x = cell % this.nx + dx;
		const y = Math.floor(cell / this.nx) + dy;
		return x < 0 || y < 0 || x >= this.nx || y >= this.ny ? -1 : y * this.nx + x;
	}

	private xy(cell: number): [number, number] {
		const x = cell % this.nx;
		return [this.x0 + x * this.pitch, this.y0 + (cell - x) / this.nx * this.pitch];
	}

	private cellOf(x: number, y: number): number {
		const i = Math.min(this.nx - 1, Math.max(0, Math.round((x - this.x0) / this.pitch)));
		const j = Math.min(this.ny - 1, Math.max(0, Math.round((y - this.y0) / this.pitch)));
		return j * this.nx + i;
	}

	/** 焊盘盖住的格写上网络号 */
	private stamp(o: SrjObstacle, net: number, into: Int32Array[]): void {
		const layers = o.layers.map(l => this.layerNames.indexOf(l)).filter(l => l >= 0);
		const i1 = Math.max(0, Math.ceil((o.center.x - o.width / 2 - this.x0) / this.pitch));
		const i2 = Math.min(this.nx - 1, Math.floor((o.center.x + o.width / 2 - this.x0) / this.pitch));
		const j1 = Math.max(0, Math.ceil((o.center.y - o.height / 2 - this.y0) / this.pitch));
		const j2 = Math.min(this.ny - 1, Math.floor((o.center.y + o.height / 2 - this.y0) / this.pitch));
		for (const l of layers) {
			for (let j = j1; j <= j2; j++) {
				for (let i = i1; i <= i2; i++)
					into[l]![j * this.nx + i] = net;
			}
		}
	}

	private padOf(pt: SrjPoint, net: number, obstacles: SrjObstacle[]): Pad {
		const layers = (pt.layers ?? [pt.layer!]).map(l => this.layerNames.indexOf(l)).filter(l => l >= 0);
		const away = (o: SrjObstacle) => Math.hypot(Math.max(0, Math.abs(o.center.x - pt.x) - o.width / 2), Math.max(0, Math.abs(o.center.y - pt.y) - o.height / 2));
		const mine = obstacles.filter(o => o.connectedTo[0] === this.netNames[net]);
		const o = mine.length ? mine.reduce((best, x) => away(x) < away(best) ? x : best) : undefined;
		const rect: [number, number, number, number] = o
			? [o.center.x - o.width / 2, o.center.y - o.height / 2, o.center.x + o.width / 2, o.center.y + o.height / 2]
			: [pt.x, pt.y, pt.x, pt.y];
		return { net, layers, rect, point: pt };
	}

	private covers(pd: Pad, st: { layer: number; cell: number }): boolean {
		return this.padCells(pd).some(c => c.layer === st.layer && c.cell === st.cell);
	}

	private padCells(pd: Pad): Array<{ layer: number; cell: number }> {
		const out: Array<{ layer: number; cell: number }> = [];
		const [x1, y1, x2, y2] = pd.rect;
		const i1 = Math.max(0, Math.ceil((x1 - this.x0) / this.pitch));
		const i2 = Math.min(this.nx - 1, Math.floor((x2 - this.x0) / this.pitch));
		const j1 = Math.max(0, Math.ceil((y1 - this.y0) / this.pitch));
		const j2 = Math.min(this.ny - 1, Math.floor((y2 - this.y0) / this.pitch));
		for (const layer of pd.layers) {
			for (let j = j1; j <= j2; j++) {
				for (let i = i1; i <= i2; i++)
					out.push({ layer, cell: j * this.nx + i });
			}
			if (i1 > i2 || j1 > j2)
				out.push({ layer, cell: this.cellOf(pd.point.x, pd.point.y) });
		}
		return out;
	}
}

function runs(path: Array<{ layer: number; cell: number }>): Array<[number, number, number]> {
	const out: Array<[number, number, number]> = [];
	let i = 0;
	while (i < path.length) {
		let j = i;
		while (j + 1 < path.length && path[j + 1]!.layer === path[i]!.layer)
			j++;
		let start = i;
		for (let k = i + 2; k <= j + 1; k++) {
			if (k <= j && path[k]!.cell - path[k - 1]!.cell === path[start + 1]!.cell - path[start]!.cell)
				continue;
			if (k - 1 > start)
				out.push([path[i]!.layer, path[start]!.cell, path[k - 1]!.cell]);
			start = k - 1;
		}
		i = j + 1;
	}
	return out;
}

/** 点到铜边的距离（在铜里面是 0） */
function distance(c: Cu, x: number, y: number): number {
	if (c.rect)
		return Math.hypot(Math.max(0, c.x1 - x, x - c.x2), Math.max(0, c.y1 - y, y - c.y2));
	const dx = c.x2 - c.x1;
	const dy = c.y2 - c.y1;
	const len2 = dx * dx + dy * dy;
	const t = len2 ? Math.max(0, Math.min(1, ((x - c.x1) * dx + (y - c.y1) * dy) / len2)) : 0;
	return Math.max(0, Math.hypot(x - (c.x1 + t * dx), y - (c.y1 + t * dy)) - c.r);
}

function layerNames(task: RouteTask): string[] {
	const count = Math.max(1, task.srj.layerCount);
	if (count === 1)
		return ['top'];
	return [
		'top',
		...Array.from({ length: Math.max(0, count - 2) }, (_, i) => `inner${i + 1}`),
		'bottom',
	];
}

/** 最小堆，键是格子编号、值是估价 */
class Heap {
	private keys: number[] = [];
	private vals: number[] = [];
	get size(): number {
		return this.keys.length;
	}

	push(k: number, v: number): void {
		const keys = this.keys;
		const vals = this.vals;
		let i = keys.length;
		keys.push(k);
		vals.push(v);
		while (i > 0) {
			const p = (i - 1) >> 1;
			if (vals[p]! <= v)
				break;
			keys[i] = keys[p]!;
			vals[i] = vals[p]!;
			i = p;
		}
		keys[i] = k;
		vals[i] = v;
	}

	pop(): number {
		const keys = this.keys;
		const vals = this.vals;
		const top = keys[0]!;
		const k = keys.pop()!;
		const v = vals.pop()!;
		const n = keys.length;
		if (n) {
			let i = 0;
			for (;;) {
				let c = 2 * i + 1;
				if (c >= n)
					break;
				if (c + 1 < n && vals[c + 1]! < vals[c]!)
					c++;
				if (vals[c]! >= v)
					break;
				keys[i] = keys[c]!;
				vals[i] = vals[c]!;
				i = c;
			}
			keys[i] = k;
			vals[i] = v;
		}
		return top;
	}
}
