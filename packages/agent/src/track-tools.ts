import type { Board, Track, Via } from '@jlc-magpie/model';
import type { RouteOutput } from '@jlc-magpie/router/post';
import type { RoutingDraft } from './host';
import type { Tool, ToolContext } from './tools';
import { copperOf, gap, routingPlan, sharedLayers } from '@jlc-magpie/core';
import { buildRouteTask, tighten } from '@jlc-magpie/router/post';
import { layoutSvg } from './board-view';
import { WithImages } from './llm';
import { existingConnectivity } from './routing-diagnostics';
import { crossesBox, toBoard } from './strategy';
import { draw, requireMethod } from './tools';

type Box = [number, number, number, number];
type Point = [number, number];
const mm = (v: number) => Number(v.toFixed(3));
const mil = (v: number) => Math.round(v / 0.0254 * 1000) / 1000;

interface Selector { ids?: string[]; nets?: string[]; box?: Box; layer?: string }

function readSelector(raw: Record<string, unknown>, board: Board, label: string): Selector {
	const [ox, oy] = board.outline!;
	const sel: Selector = {};
	if (raw.ids !== undefined)
		sel.ids = (Array.isArray(raw.ids) ? raw.ids : [raw.ids]).map(String);
	if (raw.nets !== undefined)
		sel.nets = (Array.isArray(raw.nets) ? raw.nets : [raw.nets]).map(String);
	if (raw.box !== undefined) {
		const b = Array.isArray(raw.box) ? raw.box.map(Number) : [];
		if (b.length !== 4 || b.some(v => !Number.isFinite(v)) || b[0]! >= b[2]! || b[1]! >= b[3]!)
			throw new Error(`${label}: box is [x1, y1, x2, y2] in mm with x1 < x2 and y1 < y2`);
		sel.box = [b[0]! + ox, b[1]! + oy, b[2]! + ox, b[3]! + oy];
	}
	if (raw.layer !== undefined) {
		sel.layer = String(raw.layer);
		if (!board.copperLayers.includes(sel.layer))
			throw new Error(`${label}: layer must be one of ${board.copperLayers.join(', ')}`);
	}
	if (!sel.ids && !sel.nets && !sel.box)
		throw new Error(`${label}: select by ids, nets or box`);
	return sel;
}

function matches(t: Track, sel: Selector): boolean {
	return (!sel.ids || (!!t.id && sel.ids.includes(t.id)))
		&& (!sel.nets || (!!t.net && sel.nets.includes(t.net)))
		&& (!sel.layer || t.layer === sel.layer)
		&& (!sel.box || crossesBox(t, sel.box));
}

const SAME = 0.01;

function sameTrack(a: Track, b: Track): boolean {
	const ends = (p: Track, q: Track) => Math.hypot(p.x1 - q.x1, p.y1 - q.y1) < SAME && Math.hypot(p.x2 - q.x2, p.y2 - q.y2) < SAME;
	return a.net === b.net && a.layer === b.layer && Math.abs(a.width - b.width) < SAME && (ends(a, b) || ends(a, { ...b, x1: b.x2, y1: b.y2, x2: b.x1, y2: b.y1 }));
}

function drawnOn(board: Board, t: Track): boolean {
	const mine = board.tracks.filter(o => o.net === t.net && o.layer === t.layer && o.width >= t.width - SAME);
	return [0, 0.25, 0.5, 0.75, 1].every((k) => {
		const [x, y] = [t.x1 + k * (t.x2 - t.x1), t.y1 + k * (t.y2 - t.y1)];
		return mine.some((o) => {
			const [dx, dy] = [o.x2 - o.x1, o.y2 - o.y1];
			const len2 = dx * dx + dy * dy;
			const u = len2 ? Math.max(0, Math.min(1, ((x - o.x1) * dx + (y - o.y1) * dy) / len2)) : 0;
			return Math.hypot(x - o.x1 - u * dx, y - o.y1 - u * dy) < SAME;
		});
	});
}

export function trackDraft(board: Board, tracks: Track[], vias: Via[] = []): RoutingDraft {
	const ids = board.layerIds!;
	return {
		tracks: tracks.map(t => ({ net: t.net!, layer: ids[t.layer]!, x1: mil(t.x1), y1: mil(t.y1), x2: mil(t.x2), y2: mil(t.y2), width: mil(t.width) })),
		vias: vias.map(v => ({ net: v.net!, x: mil(v.x), y: mil(v.y), diameter: mil(v.diameter), drill: mil(v.drill) })),
		remove: [],
	};
}

