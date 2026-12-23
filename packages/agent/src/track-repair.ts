import type { Shape } from '@jlc-magpie/core';
import type { Board, Track } from '@jlc-magpie/model';
import type { Tool } from './tools';
import { copperOf, gap } from '@jlc-magpie/core';
import { verifyPcbDrc } from './measure-tools';
import { routingBoardChanges, routingBoardKey } from './routing-diagnostics';
import { draw } from './tools';
import { settleTracks } from './track-tools';

type Point = [number, number];
const MM = 0.0254;
const EPS = 0.001;
const offsets = [0.10, 0.15, 0.2, 0.3, 0.45, 0.6, 0.8, 1.2, 1.6, 2];
const rounded = (n: number) => Number(n.toFixed(3));

export function trackDetours(board: Board, track: Track, holeClearance: number, proposed?: Point[]) {
	const dx = track.x2 - track.x1;
	const dy = track.y2 - track.y1;
	const length = Math.hypot(dx, dy);
	if (!length || !track.net)
		return [];
	const start: Point = [track.x1, track.y1];
	const end: Point = [track.x2, track.y2];
	const vx = dx / length;
	const vy = dy / length;
	const shape = ([x1, y1]: Point, [x2, y2]: Point): Shape => ({ kind: 'capsule', x1, y1, x2, y2, r: track.width / 2 });
	const original = shape(start, end);
	const unassigned = '\0';
	const copper = copperOf({
		...board,
		tracks: board.tracks.filter(t => t !== track).map(t => ({ ...t, net: t.net || unassigned })),
		vias: board.vias.map(v => ({ ...v, net: v.net || unassigned })),
		components: board.components.map(part => ({ ...part, pads: part.pads.map(p => ({ ...p, net: p.net || unassigned })) })),
	}).filter(c => c.layers === 'all' || c.layers.includes(track.layer));
	const contacts = copper.filter(c => c.net === track.net && gap(original, c.shape).d <= EPS);
	const others = copper.filter(c => c.net !== track.net);
	const holes: Shape[] = board.components.flatMap(part => (part.holes ?? []).map(([x1, y1, x2, y2]) => ({
		kind: 'rect' as const,
		x: (x1 + x2) / 2,
		y: (y1 + y2) / 2,
		w: x2 - x1,
		h: y2 - y1,
	})));
	const copperMin = board.rules?.clearance ?? 0.15;
	const edgeMin = (board.rules?.edge ?? 0) + track.width / 2;
	const candidates: Array<{ offset?: number; points: Point[] }> = proposed
		? [{ points: proposed }]
		: offsets.filter(lead => 2 * lead < length - EPS).flatMap(lead =>
				[-lead, lead].map(offset => ({
					offset,
					points: [
						[track.x1 + vx * lead - vy * offset, track.y1 + vy * lead + vx * offset],
						[track.x2 - vx * lead - vy * offset, track.y2 - vy * lead + vx * offset],
					] as Point[],
				})));
	return candidates.filter(({ points }) => {
		if (board.outline) {
			const [left, bottom, right, top] = board.outline;
			if (points.some(([x, y]) => x < left + edgeMin || x > right - edgeMin || y < bottom + edgeMin || y > top - edgeMin))
				return false;
		}
		const path = [start, ...points, end];
		const segments = path.slice(1).map((point, i) => shape(path[i]!, point));
		if (proposed) {
			const moves = path.slice(1).map(([x, y], i) => [x - path[i]![0], y - path[i]![1]] as Point);
			if (points.some(point => gap(shape(point, point), original).d > 25 + EPS)
				|| moves.some(([x, y], i) => {
					const len = Math.hypot(x, y);
					if (len <= EPS)
						return true;
					const previous = moves[i - 1];
					if (!previous)
						return false;
					const prevLen = Math.hypot(previous[0], previous[1]);
					return prevLen > EPS && (x * previous[0] + y * previous[1]) / (len * prevLen) < -0.999;
				})
				|| segments.some((segment, i) => segments.slice(i + 2).some(next => gap(segment, next).d <= EPS))) {
				return false;
			}
		}
		const nearest = (target: Shape) => Math.min(...segments.map(segment => gap(segment, target).d));
		return contacts.every(c => nearest(c.shape) <= EPS)
			&& others.every(c => nearest(c.shape) >= copperMin - 1e-4)
			&& holes.every(hole => nearest(hole) >= holeClearance - EPS);
	});
}

