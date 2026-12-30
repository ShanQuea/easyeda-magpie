import type { RouteOutput } from './convert';
import type { StitchPad } from './pours';
import type { RouteProgress } from './run';
import type { RouteTask, SrjObstacle, SrjPoint } from './task';
import { NECK_REACH } from './check';
import { inRings } from './pours';

const DIRS: Array<[number, number]> = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const DX = DIRS.map(d => d[0]);
const DY = DIRS.map(d => d[1]);
const MAX_CELLS = 1_500_000;
const VIA_FACTOR_STEP = 4;
const VIA_FACTOR_MAX = 64;
const DIAGONAL = 3;
const AGAINST = (1 + DIAGONAL) / 2;
const MAX_RIPS = 8;
const NECK_SLIM = 0.7;
const VIA_RETRIES = 6;
const ROUNDS = 10;
const STALE_ROUNDS = 4;
const ROUNDS_EFFORT = 2;
const EAGER = 1.2;
const YIELD_RIPS = 3;
const RIP_COST = 2;
const FIGHT_COST = 0.5;
const POCKET_CELLS = 6000;
const VIA_REACH = 2;
const OPEN_REACH = 8;
const POUR_GAP = 0.254;
const POUR_NECK = 0.15;
const TIDY_FACTOR = 3;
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
	stubs: Stub[];
}
interface Stub { layer: number; cell: number; at: [number, number]; room: number }
interface Cu { net: number; rect: boolean; x1: number; y1: number; x2: number; y2: number; r: number; fixed: boolean; alive: boolean; via?: boolean; layers?: number[] }

interface Work {
	g: Float64Array;
	from: Int32Array;
	dir: Int8Array;
	closed: Uint8Array;
	seen: Float32Array;
	via: Float32Array;
	edge: Float32Array;
	/** 这次碰过哪些格 */
	reached: Int32Array;
	looked: Int32Array;
}