export async function settleTracks(ctx: ToolContext, before: Board, gone: Track[], want: Track[]): Promise<{ corrected?: string[]; mismatch?: string[] }> {
	const { workspace } = ctx;
	const kept = new Set(before.tracks.filter(t => !gone.some(g => g.id === t.id)).map(t => t.id));
	const compare = async () => {
		await workspace.refresh({ pcbOnly: true });
		const board = workspace.snapshot?.board;
		if (!board)
			throw new Error(`The edit was written but the PCB could not be read back (${workspace.boardStatus}). Check it with get_tracks.`);
		return {
			board,
			back: board.tracks.filter(t => !kept.has(t.id) && gone.some(g => sameTrack(g, t)) && !want.some(w => sameTrack(w, t))),
			missing: want.filter(w => !drawnOn(board, w)),
		};
	};
	const list = (board: Board, d: { back: Track[]; missing: Track[] }) => [
		...d.back.map(t => `still there: ${describeTrack(t, board)}`),
		...d.missing.map(t => `not drawn: ${describeTrack({ ...t, id: undefined }, board)}`),
	];
	const first = await compare();
	if (!first.back.length && !first.missing.length)
		return {};
	const back = first.back.filter(t => t.id);
	if (back.length && workspace.host.deleteTracks)
		await workspace.host.deleteTracks(back.map(t => ({ id: t.id!, net: t.net })));
	if (first.missing.length && workspace.host.drawRouting)
		await workspace.host.drawRouting(trackDraft(first.board, first.missing));
	const second = await compare();
	const left = list(second.board, second);
	return left.length ? { mismatch: left } : { corrected: list(first.board, first) };
}

export function copperClearance(base: Board, added: { tracks: Track[]; vias: Via[] }, clearance: number) {
	const [ox, oy, ox2, oy2] = base.outline!;
	const edge = base.rules?.edge ?? 0;
	const holeClearance = base.rules?.hole ?? 0.3;
	const unassigned = '\0';
	const existing = copperOf({
		...base,
		tracks: base.tracks.map(t => ({ ...t, net: t.net || unassigned })),
		vias: base.vias.map(v => ({ ...v, net: v.net || unassigned })),
		components: base.components.map(c => ({ ...c, pads: c.pads.map(p => ({ ...p, net: p.net || unassigned })) })),
	});
	const fresh = copperOf({ ...base, tracks: added.tracks, vias: added.vias, components: [] });
	const holes = base.components.flatMap(part => (part.holes ?? []).map(([x1, y1, x2, y2]) => ({ kind: 'rect' as const, x: (x1 + x2) / 2, y: (y1 + y2) / 2, w: x2 - x1, h: y2 - y1 })));
	const violations: string[] = [];
	let minGap = Infinity;
	const at = (x: number, y: number) => `(${mm(x - ox)}, ${mm(y - oy)})`;
	for (const [i, item] of fresh.entries()) {
		if (item.box[0] < ox + edge - 1e-4 || item.box[1] < oy + edge - 1e-4 || item.box[2] > ox2 - edge + 1e-4 || item.box[3] > oy2 - edge + 1e-4)
			violations.push(`${item.what} (${item.net}) extends outside the board edge margin (${mm(edge)}mm)`);
		for (const hole of holes) {
			const d = gap(item.shape, hole).d;
			if (d < holeClearance - 1e-3)
				violations.push(`${item.what} (${item.net}) is ${mm(d)}mm from a non-plated hole (need ${mm(holeClearance)}mm)`);
		}
		for (const other of [...existing, ...fresh.slice(i + 1)]) {
			if (other.net === item.net || !sharedLayers(item, other, base.copperLayers).length)
				continue;
			const hit = gap(item.shape, other.shape);
			minGap = Math.min(minGap, hit.d);
			if (hit.d < clearance - 1e-4)
				violations.push(`${item.net} ↔ ${other.net === unassigned ? `${other.ref ?? ''}.${other.pad ?? 'unassigned'}` : other.net}: ${mm(hit.d)}mm at ${at(hit.x, hit.y)}, need ${mm(clearance)}mm`);
		}
	}
	return { violations, ...Number.isFinite(minGap) && { minClearanceMm: mm(minGap) } };
}

