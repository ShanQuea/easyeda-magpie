import { ipc2221 } from '../analyses';
import { defineRule } from '../engine/types';
import { rough } from './pcb-001-track-current';

export default defineRule({
	id: 'PCB-004',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '电源换层过孔不够',
		en: 'Too few vias on a power net',
	},
	description: {
		zh: '电源网络在不同层都有走线时，电流要从过孔过。把孔壁当成宽 π×孔径、厚度为孔铜的内层导线，按 IPC-2221 算每个过孔能过的电流，全网过孔加起来不够估算电流时提醒。网络有铺铜时不查。',
		en: 'When a power net is routed on several layers, current has to pass through vias. Treats each via barrel as an internal conductor π × drill wide and plating-thick, sizes it with IPC-2221, and warns when all vias on the net together cannot carry the estimated current. Nets with a copper pour are skipped.',
	},
	basis: {
		kind: 'standard',
		source: 'IPC-2221B，把孔壁当成宽 π×孔径的内层导线',
		caveat: { zh: '这种换算是业内常用近似，不是 IPC 条文；孔铜按 18µm', en: 'Treating the barrel as an inner conductor is a common approximation, not an IPC clause; plating assumed 18µm' },
	},
	needs: ['pcb'],
	defaults: {
		plating: 0.018,
		rise: 10,
	},
	messages: {
		few: {
			zh: '{net} 在 {layers} 之间换层只有 {count} 个过孔（孔径 {drill}），合计约能过 {capacity}，这路估计峰值 {current}，建议至少 {need} 个',
			en: '{net} changes layers ({layers}) through only {count} via(s) ({drill} drill), good for about {capacity} in total against an estimated {current} peak; use at least {need}',
		},
	},
	run({ get, options, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		for (const [net, load] of get('loads').rails) {
			if (!load.peak || pcb.hasPour(net))
				continue;
			const layers = [...new Set(pcb.tracks(net).map(t => t.layer))];
			const vias = pcb.vias(net);
			if (layers.length < 2 || !vias.length)
				continue;
			const drill = Math.min(...vias.map(v => v.drill));
			const each = ipc2221(Math.PI * drill, options.plating, false, options.rise);
			const capacity = each * vias.length;
			if (capacity >= load.peak)
				continue;
			report({
				message: 'few',
				confidence: 'computed',
				nets: [net],
				params: {
					net,
					layers: layers.join(' / '),
					count: vias.length,
					drill: `${drill.toFixed(2)}mm`,
					capacity: rough(capacity),
					current: rough(load.peak),
					need: Math.ceil(load.peak / each),
				},
			});
		}
	},
});
