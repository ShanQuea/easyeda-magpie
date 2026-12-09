import type { Track, Via } from '@jlc-magpie/model';
import type { RouteTask } from './task';

export interface RouteOutput {
	tracks: Track[];
	vias: Via[];
}

export interface RawTrace {
	connection_name: string;
	route: Array<
		| { route_type: 'wire'; x: number; y: number; width: number; layer: string }
		| { route_type: 'via'; x: number; y: number; from_layer: string; to_layer: string; via_diameter?: number; via_hole_diameter?: number }
	>;
}

export function convert(traces: RawTrace[], task: RouteTask): RouteOutput {
	const nets = [...task.nets].sort((a, b) => b.length - a.length);
	const netOf = (name: string) => task.nets.includes(name) ? name : nets.find(n => name.startsWith(`${n}_`)) ?? name;
	const tracks: Track[] = [];
	const vias: Via[] = [];
	for (const t of traces) {
		const net = netOf(t.connection_name);
		const r = t.route;
		for (let i = 0; i < r.length; i++) {
			const p = r[i]!;
			if (p.route_type === 'via') {
				vias.push({ net, x: p.x, y: p.y, diameter: p.via_diameter ?? task.viaDiameter, drill: p.via_hole_diameter ?? task.srj.minViaHoleDiameter });
				continue;
			}
			const q = r[i + 1];
			if (q?.route_type === 'wire' && q.layer === p.layer && (q.x !== p.x || q.y !== p.y))
				tracks.push({ net, layer: p.layer, x1: p.x, y1: p.y, x2: q.x, y2: q.y, width: Math.max(p.width, q.width) });
		}
	}
	return { tracks, vias };
}