export const repairTrackTool: Tool = {
	name: 'repair_track_clearance',
	description: 'Evaluate and write a local detour on a straight track using its native ID. Inspect the endpoints and suggested offsets, or design your own short path by passing waypoints in mm from the outline bottom-left. The existing endpoints are added automatically. Preview first, then repeat the same waypoints or choose a returned offset with apply:true. The tool validates geometry and branch contacts, rebuilds pours, and runs native DRC. If the corridor is blocked, evaluate the specific neighboring track or preview a small component move.',
	input: {
		type: 'object',
		properties: {
			id: { type: 'string', description: 'Track ID from get_tracks or the ids of a run_drc sample, e.g. fd06393199289786 (not the e829-style screen label)' },
			offset: { type: 'number', description: 'Signed detour offset from the preview, in mm' },
			waypoints: { type: 'array', items: { type: 'array' }, description: 'One to 32 intermediate [x,y] points in board-relative mm, excluding the fixed endpoints. Alternative to offset.' },
			holeClearance: { type: 'number', description: 'Optional stricter slot/hole clearance target in mm from the DRC rule' },
			apply: { type: 'boolean', description: 'Apply one selected offset. Default is preview only.' },
		},
		required: ['id'],
	},
	async run(ctx, input) {
		const { workspace } = ctx;
		if (typeof input.id !== 'string' || !input.id || input.id.length > 128)
			throw new Error('Provide one native PCB track ID');
		await workspace.refresh({ pcbOnly: true });
		const board = workspace.snapshot?.board;
		if (!board)
			throw new Error(`Cannot read the active PCB (${workspace.boardStatus})`);
		const track = board.tracks.find(t => t.id === input.id);
		if (!track?.net) {
			return {
				applied: false,
				id: input.id,
				reason: track ? 'track_has_no_net' : 'track_not_found',
				next: /^e\d+$/i.test(input.id)
					? 'That is an EasyEDA screen label, not a track ID. Use the ids listed at the end of the run_drc sample, or get_tracks.'
					: 'Check the exact object and ID in the current PCB native DRC results. This tool only edits straight copper tracks with a net. Do not retry the same ID unless the active PCB or DRC result changes.',
			};
		}
		const layer = board.layerIds?.[track.layer];
		const requested = input.holeClearance;
		if (requested !== undefined && (typeof requested !== 'number' || !Number.isFinite(requested) || requested < 0 || requested > 5))
			throw new Error('holeClearance must be between 0 and 5 mm');
		const holeClearance = Math.max(board.rules?.hole ?? 0.3, requested ?? 0);
		const [ox, oy] = board.outline ?? [0, 0];
		const relative = ([x, y]: Point) => [rounded(x - ox), rounded(y - oy)];
		const points = input.waypoints;
		if (points !== undefined && (input.offset !== undefined || !Array.isArray(points) || points.length < 1 || points.length > 32
			|| points.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)))) {
			throw new Error('Pass one to 32 finite [x,y] waypoints without an offset');
		}
		const proposed = (points as Point[] | undefined)?.map(([x, y]): Point => [x + ox, y + oy]);
		const choices = trackDetours(board, track, holeClearance, proposed);
		if (input.apply !== true || !choices.length) {
			return {
				applied: false,
				id: track.id,
				net: track.net,
				layer: track.layer,
				start: relative([track.x1, track.y1]),
				end: relative([track.x2, track.y2]),
				width: track.width,
				holeClearance,
				...proposed && { candidateAccepted: choices.length > 0 },
				choices: choices.map(({ offset, points }) => ({ offset, waypoints: points.map(relative) })),
				...!choices.length && { next: 'Preview a small move of the component near the violation with route_board placement. If a neighboring track is the obstacle, inspect its ID and preview a local detour on it. Preserve USB connector alignment and isolation clearances.' },
			};
		}
		const choice = choices.find(c => c.offset === input.offset);
		if (!choice || !layer)
			throw new Error('Choose an offset from the latest preview on a writable copper layer');
		if (!workspace.host.patchTrack || !workspace.host.runDrc)
			throw new Error('This host must support local track edits and native DRC');
		const patch = workspace.host.patchTrack;
		const previewKey = routingBoardKey(board);
		let written: Awaited<ReturnType<typeof patch>> & Awaited<ReturnType<typeof settleTracks>> | undefined;
		const result = await draw(ctx, 'patchTrack', [
			ctx.locale === 'zh' ? `局部改线 ${track.id} (${track.net})，保持原线宽和两端接点` : `Detour ${track.id} (${track.net}), keeping width and both endpoints`,
			ctx.locale === 'zh' ? '如原生 DRC 持续报连接错误，保存 PCB 并重开该标签页后复查' : 'If native connection errors persist, save and reopen the PCB tab for a final DRC',
		], async () => {
			await workspace.refresh({ pcbOnly: true });
			const latest = workspace.snapshot?.board;
			if (!latest || routingBoardChanges(previewKey, routingBoardKey(latest)).length)
				throw new Error('PCB changed after preview. Preview the repair again.');
			written = await patch(track.id!, { net: track.net!, layer, x1: track.x1 / MM, y1: track.y1 / MM, x2: track.x2 / MM, y2: track.y2 / MM, width: track.width / MM }, choice.points.map(([x, y]) => [x / MM, y / MM]));
			const path: Point[] = [[track.x1, track.y1], ...choice.points, [track.x2, track.y2]];
			const want = path.slice(1).map(([x2, y2], i): Track => ({ net: track.net, layer: track.layer, width: track.width, x1: path[i]![0], y1: path[i]![1], x2, y2 }));
			written = { ...written, ...await settleTracks(ctx, latest, [track], want) };
		});
		if (!result.applied)
			return result;
		workspace.routed = undefined;
		const verification = await verifyPcbDrc(workspace, true).catch((error: unknown) => ({ passed: false, error: String(error) }));
		return { ...result, written, verification, ...written?.mismatch && { next: 'The PCB does not match the detour (written.mismatch). Read it with get_tracks and fix those segments with edit_tracks.' } };
	},
};