export class GridRun {
	readonly pitch: number;
	private readonly nx: number;
	private readonly ny: number;
	private readonly x0: number;
	private readonly y0: number;
	private readonly layerNames: string[];
	private readonly netNames: string[] = [''];
	private readonly own: Int32Array[];
	private readonly fights: Uint16Array[];
	private readonly cu: Cu[] = [];
	private readonly buckets: Array<Array<number[] | undefined>>;
	private readonly drilled: Array<number[] | undefined>;
	private readonly ringed: Uint8Array[];
	private readonly bx: number;
	private readonly by: number;
	private readonly bnx: number;
	private readonly bny: number;
	private readonly work: Work;
	private readonly bucket: number;
	private readonly routes = new Map<number, Route>();
	/** 铺铜网络焊盘的缝合线和过孔，固定不拆 */
	private readonly stitches: Route[] = [];
	private stitchPads: Pad[] = [];
	private guard: Pad[] = [];
	/** 正在重布给过孔让路的线 */
	private yielding = false;
	private tidyQueue?: number[];
	private tidied = false;
	/** 正在理线：过孔加贵，不挤别人、不收窄 */
	private tidying = false;
	private readonly queue: number[];
	private readonly rips = new Map<number, number>();
	private readonly failed = new Set<number>();
	private readonly halfWidth = new Map<number, number>();
	private readonly minHalf = new Map<number, number>();
	/** 正在布的这根线已经打下的过孔（格子） */
	private ownVias: number[] = [];
	/** 这一次找路不许打孔的格子 */
	private readonly noVia = new Set<number>();
	/** 脚边那一小截已经再收细过的网络 */
	private readonly slim = new Set<number>();
	private readonly necks = new Map<number, Array<{ pad: Pad; half: number }>>();
	private readonly points = new Map<number, Pad[]>();
	private readonly viaCost: number;
	private readonly allowed = new Map<number, Set<number>>();
	private readonly viaFactor = new Map<number, number>();
	private readonly maxVias = new Map<number, number>();
	private readonly waypoints = new Map<number, Pad[]>();
	private readonly keepouts: Array<{ box: [number, number, number, number]; layers: Set<number>; nets?: Set<number> }> = [];
	private readonly avoid: Array<{ box: [number, number, number, number]; layer: number; except: Set<number>; pins: Map<number, Array<[number, number]>>; escape: number }> = [];
	private against: Array<'x' | 'y' | undefined>;
	private readonly turnCost: number[];
	private readonly layerCost: number[];
	private anyRip = false;
	private readonly hopeless = new Set<number>();
	private readonly order: number[];
	private readonly planHalf: Map<number, number>;
	/** 换过层方向、从头重来过一遍 */
	private retried = false;
	/** 抢输的已经又抢了几轮 */
	private round = 0;
	private readonly shielded = new Set<number>();
	private stale = 0;
	private visited = 0;
	private firstRound = 0;
	private best?: { routes: Map<number, Route>; failed: Set<number>; halfWidth: Map<number, number>; stitches: number };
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
		this.fights = Array.from({ length: L }, () => new Uint16Array(n));
		this.bucket = 8 * p;
		this.bx = Math.floor(b.minX / this.bucket) - 1;
		this.by = Math.floor(b.minY / this.bucket) - 1;
		this.bnx = Math.floor(b.maxX / this.bucket) - this.bx + 2;
		this.bny = Math.floor(b.maxY / this.bucket) - this.by + 2;
		this.buckets = Array.from({ length: L }, () => Array.from({ length: this.bnx * this.bny }));
		this.drilled = Array.from({ length: this.bnx * this.bny });
		this.work = {
			g: new Float64Array(n * L).fill(Infinity),
			from: new Int32Array(n * L),
			dir: new Int8Array(n * L),
			closed: new Uint8Array(n * L),
			seen: new Float32Array(n * L).fill(Number.NaN),
			via: new Float32Array(n).fill(Number.NaN),
			edge: new Float32Array(n * L * 4).fill(Number.NaN),
			reached: new Int32Array(n * L),
			looked: new Int32Array(n * L),
		};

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
			if ((c.minTraceWidth ?? 0) <= srj.minTraceWidth)
				continue;
			const necks = this.points.get(net)!.flatMap((pad) => {
				const room = Math.min(pad.rect[2] - pad.rect[0], pad.rect[3] - pad.rect[1]) / 2;
				return room > 0 && room < c.nominalTraceWidth / 2 - 1e-6 ? [{ pad, half: Math.max(srj.minTraceWidth / 2, room) }] : [];
			});
			if (necks.length)
				this.necks.set(net, necks);
		}

		this.stitchPads = task.stitch.map(st => ({ ...this.padOf({ x: st.x, y: st.y, layer: st.layer }, id(st.net), srj.obstacles), landing: st.landing }));
		this.guard = (task.guard ?? []).map(st => this.padOf({ x: st.x, y: st.y, layer: st.layer }, id(st.net), srj.obstacles));
		for (const pd of [...this.stitchPads, ...this.guard]) {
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
		this.ringed = this.layerNames.map((_, l) => {
			const map = new Uint8Array(n);
			for (const { box } of this.avoid.filter(a => a.layer === l)) {
				const [i1, i2] = [Math.max(0, Math.floor((box[0] - this.x0) / p)), Math.min(this.nx - 1, Math.ceil((box[2] - this.x0) / p))];
				const [j1, j2] = [Math.max(0, Math.floor((box[1] - this.y0) / p)), Math.min(this.ny - 1, Math.ceil((box[3] - this.y0) / p))];
				for (let j = j1; j <= j2; j++)
					map.fill(1, j * this.nx + i1, Math.max(j * this.nx + i1, j * this.nx + i2 + 1));
			}
			return map;
		});
		this.against = this.layerNames.map(l => st.directions?.[l] === 'horizontal' ? 'y' : st.directions?.[l] === 'vertical' ? 'x' : undefined);

		this.viaCost = Math.min(8, Math.max(3, 14 * task.viaDiameter));
		this.turnCost = [0, 2 * p, 10 * p, 55 * p, 1e9];
		this.layerCost = this.layerNames.map((_, i) => task.pour.length && i > 0 ? 1.3 : 1);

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
		this.order = [...this.queue];
		this.planHalf = new Map(this.halfWidth);
	}

	get done(): boolean {
		return this.stopped || (!this.queue.length && !this.stitchPads.length && !this.guard.length && !this.yielding && this.tidied);
	}

	get error(): string | undefined {
		return undefined;
	}

	step(budget = 50): RouteProgress {
		const t0 = Date.now();
		this.started ||= t0;
		while (this.stitchPads.length && !this.stopped && Date.now() - t0 < budget)
			this.stitch(this.stitchPads.shift()!);
		while (!this.done && Date.now() - t0 < budget) {
			if (!this.queue.length) {
				if (!this.tidied && !this.yielding)
					this.tidy();
				else this.freePad();
				continue;
			}
			this.routeNet(this.queue.shift()!);
			if (this.yielding && this.failed.size > this.best!.failed.size)
				this.freePad();
			else if (!this.queue.length && !this.yielding)
				this.restart();
		}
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
		this.takeBest();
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
			for (const path of r.paths) {
				for (const [layer, a, b, half] of this.pieces(r.net, path)) {
					const [x1, y1] = this.xy(a);
					const [x2, y2] = this.xy(b);
					tracks.push({ net, layer: this.layerNames[layer] as never, x1, y1, x2, y2, width: 2 * half });
				}
			}
			for (const st of r.stubs) {
				const [x, y] = this.xy(st.cell);
				const [ax, ay] = st.at;
				const d = Math.min(Math.abs(ax - x), Math.abs(ay - y));
				const mid: [number, number] = [x + Math.sign(ax - x) * d, y + Math.sign(ay - y) * d];
				const layer = this.layerNames[st.layer] as never;
				const width = 2 * Math.min(this.halfAt(r.net, st.layer, x, y, this.halfWidth.get(r.net)!), Math.max(st.room, this.task.srj.minTraceWidth / 2));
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
		this.ownVias = [];
		this.routeOne(net);
		this.ownVias = [];
	}

	private crampedVia(path: GridPoint[]): number | undefined {
		const reach = this.task.srj.minViaHoleDiameter + this.task.holeToHole;
		const vias = path.filter((st, i) => i > 0 && path[i - 1]!.layer !== st.layer).map(st => st.cell);
		return vias.find((cell, i) => {
			const [x, y] = this.xy(cell);
			return vias.slice(i + 1).some((other) => {
				const [ox, oy] = this.xy(other);
				return other !== cell && Math.hypot(ox - x, oy - y) < reach - 1e-9;
			});
		});
	}

	private routeOne(net: number): void {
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
			const found = direct ? this.preferSameLayer(net, origin, goal, direct) : this.tidying ? undefined : this.search(net, origin, goal, true);
			const min = this.minHalf.get(net) ?? this.task.srj.minTraceWidth / 2;
			if (found && !this.tidying && !this.task.preferFullWidth?.includes(this.netNames[net]!) && this.halfWidth.get(net)! > min + 1e-9) {
				const thin = this.search(net, origin, goal, false, min);
				if (thin && thin.cost + this.viaCost < found.cost) {
					this.halfWidth.set(net, min);
					this.routeNet(net);
					return;
				}
			}
			if (!found && this.tidying) {
				this.failed.add(net);
				break;
			}
			if (!found) {
				if (this.halfWidth.get(net)! > min + 1e-9) {
					this.halfWidth.set(net, min);
					this.routeNet(net);
					return;
				}
				const necks = this.necks.get(net);
				const floor = this.task.srj.minTraceWidth / 2;
				if (necks?.some(k => k.half > floor + 1e-9) && !this.slim.has(net)) {
					this.slim.add(net);
					necks.forEach(k => k.half = Math.max(floor, k.half * NECK_SLIM));
					this.halfWidth.set(net, this.planHalf.get(net)!);
					this.routeNet(net);
					return;
				}
				this.failed.add(net);
				this.anyRip = true;
				if (!this.search(net, origin, goal, true))
					this.hopeless.add(net);
				this.anyRip = false;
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
					route.stubs.push(this.stubTo(pd, st.layer, st.cell));
			}
			for (const [i, st] of found.path.entries()) {
				tree.push(st);
				route.cells.push(st);
				const prev = found.path[i - 1];
				if (prev && prev.layer !== st.layer && !route.vias.includes(st.cell)) {
					route.vias.push(st.cell);
					this.ownVias.push(st.cell);
					this.layerNames.forEach((_, layer) => layer !== st.layer && layer !== prev.layer && this.layerOk(net, layer) && tree.push({ layer, cell: st.cell }));
				}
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
		if (blockers.size)
			this.recordFights(net, route);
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

	private recordFights(net: number, route: Route): void {
		const hw = this.halfWidth.get(net)!;
		const near = this.disc(hw + this.task.clearance);
		const hit = this.fights.map(() => new Set<number>());
		const mark = (layer: number, cell: number, r: number) => {
			const [x, y] = this.xy(cell);
			if (this.own[layer]![cell] === net || this.clearAt(net, layer, x, y, r) <= 0)
				return;
			for (const [dx, dy] of near) {
				const c = this.at(cell, dx, dy);
				if (c >= 0)
					hit[layer]!.add(c);
			}
		};
		for (const st of route.cells)
			mark(st.layer, st.cell, this.halfAt(net, st.layer, ...this.xy(st.cell), hw));
		for (const cell of route.vias) {
			for (let l = 0; l < hit.length; l++)
				mark(l, cell, this.task.viaDiameter / 2);
		}
		for (const [l, cells] of hit.entries()) {
			for (const c of cells)
				this.fights[l]![c]!++;
		}
	}

	private restart(): void {
		const again = [...this.failed].filter(net => !this.hopeless.has(net));
		const lost = again.length > 0;
		if (lost) {
			this.stale = this.keepBest() ? 0 : this.stale + 1;
			this.round++;
			this.firstRound ||= this.visited;
		}
		if (lost && this.round <= (this.hopeless.size ? 1 : ROUNDS) && this.stale < STALE_ROUNDS && this.visited < this.firstRound * ROUNDS_EFFORT) {
			this.rips.clear();
			this.shielded.clear();
			for (const net of again) {
				this.shielded.add(net);
				this.failed.delete(net);
				this.halfWidth.set(net, this.planHalf.get(net)!);
			}
			this.queue.push(...again);
			return;
		}
		if (!lost || this.retried || !this.against.some(Boolean)) {
			this.takeBest();
			return;
		}
		this.retried = true;
		this.round = 0;
		this.stale = 0;
		this.firstRound = 0;
		this.visited = 0;
		for (const net of [...this.routes.keys()])
			this.unroute(net);
		this.failed.clear();
		this.rips.clear();
		this.shielded.clear();
		for (const layer of this.fights)
			layer.fill(0);
		this.against = this.against.map(axis => axis && (axis === 'x' ? 'y' : 'x'));
		for (const [net, hw] of this.planHalf)
			this.halfWidth.set(net, hw);
		this.queue.push(...this.order);
	}

	private keepBest(): boolean {
		if (this.best && this.failed.size >= this.best.failed.size)
			return false;
		this.best = { routes: new Map(this.routes), failed: new Set(this.failed), halfWidth: new Map(this.halfWidth), stitches: this.stitches.length };
		return true;
	}

	private takeBest(): void {
		const best = this.best;
		this.best = undefined;
		const missing = new Set([...this.failed, ...this.queue]);
		if (!best || missing.size <= best.failed.size)
			return;
		for (const net of [...this.routes.keys()])
			this.unroute(net);
		for (const route of this.stitches.splice(best.stitches)) {
			this.retire(route.shapes);
		}
		for (const [net, hw] of best.halfWidth)
			this.halfWidth.set(net, hw);
		for (const [net, route] of best.routes) {
			this.routes.set(net, route);
			this.revive(route.shapes);
		}
		this.failed.clear();
		for (const net of best.failed)
			this.failed.add(net);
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
		this.pin({ net, cells: path, vias: [end], paths: path.length > 1 ? [path] : [], shapes: [], stubs: [this.stubTo(pad, layer, path[0]!.cell)] });
	}

	/** 铺铜焊盘的线和过孔放上去，之后不许拆 */
	private pin(route: Route): void {
		this.mark(route, route.net);
		for (const k of route.shapes)
			this.cu[k]!.fixed = true;
		this.stitches.push(route);
	}

	private freePad(): void {
		if (this.yielding) {
			this.takeBest();
			this.queue.length = 0;
			this.yielding = false;
			return;
		}
		const pad = this.guard.shift();
		if (!pad || !this.boxedIn(pad))
			return;
		this.rips.clear();
		const route = this.squeeze(pad);
		if (!route)
			return;
		const blockers = new Set<number>();
		for (const st of route.cells)
			this.collectBlockers(pad.net, st.layer, st.cell, this.halfWidth.get(pad.net)!, blockers);
		this.collectBlockers(pad.net, -1, route.vias[0]!, this.task.viaDiameter / 2, blockers);
		this.best = { routes: new Map(this.routes), failed: new Set(this.failed), halfWidth: new Map(this.halfWidth), stitches: this.stitches.length };
		for (const net of blockers)
			this.unroute(net);
		this.pin(route);
		// 退到最小线宽的给它机会按计划宽度重来
		for (const net of blockers)
			this.halfWidth.set(net, this.planHalf.get(net)!);
		this.queue.push(...this.order.filter(net => blockers.has(net)));
		this.yielding = true;
	}

	private boxedIn(pad: Pad): boolean {
		const { net } = pad;
		const layer = pad.layers[0]!;
		const reach = this.task.viaDiameter / 2 + this.halfWidth.get(net)!;
		const hw = POUR_NECK / 2 + Math.max(0, POUR_GAP - this.task.clearance);
		const vias = this.stitches.filter(r => r.net === net).flatMap(r => r.vias.map(cell => this.xy(cell)));
		const seen = new Set(this.padCells(pad).map(st => st.cell));
		const todo = [...seen];
		while (todo.length) {
			const cell = todo.pop()!;
			const [x, y] = this.xy(cell);
			const far = away(pad, x, y);
			if (far > OPEN_REACH
				|| this.own.every(cells => cells[cell] === net)
				|| vias.some(([vx, vy]) => Math.hypot(vx - x, vy - y) <= reach)
				|| (far <= VIA_REACH && this.layerNames.every((_, l) => this.viaBlocked(net, l, cell, false, 0) === 0))) {
				return false;
			}
			for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
				const next = this.at(cell, dx, dy);
				if (next < 0 || seen.has(next) || this.blockedBy(net, layer, next, hw) !== 0)
					continue;
				seen.add(next);
				todo.push(next);
			}
		}
		return true;
	}

	private squeeze(pad: Pad): Route | undefined {
		const { net } = pad;
		const layer = pad.layers[0]!;
		const hw = this.halfWidth.get(net)!;
		const dist = new Map<number, number>();
		const from = new Map<number, number>();
		const heap = new Heap();
		for (const st of this.padCells(pad)) {
			dist.set(st.cell, 0);
			heap.push(st.cell, 0);
		}
		let best = Infinity;
		let end = -1;
		const done = new Set<number>();
		while (heap.size) {
			const cell = heap.pop();
			if (done.has(cell))
				continue;
			done.add(cell);
			const d = dist.get(cell)!;
			if (d >= best)
				break;
			const via = this.layerNames.reduce((sum, _, l) => sum + this.viaBlocked(net, l, cell, true, VIA_REACH * RIP_COST), d);
			if (via < best) {
				best = via;
				end = cell;
			}
			for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
				const next = this.at(cell, dx, dy);
				if (next < 0 || done.has(next))
					continue;
				const [x, y] = this.xy(next);
				const r = this.blockedBy(net, layer, next, hw);
				if (r < 0 || away(pad, x, y) > VIA_REACH)
					continue;
				const d2 = d + this.pitch + (r > 0 ? RIP_COST : 0);
				if (d2 >= (dist.get(next) ?? Infinity))
					continue;
				dist.set(next, d2);
				from.set(next, cell);
				heap.push(next, d2);
			}
		}
		if (end < 0)
			return undefined;
		const path: GridPoint[] = [];
		for (let c: number | undefined = end; c !== undefined; c = from.get(c))
			path.unshift({ layer, cell: c });
		return { net, cells: path, vias: [end], paths: path.length > 1 ? [path] : [], shapes: [], stubs: [this.stubTo(pad, layer, path[0]!.cell)] };
	}

	private search(net: number, tree: GridPoint[], left: Pad[], soft: boolean, width?: number, stayOnLayer = false, costLimit = Infinity): PathResult | undefined {
		let found = this.searchOnce(net, tree, left, soft, width, stayOnLayer, costLimit);
		const first = found;
		for (let i = 0; found && i < VIA_RETRIES; i++) {
			const cramped = this.crampedVia(found.path);
			if (cramped === undefined)
				break;
			const reach = this.task.srj.minViaHoleDiameter + this.task.holeToHole;
			const r = Math.ceil(reach / this.pitch);
			for (let dy = -r; dy <= r; dy++) {
				for (let dx = -r; dx <= r; dx++) {
					const cell = this.at(cramped, dx, dy);
					if (cell >= 0 && cell !== cramped && Math.hypot(dx, dy) * this.pitch < reach - 1e-9)
						this.noVia.add(cell);
				}
			}
			found = this.searchOnce(net, tree, left, soft, width, stayOnLayer, costLimit);
		}
		this.noVia.clear();
		return found ?? first;
	}

	private searchOnce(net: number, tree: GridPoint[], left: Pad[], soft: boolean, width: number | undefined, stayOnLayer: boolean, costLimit: number): PathResult | undefined {
		const n = this.nx * this.ny;
		const L = this.layerNames.length;
		const { g, from, dir, closed, seen, via: viaSeen, edge: edgeSeen, reached, looked } = this.work;
		let reachedCount = 0;
		let lookedCount = 0;
		const heap = new Heap();
		const targets = new Map<number, number>();
		for (const [i, pd] of left.entries()) {
			for (const st of this.padCells(pd).filter(c => this.layerOk(net, c.layer)))
				targets.set(st.layer * n + st.cell, i);
		}
		if (!targets.size)
			return undefined;
		if (!soft && this.walledIn(net, tree, targets, width ?? this.halfWidth.get(net)!, stayOnLayer))
			return undefined;
		const goals = left.flatMap((pd) => {
			const cells = this.padCells(pd).map(c => c.cell);
			const xs = cells.map(c => c % this.nx);
			const ys = cells.map(c => Math.floor(c / this.nx));
			return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
		});
		const perCell = this.pitch * Math.min(...this.layerCost) * 1.001;
		const h = (cell: number) => {
			const x = cell % this.nx;
			const y = (cell - x) / this.nx;
			let best = Infinity;
			for (let i = 0; i < goals.length; i += 4) {
				const dx = x < goals[i]! ? goals[i]! - x : x > goals[i + 2]! ? x - goals[i + 2]! : 0;
				const dy = y < goals[i + 1]! ? goals[i + 1]! - y : y > goals[i + 3]! ? y - goals[i + 3]! : 0;
				if (dx + dy < best)
					best = dx + dy;
			}
			return best * perCell * EAGER;
		};
		const hw = width ?? this.halfWidth.get(net)!;
		const ripCost = RIP_COST;
		const costOf = (layer: number, cell: number): number => {
			const r = this.blockedBy(net, layer, cell, hw);
			if (r === 0)
				return this.own[layer]![cell] === net ? 0 : FIGHT_COST * this.fights[layer]![cell]!;
			return soft && r > 0 && this.rippable(r) ? ripCost * (1 + this.fights[layer]![cell]!) : Infinity;
		};
		const cost = (layer: number, cell: number): number => {
			const k = layer * n + cell;
			if (!Number.isNaN(seen[k]!))
				return seen[k]!;
			looked[lookedCount++] = k;
			return (seen[k] = costOf(layer, cell));
		};
		const edge = (layer: number, a: number, d: number, b: number): number => {
			const [from, dd] = d < 4 ? [a, d] : [b, d - 4];
			const k = (layer * n + from) * 4 + dd;
			if (!Number.isNaN(edgeSeen[k]!))
				return edgeSeen[k]!;
			let v = 0;
			if (this.own[layer]![a] !== net || this.own[layer]![b] !== net) {
				const ax = a % this.nx;
				const bx = b % this.nx;
				const mx = (this.x0 + ax * this.pitch + (this.x0 + bx * this.pitch)) / 2;
				const my = (this.y0 + (a - ax) / this.nx * this.pitch + (this.y0 + (b - bx) / this.nx * this.pitch)) / 2;
				const r = this.clearAt(net, layer, mx, my, this.halfAt(net, layer, mx, my, hw));
				v = r === 0 ? 0 : soft && r > 0 && this.rippable(r) ? ripCost : Infinity;
			}
			return (edgeSeen[k] = v);
		};
		for (const s of tree) {
			const k = s.layer * n + s.cell;
			if (g[k] === 0)
				continue;
			g[k] = 0;
			from[k] = -1;
			dir[k] = -1;
			reached[reachedCount++] = k;
			heap.push(k, h(s.cell));
		}
		const { nx, ny } = this;
		const steps = this.layerNames.flatMap((_, l) => DIRS.map(([dx, dy]) => {
			const against = this.against[l] === 'x' ? dx && !dy : this.against[l] === 'y' ? dy && !dx : false;
			return (dx && dy ? Math.SQRT2 * DIAGONAL : against ? AGAINST : 1) * this.pitch * this.layerCost[l]!;
		}));
		const usable = this.layerNames.map((_, l) => this.layerOk(net, l));
		const drills = !stayOnLayer && this.maxVias.get(net) !== 0;
		const viaPrice = this.viaCost * (this.viaFactor.get(net) ?? 1) * (this.tidying ? TIDY_FACTOR : 1);
		let end = -1;
		while (heap.size) {
			const k = heap.pop();
			this.visited++;
			if (targets.has(k)) {
				end = k;
				break;
			}
			if (closed[k])
				continue;
			closed[k] = 1;
			const layer = Math.floor(k / n);
			const cell = k - layer * n;
			const x = cell % this.nx;
			const y = (cell - x) / this.nx;
			const d0 = dir[k]!;
			for (let d = 0; d < 8; d++) {
				const xx = x + DX[d]!;
				const yy = y + DY[d]!;
				if (xx < 0 || yy < 0 || xx >= nx || yy >= ny)
					continue;
				const c2 = yy * nx + xx;
				const k2 = layer * n + c2;
				const bend = d > d0 ? d - d0 : d0 - d;
				const turn = d0 < 0 ? 0 : this.turnCost[bend > 4 ? 8 - bend : bend]!;
				const base = g[k]! + steps[layer * 8 + d]! + turn;
				if (base >= g[k2]!)
					continue;
				let extra = cost(layer, c2);
				if (extra === Infinity)
					continue;
				extra = Math.max(extra, edge(layer, cell, d, c2));
				if (extra === Infinity)
					continue;
				const g2 = base + extra;
				if (g2 >= g[k2]!)
					continue;
				const estimate = g2 + h(c2);
				if (estimate <= costLimit) {
					if (g[k2] === Infinity)
						reached[reachedCount++] = k2;
					closed[k2] = 0;
					g[k2] = g2;
					from[k2] = k;
					dir[k2] = d;
					heap.push(k2, estimate);
				}
			}
			// 换层：同一格打过孔，各层都要放得下
			if (!drills)
				continue;
			const down = g[k]! + viaPrice;
			for (let l2 = 0; l2 < L; l2++) {
				const k2 = l2 * n + cell;
				if (l2 === layer || !usable[l2] || down >= g[k2]!)
					continue;
				let extra = viaSeen[cell]!;
				if (Number.isNaN(extra)) {
					extra = 0;
					for (let l = 0; l < L && extra !== Infinity; l++)
						extra = Math.max(extra, this.viaBlocked(net, l, cell, soft, ripCost));
					viaSeen[cell] = extra;
				}
				if (extra === Infinity)
					continue;
				const g2 = down + extra;
				if (g2 < g[k2]!) {
					if (g[k2] === Infinity)
						reached[reachedCount++] = k2;
					closed[k2] = 0;
					g[k2] = g2;
					from[k2] = k;
					dir[k2] = -1;
					heap.push(k2, g2 + h(cell));
				}
			}
		}
		const path: GridPoint[] = [];
		for (let k = end; k >= 0; k = from[k]!) {
			const layer = Math.floor(k / n);
			path.push({ layer, cell: k - layer * n });
		}
		path.reverse();
		const total = end < 0 ? Infinity : g[end]!;
		// 碰过的格子还原，下次接着用
		for (let i = 0; i < reachedCount; i++) {
			const k = reached[i]!;
			g[k] = Infinity;
			closed[k] = 0;
			viaSeen[k % n] = Number.NaN;
			edgeSeen.fill(Number.NaN, k * 4, k * 4 + 4);
		}
		for (let i = 0; i < lookedCount; i++) {
			const k = looked[i]!;
			seen[k] = Number.NaN;
			edgeSeen.fill(Number.NaN, k * 4, k * 4 + 4);
		}
		if (end < 0)
			return undefined;
		const blockers = new Set<number>();
		if (soft) {
			for (const [i, st] of path.entries()) {
				const via = i > 0 && path[i - 1]!.layer !== st.layer;
				this.collectBlockers(net, via ? -1 : st.layer, st.cell, via ? this.task.viaDiameter / 2 : this.halfAt(net, st.layer, ...this.xy(st.cell), hw), blockers);
			}
		}
		return { path, blockers, reached: targets.get(end)!, cost: total };
	}

	private rippable(net: number): boolean {
		return this.anyRip || (!this.shielded.has(net) && (this.rips.get(net) ?? 0) < (this.yielding ? YIELD_RIPS : MAX_RIPS));
	}

	private walledIn(net: number, tree: GridPoint[], targets: Map<number, number>, hw: number, stayOnLayer: boolean): boolean {
		const n = this.nx * this.ny;
		const start = new Set(tree.map(st => st.layer * n + st.cell));
		const seen = new Set(targets.keys());
		const todo = [...seen];
		const vias = !stayOnLayer && this.maxVias.get(net) !== 0;
		while (todo.length) {
			if (seen.size > POCKET_CELLS)
				return false;
			const k = todo.pop()!;
			if (start.has(k))
				return false;
			const layer = Math.floor(k / n);
			const cell = k - layer * n;
			const [x, y] = this.xy(cell);
			for (const [dx, dy] of DIRS) {
				const c = this.at(cell, dx, dy);
				const k2 = layer * n + c;
				if (c < 0 || seen.has(k2))
					continue;
				if (start.has(k2))
					return false;
				if (this.blockedBy(net, layer, c, hw) !== 0)
					continue;
				if ((this.own[layer]![cell] !== net || this.own[layer]![c] !== net) && this.clearAt(net, layer, x + dx * this.pitch / 2, y + dy * this.pitch / 2, this.halfAt(net, layer, x + dx * this.pitch / 2, y + dy * this.pitch / 2, hw)) !== 0)
					continue;
				seen.add(k2);
				todo.push(k2);
			}
			if (!vias || this.layerNames.some((_, l) => this.viaBlocked(net, l, cell, false, 0) !== 0))
				continue;
			for (let l = 0; l < this.layerNames.length; l++) {
				const k2 = l * n + cell;
				if (this.layerOk(net, l) && !seen.has(k2)) {
					seen.add(k2);
					todo.push(k2);
				}
			}
		}
		return true;
	}

	private blockedBy(net: number, layer: number, cell: number, hw: number): number {
		if (this.own[layer]![cell] === net)
			return 0;
		const [x, y] = this.xy(cell);
		const half = this.halfAt(net, layer, x, y, hw);
		if (this.inKeepout(net, layer, x, y, half) || (this.ringed[layer]![cell] && this.inRing(net, layer, x, y)))
			return -1;
		return this.clearAt(net, layer, x, y, half);
	}

	private stubTo(pad: Pad, layer: number, cell: number): Stub {
		const [x, y] = this.xy(cell);
		const [x1, y1, x2, y2] = pad.rect;
		return { layer, cell, at: [(x1 + x2) / 2, (y1 + y2) / 2], room: Math.min(x - x1, x2 - x, y - y1, y2 - y) };
	}

	private halfAt(net: number, layer: number, x: number, y: number, hw: number): number {
		const necks = this.necks.get(net);
		if (!necks)
			return hw;
		let half = hw;
		for (const k of necks) {
			if (k.half < half && k.pad.layers.includes(layer) && away(k.pad, x, y) <= NECK_REACH)
				half = k.half;
		}
		return half;
	}

	private pieces(net: number, path: GridPoint[]): Array<[number, number, number, number]> {
		const hw = this.halfWidth.get(net)!;
		if (!this.necks.has(net))
			return runs(path).map(([layer, a, b]) => [layer, a, b, hw]);
		const out: Array<[number, number, number, number]> = [];
		for (const [layer, a, b] of runs(path)) {
			const [ax, ay, bx, by] = [a % this.nx, Math.floor(a / this.nx), b % this.nx, Math.floor(b / this.nx)];
			const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
			const cells = Array.from({ length: steps + 1 }, (_, i) => (ay + Math.sign(by - ay) * i) * this.nx + ax + Math.sign(bx - ax) * i);
			const half = cells.map(cell => this.halfAt(net, layer, ...this.xy(cell), hw));
			let from = 0;
			for (let i = 1; i <= steps; i++) {
				const now = Math.min(half[i - 1]!, half[i]!);
				if (i === steps || Math.min(half[i]!, half[i + 1]!) !== now) {
					out.push([layer, cells[from]!, cells[i]!, now]);
					from = i;
				}
			}
		}
		return out;
	}

	private viaBlocked(net: number, layer: number, cell: number, soft: boolean, ripCost: number): number {
		if (this.own[layer]![cell] === net || this.noVia.has(cell))
			return Infinity;
		const [x, y] = this.xy(cell);
		// 中心在盘外、边压到盘上也算盘中孔
		if (this.onOwnPad(net, layer, x, y, this.task.viaDiameter / 2) || (layer === 0 && this.nearVia(net, x, y)) || this.inKeepout(net, layer, x, y, this.task.viaDiameter / 2) || (this.ringed[layer]![cell] && this.inRing(net, layer, x, y)))
			return Infinity;
		const r = this.clearAt(net, layer, x, y, this.task.viaDiameter / 2);
		return r === 0 ? 0 : soft && r > 0 && this.rippable(r) ? ripCost : Infinity;
	}

	private clearAt(net: number, layer: number, x: number, y: number, r: number, into?: Set<number>): number {
		const b = this.task.srj.bounds;
		if (x - r < b.minX - 1e-9 || x + r > b.maxX + 1e-9 || y - r < b.minY - 1e-9 || y + r > b.maxY + 1e-9)
			return -1;
		const reach = r + this.task.clearance;
		const grid = this.buckets[layer]!;
		let rip = 0;
		const [i2, j1, j2] = [this.bucketX(x + reach), this.bucketY(y - reach), this.bucketY(y + reach)];
		for (let i = this.bucketX(x - reach); i <= i2; i++) {
			for (let j = j1; j <= j2; j++) {
				const list = grid[j * this.bnx + i];
				if (!list)
					continue;
				for (const k of list) {
					const c = this.cu[k]!;
					if (c.net === net || distance(c, x, y) >= reach - 1e-9)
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

	private nearVia(net: number, x: number, y: number): boolean {
		const reach = this.task.srj.minViaHoleDiameter + this.task.holeToHole;
		for (const cell of this.ownVias) {
			const [vx, vy] = this.xy(cell);
			const d = Math.hypot(vx - x, vy - y);
			if (d > 1e-6 && d < reach - 1e-9)
				return true;
		}
		const [i2, j1, j2] = [this.bucketX(x + reach), this.bucketY(y - reach), this.bucketY(y + reach)];
		for (let i = this.bucketX(x - reach); i <= i2; i++) {
			for (let j = j1; j <= j2; j++) {
				const list = this.drilled[j * this.bnx + i];
				if (!list)
					continue;
				for (const k of list) {
					const c = this.cu[k]!;
					const d = Math.hypot(c.x1 - x, c.y1 - y);
					const movable = c.net !== net && !c.fixed && d < this.task.viaDiameter / 2 + c.r + this.task.clearance - 1e-9;
					if (d < reach - 1e-9 && !movable)
						return true;
				}
			}
		}
		return false;
	}

	private onOwnPad(net: number, layer: number, x: number, y: number, r: number): boolean {
		const grid = this.buckets[layer]!;
		const [i2, j1, j2] = [this.bucketX(x + r), this.bucketY(y - r), this.bucketY(y + r)];
		for (let i = this.bucketX(x - r); i <= i2; i++) {
			for (let j = j1; j <= j2; j++) {
				const list = grid[j * this.bnx + i];
				if (!list)
					continue;
				for (const k of list) {
					const c = this.cu[k]!;
					if (c.fixed && c.rect && c.net === net && distance(c, x, y) < r - 1e-9)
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
		for (const path of route.paths) {
			for (const [layer, a, b, r] of this.pieces(net, path)) {
				const [x1, y1] = this.xy(a);
				const [x2, y2] = this.xy(b);
				route.shapes.push(this.add({ net, rect: false, x1, y1, x2, y2, r, fixed: false, alive: true }, [layer]));
			}
		}
		for (const cell of route.vias) {
			const [x, y] = this.xy(cell);
			route.shapes.push(this.add({ net, rect: false, x1: x, y1: y, x2: x, y2: y, r: this.task.viaDiameter / 2, fixed: false, alive: true, via: true }, this.layerNames.map((_, i) => i)));
		}
	}

	private routeLength(route: Route): number {
		return route.paths.reduce((sum, path) => sum + this.pathShape(path).length, 0);
	}

	private tidy(): void {
		this.tidyQueue ??= [...this.routes].filter(([net, r]) => r.vias.length && !this.failed.has(net) && !this.waypoints.has(net)).sort((a, b) => b[1].vias.length - a[1].vias.length).map(([net]) => net);
		const net = this.tidyQueue.shift();
		if (net === undefined)
			this.tidied = true;
		else this.retrace(net);
	}

	private retrace(net: number): void {
		const old = this.routes.get(net)!;
		this.tidying = true;
		this.unroute(net);
		this.routeNet(net);
		this.tidying = false;
		const now = this.routes.get(net);
		if (now && !this.failed.has(net)) {
			const [was, length] = [this.routeLength(old), this.routeLength(now)];
			const saved = old.vias.length - now.vias.length;
			if (saved > 0 && length <= Math.max(was * SAME_LAYER_LENGTH_RATIO, was + saved * SAME_LAYER_EXTRA_MM / 2))
				return;
		}
		this.unroute(net);
		this.failed.delete(net);
		this.routes.set(net, old);
		this.revive(old.shapes);
	}

	private unroute(net: number): void {
		const r = this.routes.get(net);
		if (!r)
			return;
		this.routes.delete(net);
		this.retire(r.shapes);
	}

	/** 这块铜落在哪些桶里 */
	private bucketsOf(c: Cu): number[][] {
		const grow = c.rect ? 0 : c.r;
		const [i1, i2] = [this.bucketX(Math.min(c.x1, c.x2) - grow), this.bucketX(Math.max(c.x1, c.x2) + grow)];
		const [j1, j2] = [this.bucketY(Math.min(c.y1, c.y2) - grow), this.bucketY(Math.max(c.y1, c.y2) + grow)];
		const out: number[][] = [];
		for (const l of c.layers!) {
			const grid = this.buckets[l]!;
			for (let i = i1; i <= i2; i++) {
				for (let j = j1; j <= j2; j++)
					out.push(grid[j * this.bnx + i] ??= []);
			}
		}
		if (c.via) {
			for (let i = i1; i <= i2; i++) {
				for (let j = j1; j <= j2; j++)
					out.push(this.drilled[j * this.bnx + i] ??= []);
			}
		}
		return out;
	}

	private retire(shapes: number[]): void {
		for (const k of shapes) {
			const c = this.cu[k]!;
			if (!c.alive)
				continue;
			c.alive = false;
			for (const list of this.bucketsOf(c))
				list.splice(list.indexOf(k), 1);
		}
	}

	private revive(shapes: number[]): void {
		for (const k of shapes) {
			const c = this.cu[k]!;
			if (c.alive)
				continue;
			c.alive = true;
			for (const list of this.bucketsOf(c)) {
				let i = list.length;
				while (i > 0 && list[i - 1]! > k)
					i--;
				list.splice(i, 0, k);
			}
		}
	}

	private add(c: Cu, layers: number[]): number {
		c.layers = layers;
		const k = this.cu.push(c) - 1;
		for (const list of this.bucketsOf(c))
			list.push(k);
		return k;
	}

	// ---- 几何 ----

	private bucketX(x: number): number {
		return Math.min(this.bnx - 1, Math.max(0, Math.floor(x / this.bucket) - this.bx));
	}

	private bucketY(y: number): number {
		return Math.min(this.bny - 1, Math.max(0, Math.floor(y / this.bucket) - this.by));
	}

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

/** 点离焊盘边多远 */
function away(pad: Pad, x: number, y: number): number {
	const [x1, y1, x2, y2] = pad.rect;
	return Math.hypot(Math.max(0, x1 - x, x - x2), Math.max(0, y1 - y, y - y2));
}

/** 点到铜边的距离（在铜里面是 0） */
function distance(c: Cu, x: number, y: number): number {
	if (c.rect) {
		const ox = Math.max(0, c.x1 - x, x - c.x2);
		const oy = Math.max(0, c.y1 - y, y - c.y2);
		return Math.sqrt(ox * ox + oy * oy);
	}
	const dx = c.x2 - c.x1;
	const dy = c.y2 - c.y1;
	const len2 = dx * dx + dy * dy;
	const t = len2 ? Math.max(0, Math.min(1, ((x - c.x1) * dx + (y - c.y1) * dy) / len2)) : 0;
	const ox = x - (c.x1 + t * dx);
	const oy = y - (c.y1 + t * dy);
	return Math.max(0, Math.sqrt(ox * ox + oy * oy) - c.r);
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
