import type { Component } from '@jlc-magpie/model';
import type { Topology } from '../analyses';
import { formatQuantity, quantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';

const CANH = /^CAN_?H$/i;
const CANL = /^CAN_?L$/i;
const RL_MIN = 100;
const RL_MAX = 130;

export default defineRule({
	id: 'CAN-001',
	category: 'interface',
	severity: 'warning',
	title: {
		zh: 'CAN 终端电阻',
		en: 'CAN termination',
	},
	description: {
		zh: 'ISO 11898-2 要求高速 CAN 总线两端各有一个 100~130Ω（标称 120Ω）的终端电阻，跨在 CANH、CANL 之间。查收发器的 CANH/CANL：直接跨接的电阻，或者两颗串联、中点接电容到地的分裂终端，按总阻值比对。板上没有终端时只提示，因为节点不在总线两端就不该加；终端经跳线、拨码开关接入的不查。',
		en: 'ISO 11898-2 puts a 100–130Ω (120Ω nominal) termination across CANH and CANL at each end of a high-speed CAN bus. Checks resistors across the transceiver’s CANH/CANL, including split termination (two resistors with a capacitor to ground at the midpoint), against that range. A missing termination is only noted, since nodes in the middle of the bus must not have one; switchable terminations are skipped.',
	},
	basis: {
		kind: 'standard',
		source: 'ISO 11898-2 高速 CAN 物理层：终端电阻 RL 100~130Ω',
	},
	defaults: {},
	messages: {
		missing: {
			zh: '{ic} 的 CANH/CANL 之间没有终端电阻。如果这块板在总线一端，要加 120Ω（或两颗 60Ω 加中点电容的分裂终端）；在中间可以忽略',
			en: 'No termination across CANH/CANL of {ic}. If this board sits at one end of the bus add 120Ω (or a split 2 × 60Ω with a midpoint capacitor); ignore it for a mid-bus node',
		},
		value: {
			zh: '{ic} 的 CAN 终端 {refs} 合计 {value}，ISO 11898-2 要求 100~130Ω。{hint}',
			en: 'CAN termination {refs} on {ic} totals {value}; ISO 11898-2 asks for 100–130Ω. {hint}',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		for (const ic of snapshot.components) {
			if (ic.kind !== 'ic')
				continue;
			const h = ic.pins.find(p => CANH.test(p.name))?.net;
			const l = ic.pins.find(p => CANL.test(p.name))?.net;
			if (!h || !l || h === l)
				continue;
			const nets = [h, ...through(h, topo)];
			const lows = [l, ...through(l, topo)];
			if ([...nets, ...lows].some(n => topo.pins(n).some(p => p.component.kind === 'switch' || /^(?:JP|SW)\d/i.test(p.component.ref))))
				continue;
			const paths = terminations(nets, lows, topo);
			if (!paths.length) {
				report({ message: 'missing', severity: 'info', confidence: 'heuristic', refs: [ic.ref], nets: [h, l], params: { ic: ic.ref } });
				continue;
			}
			const total = 1 / paths.reduce((sum, p) => sum + 1 / p.ohms, 0);
			if (total >= RL_MIN && total <= RL_MAX)
				continue;
			const refs = paths.flatMap(p => p.parts.map(c => c.ref));
			report({
				message: 'value',
				confidence: 'computed',
				refs: [ic.ref, ...refs],
				nets: [h, l],
				params: {
					ic: ic.ref,
					refs: refs.join('、'),
					value: formatQuantity(quantity(Number(total.toPrecision(3)), 'Ω')),
					hint: paths.length > 1
						? { zh: '板上并了不止一个终端，只保留一个。', en: 'More than one termination is fitted in parallel; keep one.' }
						: { zh: '', en: '' },
				},
			});
		}
	},
});

function through(start: string, topo: Topology): string[] {
	const out: string[] = [];
	for (const c of topo.componentsOn(start)) {
		if (c.kind !== 'inductor' && c.kind !== 'ferrite' && !(c.kind === 'resistor' && (c.value?.value ?? Infinity) <= 10))
			continue;
		const next = c.pins.length === 2 ? topo.otherEnd(c, start) : undefined;
		if (next && next !== start && !topo.isGround(next))
			out.push(next);
	}
	return out;
}

function terminations(highs: string[], lows: string[], topo: Topology): { ohms: number; parts: Component[] }[] {
	const out: { ohms: number; parts: Component[] }[] = [];
	for (const h of highs) {
		for (const r of topo.componentsOn(h, 'resistor')) {
			const other = topo.otherEnd(r, h);
			const ohms = r.value?.value;
			if (!other || !ohms || ohms <= 10)
				continue;
			if (lows.includes(other)) {
				out.push({ ohms, parts: [r] });
				continue;
			}
			const mates = topo.componentsOn(other, 'resistor').filter(m => m !== r && lows.includes(topo.otherEnd(m, other) ?? ''));
			const cap = topo.componentsOn(other, 'capacitor').some(c => topo.isGround(topo.otherEnd(c, other)));
			if (mates.length && cap)
				out.push({ ohms: ohms + (mates[0]!.value?.value ?? 0), parts: [r, mates[0]!] });
		}
	}
	return out;
}