function describeTrack(t: Track, board: Board): string {
	const [ox, oy] = board.outline!;
	return `${t.id ?? '(no id)'} ${t.net ?? '-'} ${t.layer} w${mm(t.width)} (${mm(t.x1 - ox)}, ${mm(t.y1 - oy)})→(${mm(t.x2 - ox)}, ${mm(t.y2 - oy)}) ${mm(Math.hypot(t.x2 - t.x1, t.y2 - t.y1))}mm`;
}

function pcbBoard(ctx: ToolContext, board: Board | undefined): Board {
	if (!board?.outline || !board.layerIds)
		throw new Error(`No PCB data with an outline (${ctx.workspace.boardStatus})`);
	return board;
}

export const trackTools: Tool[] = [
	{
		name: 'get_tracks',
		description: 'Read the tracks already on the PCB with their editable IDs, for hand editing with edit_tracks: id, net, layer, width, end points (mm from the outline bottom-left) and length, plus the vias and a per-net summary. Filter by nets, box [x1,y1,x2,y2] mm and/or layer; without a filter only the per-net summary is returned.',
		input: {
			type: 'object',
			properties: {
				nets: { type: 'array', items: { type: 'string' } },
				box: { type: 'array', items: { type: 'number' }, description: '[x1, y1, x2, y2] mm; tracks crossing it count' },
				layer: { type: 'string' },
				limit: { type: 'number', description: 'Most tracks to list (default 200)' },
			},
		},
		async run(ctx, input) {
			const board = pcbBoard(ctx, (await ctx.workspace.analysis()).snapshot.board);
			const [ox, oy] = board.outline!;
			const summary: Record<string, { segments: number; lengthMm: number; widthsMm: number[]; vias: number; layers: string[] }> = {};
			for (const t of board.tracks) {
				const s = summary[t.net ?? '-'] ??= { segments: 0, lengthMm: 0, widthsMm: [], vias: 0, layers: [] };
				s.segments++;
				s.lengthMm = mm(s.lengthMm + Math.hypot(t.x2 - t.x1, t.y2 - t.y1));
				if (!s.widthsMm.includes(mm(t.width)))
					s.widthsMm.push(mm(t.width));
				if (!s.layers.includes(t.layer))
					s.layers.push(t.layer);
			}
			for (const v of board.vias)
				(summary[v.net ?? '-'] ??= { segments: 0, lengthMm: 0, widthsMm: [], vias: 0, layers: [] }).vias++;
			if (input.nets === undefined && input.box === undefined && input.layer === undefined)
				return { nets: summary, next: 'Pass nets or box to list the segments with their ids.' };
			const sel = readSelector({ ...input, ...input.nets === undefined && input.box === undefined && { box: [-1e6, -1e6, 1e6, 1e6] } }, board, 'get_tracks');
			const limit = Math.max(1, Math.min(2000, Number(input.limit ?? 200)));
			const found = board.tracks.filter(t => matches(t, sel));
			const vias = board.vias.filter(v => (!sel.nets || sel.nets.includes(v.net ?? '')) && (!sel.box || (v.x >= sel.box[0] && v.x <= sel.box[2] && v.y >= sel.box[1] && v.y <= sel.box[3])));
			return {
				tracks: found.slice(0, limit).map(t => describeTrack(t, board)),
				...found.length > limit && { more: found.length - limit },
				vias: vias.map(v => `${v.net ?? '-'} (${mm(v.x - ox)}, ${mm(v.y - oy)}) ⌀${mm(v.diameter)}/${mm(v.drill)}`),
				nets: Object.fromEntries(Object.entries(summary).filter(([net]) => !sel.nets || sel.nets.includes(net))),
			};
		},
	},
	{
		name: 'edit_tracks',
		description: `Hand-edit existing PCB copper in one batch, the way a designer tidies a board, instead of rerouting with route_board. Each op selects tracks (ids from get_tracks, nets, box [x1,y1,x2,y2] mm, layer) and does one thing:
- width: set track width in mm (e.g. widen a power net);
- toLayer: move the selected segments to another copper layer (add vias with add.vias where they now need to change layer);
- delete: true removes them (stubs, a detour you will redraw);
- path: with exactly one id, redraw that segment from its start through these points to its end (keeps both ends, so it stays connected);
- tidy: true straightens the selected tracks into horizontal/vertical runs with small 45° corners without touching other nets, keeping pads, vias and branch points fixed.
add draws new polylines and vias (as draw_copper). Ops run in order on the result of the previous ones. Everything is checked on the edited board before writing: clearance of every new or changed segment, and which nets are disconnected or newly connected compared with now. preview: true checks and shows a picture without writing. Refuses clearance violations unless allowClearanceWarning, and refuses to disconnect a net unless allowOpen. The result is read back from the PCB: lines that came back or went missing are corrected once, and anything still wrong is listed under mismatch. The user is asked to confirm.`,
		input: {
			type: 'object',
			properties: {
				ops: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"nets":["VBUS"],"width":0.8},{"ids":["e12"],"path":[[10,5],[12,7]]},{"box":[20,10,30,18],"tidy":true},{"ids":["e40","e41"],"delete":true}]' },
				add: { type: 'object', description: '{"tracks":[{"net":"SW","layer":"top","width":1,"points":[[12,8],[14.5,8]]}],"vias":[{"net":"GND","x":10.5,"y":12}]} in mm from the outline bottom-left' },
				preview: { type: 'boolean' },
				allowClearanceWarning: { type: 'boolean' },
				allowOpen: { type: 'boolean', description: 'Allow the edit to leave nets disconnected (e.g. you delete a detour and redraw it in a later call)' },
			},
		},
		write: true,
		async run(ctx, input) {
			const analysis = await ctx.workspace.analysis();
			const board = pcbBoard(ctx, analysis.snapshot.board);
			const [ox, oy] = board.outline!;
			const topo = analysis.get('topology');
			const plan = routingPlan(analysis, ctx.workspace.routing);
			const knownNets = new Set([...topo.netNames, ...board.components.flatMap(c => c.pads.map(p => p.net).filter((n): n is string => !!n))]);
			const rawOps = Array.isArray(input.ops) ? input.ops as Array<Record<string, unknown>> : [];
			const rawAdd = (input.add && typeof input.add === 'object' ? input.add : {}) as Record<string, unknown>;
			let tracks: Track[] = board.tracks.map(t => ({ ...t }));
			const vias: Via[] = [...board.vias];
			const done: string[] = [];
			const touched = new Set<string>();
			for (const [i, raw] of rawOps.entries()) {
				const label = `ops[${i}]`;
				const sel = readSelector(raw, board, label);
				const hit = tracks.filter(t => matches(t, sel));
				if (!hit.length)
					throw new Error(`${label}: no track matches`);
				hit.forEach(t => t.net && touched.add(t.net));
				const keep = tracks.filter(t => !hit.includes(t));
				const changed = (t: Track, patch: Partial<Track>): Track => ({ ...t, ...patch, id: undefined });
				if (raw.delete === true) {
					tracks = keep;
					done.push(`${label}: deleted ${hit.length} segments`);
				}
				else if (raw.path !== undefined) {
					if (hit.length !== 1)
						throw new Error(`${label}: path redraws exactly one segment; select it by its id`);
					const pts = Array.isArray(raw.path) ? raw.path as unknown[] : [];
					if (!pts.length || pts.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(v => Number.isFinite(Number(v)))))
						throw new Error(`${label}: path is [[x, y], ...] in mm`);
					const t = hit[0]!;
					const chain: Point[] = [[t.x1, t.y1], ...pts.map(p => [Number((p as number[])[0]) + ox, Number((p as number[])[1]) + oy] as Point), [t.x2, t.y2]];
					const segs = chain.slice(1).map((b, k) => changed(t, { x1: chain[k]![0], y1: chain[k]![1], x2: b[0], y2: b[1] })).filter(s => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 1e-4);
					tracks = [...keep, ...segs];
					done.push(`${label}: redrew ${t.id ?? 'segment'} as ${segs.length} segments`);
				}
				else if (raw.tidy === true) {
					const nets = [...new Set(hit.map(t => t.net!).filter(Boolean))];
					const rest: Board = { ...board, tracks: keep, vias: vias.filter(v => !nets.includes(v.net ?? '')) };
					const task = { ...buildRouteTask(rest, plan, { stitch: 'none' }), nets, strategy: toBoard(ctx.workspace.strategy, board) };
					const out: RouteOutput = { tracks: hit, vias: vias.filter(v => nets.includes(v.net ?? '')) };
					const tidy = tighten(rest, task, out);
					const unchanged = (t: Track) => hit.some(h => h.layer === t.layer && h.width === t.width && h.x1 === t.x1 && h.y1 === t.y1 && h.x2 === t.x2 && h.y2 === t.y2);
					tracks = [...keep, ...tidy.tracks.map(t => unchanged(t) ? hit.find(h => h.layer === t.layer && h.x1 === t.x1 && h.y1 === t.y1 && h.x2 === t.x2 && h.y2 === t.y2)! : { ...t, id: undefined })];
					done.push(`${label}: tidied ${tidy.before} → ${tidy.after} segments`);
				}
				else {
					const width = raw.width === undefined ? undefined : Number(raw.width);
					const layer = raw.toLayer === undefined ? undefined : String(raw.toLayer);
					if (width !== undefined && !(width > 0))
						throw new Error(`${label}: width must be positive mm`);
					if (layer !== undefined && !board.copperLayers.includes(layer))
						throw new Error(`${label}: toLayer must be one of ${board.copperLayers.join(', ')}`);
					if (width === undefined && layer === undefined)
						throw new Error(`${label}: give one of width, toLayer, path, tidy or delete`);
					tracks = [...keep, ...hit.map(t => changed(t, { ...width !== undefined && { width }, ...layer !== undefined && { layer } }))];
					done.push(`${label}: ${hit.length} segments${width !== undefined ? ` width ${mm(width)}mm` : ''}${layer !== undefined ? ` to ${layer}` : ''}`);
				}
			}
			// 补画的线和过孔
			const newVias: Via[] = [];
			for (const [i, item] of (Array.isArray(rawAdd.tracks) ? rawAdd.tracks as Array<Record<string, unknown>> : []).entries()) {
				const net = String(item.net ?? '');
				if (!knownNets.has(net))
					throw new Error(`add.tracks[${i}]: unknown net "${net}"`);
				const layer = String(item.layer ?? '');
				if (!board.copperLayers.includes(layer))
					throw new Error(`add.tracks[${i}]: layer must be one of ${board.copperLayers.join(', ')}`);
				const width = item.width === undefined ? (plan.nets.find(n => n.net === net)?.width ?? plan.defaults.width) : Number(item.width);
				const pts = Array.isArray(item.points) ? item.points as unknown[] : [];
				if (!(width > 0) || pts.length < 2 || pts.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(v => Number.isFinite(Number(v)))))
					throw new Error(`add.tracks[${i}]: needs width > 0 and at least 2 [x, y] points in mm`);
				const chain = pts.map(p => [Number((p as number[])[0]) + ox, Number((p as number[])[1]) + oy] as Point);
				tracks.push(...chain.slice(1).map((b, k) => ({ net, layer, width, x1: chain[k]![0], y1: chain[k]![1], x2: b[0], y2: b[1] })));
				touched.add(net);
			}
			for (const [i, item] of (Array.isArray(rawAdd.vias) ? rawAdd.vias as Array<Record<string, unknown>> : []).entries()) {
				const net = String(item.net ?? '');
				if (!knownNets.has(net))
					throw new Error(`add.vias[${i}]: unknown net "${net}"`);
				const x = Number(item.x) + ox;
				const y = Number(item.y) + oy;
				const drill = item.drill === undefined ? plan.defaults.viaDrill : Number(item.drill);
				const diameter = item.diameter === undefined ? plan.defaults.viaDiameter : Number(item.diameter);
				if (!Number.isFinite(x) || !Number.isFinite(y) || !(drill > 0) || !(diameter > drill))
					throw new Error(`add.vias[${i}]: needs x, y in mm and diameter > drill > 0`);
				newVias.push({ net, x, y, drill, diameter });
				touched.add(net);
			}
			if (!rawOps.length && !newVias.length && tracks.length === board.tracks.length)
				throw new Error('Nothing to do: give ops and/or add');

			const originalIds = new Set(board.tracks.map(t => t.id).filter(Boolean));
			const remaining = new Set(tracks.map(t => t.id).filter(Boolean));
			const removed = board.tracks.filter(t => t.id && !remaining.has(t.id));
			const noId = board.tracks.filter(t => !t.id && !tracks.includes(t));
			if (noId.length)
				throw new Error(`Some selected tracks have no editable id (arcs or locked copper): ${noId.slice(0, 5).map(t => describeTrack(t, board)).join('; ')}`);
			const fresh = tracks.filter(t => !t.id || !originalIds.has(t.id));
			const after: Board = { ...board, tracks, vias: [...vias, ...newVias] };
			const base: Board = { ...after, tracks: tracks.filter(t => !fresh.includes(t)), vias };
			const clearance = board.rules?.clearance ?? plan.defaults.clearance;
			const check = copperClearance(base, { tracks: fresh, vias: newVias }, clearance);
			const nets = [...touched];
			const before = existingConnectivity(board, plan, nets);
			const now = existingConnectivity(after, plan, nets);
			const opened = now.open.filter(n => !before.open.includes(n));
			const closed = before.open.filter(n => !now.open.includes(n));
			const report = {
				done,
				removedSegments: removed.length,
				newSegments: fresh.length,
				newVias: newVias.length,
				clearanceRuleMm: mm(clearance),
				...check,
				violations: check.violations.slice(0, 20),
				...opened.length && { disconnects: opened },
				...closed.length && { connects: closed },
				...now.open.length && { stillOpen: now.open },
			};
			const picture = async (body: Record<string, unknown>) => {
				if (!ctx.workspace.host.rasterize || ctx.vision === false)
					return body;
				const { svg, width, height } = layoutSvg(after, topo.isGround, 1024, { tracks: after.tracks, vias: after.vias, keptTracks: after.tracks.filter(t => !fresh.includes(t)), open: now.open });
				return new WithImages({ ...body, picture: 'attached below: changed copper bright, unchanged faded' }, [{ mediaType: 'image/png', data: await ctx.workspace.host.rasterize(svg, width, height) }]);
			};
			if (input.preview === true)
				return picture({ preview: true, ok: !check.violations.length && !opened.length, ...report });
			if (check.violations.length && input.allowClearanceWarning !== true)
				return picture({ applied: false, reason: 'The edited copper violates clearance or the board edge; change coordinates or width, or pass allowClearanceWarning: true if it is intentional.', ...report });
			if (opened.length && input.allowOpen !== true)
				return picture({ applied: false, reason: `The edit disconnects ${opened.join(', ')}. Fix the path, or pass allowOpen: true if you will reconnect it in a later call.`, ...report });
			requireMethod(ctx, 'drawRouting');
			if (removed.length)
				requireMethod(ctx, 'deleteTracks');
			const zh = ctx.locale === 'zh';
			const lines = [
				...done,
				zh ? `改动网络：${nets.join('、')}；新画 ${fresh.length} 段线、${newVias.length} 个过孔，删除 ${removed.length} 段旧线` : `Nets: ${nets.join(', ')}; draw ${fresh.length} segments and ${newVias.length} vias, remove ${removed.length} old segments`,
				...check.violations.length ? [zh ? `注意：${check.violations.length} 处小于默认净距` : `Note: ${check.violations.length} spots tighter than the clearance rule`] : [],
				...opened.length ? [zh ? `注意：改完 ${opened.join('、')} 暂时断开` : `Note: leaves ${opened.join(', ')} disconnected`] : [],
			];
			let written: { tracks?: number; vias?: number; deleted?: number; skipped?: string[]; corrected?: string[]; mismatch?: string[] } = {};
			const result = await draw(ctx, 'drawRouting', lines, async () => {
				const { host } = ctx.workspace;
				let gone = removed;
				if (removed.length) {
					const { deleted, skipped } = await host.deleteTracks!(removed.map(t => ({ id: t.id!, net: t.net })));
					gone = removed.filter(t => deleted.includes(t.id!));
					written = { deleted: deleted.length, ...skipped.length && { skipped } };
				}
				const draft = trackDraft(board, fresh, newVias);
				if (draft.tracks.length || draft.vias.length) {
					try {
						const drawn = await host.drawRouting!(draft);
						written = { ...written, tracks: drawn.tracks, vias: drawn.vias };
					}
					catch (error) {
						const restored = !gone.length || await host.drawRouting!(trackDraft(board, gone)).then(r => r.tracks === gone.length, () => false);
						throw new Error(`${error instanceof Error ? error.message : String(error)}. ${restored ? 'The old tracks were put back.' : 'The old tracks could not be put back; check the live PCB with get_tracks.'}`);
					}
				}
				written = { ...written, ...await settleTracks(ctx, board, gone, fresh) };
			});
			if (!result.applied)
				return result;
			return { ...result, written, ...report, next: written.mismatch ? 'The PCB does not match the edit (written.mismatch). Read it with get_tracks and fix those segments before anything else.' : 'run_drc to confirm; get_layout to look at it.' };
		},
	},
];
