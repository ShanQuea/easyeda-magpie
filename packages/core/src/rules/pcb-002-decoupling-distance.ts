import type { Component } from '@jlc-magpie/model';
import type { Layout, Topology } from '../analyses';
import { distance } from '../analyses';
import { defineRule } from '../engine/types';
import { capacitorType, isSupplyPin } from './util';

export interface DecouplingSample {
	ic: string;
	net: string;
	cap: string;
	/** 芯片电源脚到最近陶瓷电容焊盘，mm */
	distance: number;
	radius: number;
}

export default defineRule({
	id: 'PCB-002',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '去耦电容放得比同板其它芯片远',
		en: 'Decoupling capacitor much farther than elsewhere on the board',
	},
	description: {
		zh: '量每颗芯片每个电源网络到最近陶瓷电容的距离。不用固定阈值，而是跟这块板自己比：明显比板上其它芯片的去耦电容远（超过中位数的两倍），而且已经出了芯片自身的范围，才提出来。样本太少时不判断。',
		en: 'Measures, for every chip supply net, the distance to the nearest ceramic capacitor. Instead of a fixed limit it compares against the board itself: flagged only when clearly farther than the rest of the board (over twice the median) and outside the chip’s own footprint. Skipped when there are too few samples.',
	},
	basis: {
		kind: 'heuristic',
		source: '和这块板上其它芯片的去耦距离比',
		caveat: { zh: '不按固定距离判断，只找明显的离群；高速芯片要不要更近，看手册的布局建议', en: 'No fixed distance: only flags clear outliers on this board; follow the layout guide in the datasheet for fast parts' },
	},
	needs: ['pcb'],
	defaults: {},
	messages: {
		far: {
			zh: '{ref} 的 {net} 电源脚离最近的电容 {cap} 有 {distance}，这块板上其它芯片的去耦电容一般在 {median} 左右，挪到电源脚旁边',
			en: 'The {net} supply pins of {ref} are {distance} from the nearest capacitor {cap}, while other chips on this board keep theirs around {median}; move it next to the pins',
		},
	},
	run({ snapshot, get, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		const samples = decouplingSamples(snapshot.components, get('topology'), pcb);
		if (samples.length < 4)
			return;
		const sorted = samples.map(s => s.distance).sort((a, b) => a - b);
		const median = sorted[Math.floor(sorted.length / 2)]!;
		for (const s of samples) {
			if (s.distance <= median * 2 || s.distance <= s.radius)
				continue;
			report({
				message: 'far',
				confidence: 'computed',
				refs: [s.ic, s.cap],
				nets: [s.net],
				params: { ref: s.ic, net: s.net, cap: s.cap, distance: `${s.distance.toFixed(1)}mm`, median: `${median.toFixed(1)}mm` },
			});
		}
	},
});

export function decouplingSamples(components: Component[], topo: Topology, pcb: Layout): DecouplingSample[] {
	const ceramic = (c: Component) => capacitorType(c) !== 'electrolytic' && capacitorType(c) !== 'tantalum';
	const samples: DecouplingSample[] = [];
	for (const ic of components) {
		const placed = ic.kind === 'ic' ? pcb.component(ic.ref) : undefined;
		if (!placed?.pads.length)
			continue;
		const radius = Math.max(...placed.pads.map(p => distance(p, placed)));
		const nets = new Set(ic.pins.filter(p => p.net && !topo.isGround(p.net) && isSupplyPin(p.name)).map(p => p.net!));
		for (const net of nets) {
			const caps = new Set(topo.componentsOn(net, 'capacitor').filter(c => ceramic(c) && topo.isGround(topo.otherEnd(c, net))).map(c => c.ref));
			const icPads = pcb.pads(net).filter(p => p.component.ref === ic.ref);
			const capPads = pcb.pads(net).filter(p => caps.has(p.component.ref));
			let best: DecouplingSample | undefined;
			for (const a of icPads) {
				for (const b of capPads) {
					const d = distance(a, b);
					if (!best || d < best.distance)
						best = { ic: ic.ref, net, cap: b.component.ref, distance: d, radius };
				}
			}
			if (best)
				samples.push(best);
		}
	}
	return samples;
}
