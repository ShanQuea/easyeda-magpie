import type { Component } from '@jlc-magpie/model';
import type { Layout, Topology } from '../analyses';
import { parseQuantity } from '@jlc-magpie/model';
import { distance, trackLength } from '../analyses';
import { microstripCapacitancePerMm, stackupOf } from '../analyses/stackup';
import { defineRule } from '../engine/types';
import { isSupplyPin } from './util';

export default defineRule({
	id: 'PCB-003',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '晶振走线电容超出负载电容余量',
		en: 'Crystal trace capacitance exceeds the load budget',
	},
	description: {
		zh: '晶振实际看到的负载是两侧（负载电容 + 走线电容）的串联，再加芯片引脚电容。按 IPC-2141 微带线公式和叠层算出每侧走线电容，和器件参数里的负载电容 CL 对账：只算走线就已经超过 CL 时，频率一定偏低，芯片引脚电容还会让它更低。器件没写 CL 或缺负载电容时不判断。',
		en: 'A crystal sees the series combination of (load cap + trace capacitance) on each side, plus the chip pin capacitance. Trace capacitance comes from the IPC-2141 microstrip formula and the stackup; if traces alone already push the load past the rated CL, the crystal will run slow, and pin capacitance makes it worse. Skipped when CL or the load caps are unknown.',
	},
	basis: {
		kind: 'standard',
		source: 'IPC-2141 微带线电容公式 + 器件参数里的负载电容 CL',
		caveat: { zh: '叠层未知时按 1.6mm、εr 4.5 估；芯片引脚电容没算，结论偏宽松', en: 'Unknown stack-ups assume 1.6mm and εr 4.5; chip pin capacitance is left out, so the check is lenient' },
	},
	needs: ['pcb'],
	defaults: {},
	messages: {
		over: {
			zh: '{ref}（CL {cl}）两侧负载电容 {caps}，加上走线电容（{traces}）后已经是 {effective}，还没算 {ic} 的引脚电容，频率会偏低。把晶振挪近 {ic}、缩短走线，或者减小负载电容',
			en: '{ref} (CL {cl}) has load caps {caps}; with trace capacitance ({traces}) the load is already {effective} before counting the pins of {ic}, so it will run slow. Move it closer to {ic}, shorten the traces, or reduce the load caps',
		},
	},
	run({ snapshot, get, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		const topo = get('topology');
		for (const x of snapshot.components) {
			if (x.kind !== 'crystal' || x.pins.some(p => isSupplyPin(p.name)))
				continue;
			const cl = parseQuantity(x.params['Load Capacitance'], 'F')?.value;
			const nets = [...new Set(x.pins.map(p => p.net).filter((n): n is string => !!n && !topo.isGround(n)))];
			if (!cl || nets.length !== 2)
				continue;
			const a = side(nets[0]!, x, topo, pcb);
			const b = side(nets[1]!, x, topo, pcb);
			if (!a || !b)
				continue;
			const effective = series(a.cap + a.trace, b.cap + b.trace);
			if (effective <= cl)
				continue;
			const ic = a.ic ?? b.ic ?? '?';
			report({
				message: 'over',
				confidence: 'computed',
				refs: [x.ref, a.capRef, b.capRef, ...(ic === '?' ? [] : [ic])],
				nets,
				params: {
					ref: x.ref,
					cl: pf(cl),
					caps: `${pf(a.cap)} / ${pf(b.cap)}`,
					traces: `${a.length.toFixed(1)}mm ≈ ${pf(a.trace)}, ${b.length.toFixed(1)}mm ≈ ${pf(b.trace)}`,
					effective: pf(effective),
					ic,
				},
			});
		}
	},
});

interface Side {
	cap: number;
	capRef: string;
	trace: number;
	length: number;
	ic?: string;
}

function side(net: string, crystal: Component, topo: Topology, pcb: Layout): Side | undefined {
	const load = topo.componentsOn(net, 'capacitor').find(c => c.value && topo.isGround(topo.otherEnd(c, net)));
	if (!load?.value)
		return undefined;
	const ic = topo.componentsOn(net, 'ic')[0]?.ref;
	const tracks = pcb.tracks(net);
	// 没布线时按晶振到芯片引脚的直线距离估
	let length = tracks.reduce((s, t) => s + trackLength(t), 0);
	if (!length && ic) {
		const own = pcb.pads(net).filter(p => p.component.ref === crystal.ref);
		const chip = pcb.pads(net).filter(p => p.component.ref === ic);
		length = Math.min(...own.flatMap(o => chip.map(c => distance(o, c))));
	}
	if (!Number.isFinite(length) || !length)
		return undefined;
	const width = tracks.length ? tracks.reduce((s, t) => s + t.width * trackLength(t), 0) / (length || 1) : 0.2;
	return { cap: load.value.value, capRef: load.ref, trace: length * capacitancePerMm(pcb, width), length, ic };
}

export function capacitancePerMm(pcb: Layout, width: number): number {
	return microstripCapacitancePerMm(stackupOf(pcb.board), width);
}

export function series(a: number, b: number): number {
	return (a * b) / (a + b);
}

function pf(farads: number): string {
	return `${Number((farads * 1e12).toPrecision(2))}pF`;
}
