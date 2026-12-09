import type { Rails, Topology } from '../analyses';
import { defineRule } from '../engine/types';
import { isSupplyPin } from './util';

const GATE_DRIVER_PIN = /^(?:[HL]O[HL]?\d*|G[HL]_?[A-C1-3]?|[HL]S?G\d*|[UL]G(?:ATE)?\d*|HGATE\d*)$/i;

export default defineRule({
	id: 'MOS-001',
	category: 'interface',
	severity: 'warning',
	title: {
		zh: 'MOS 管栅极没有下拉',
		en: 'MOSFET gate without pull-down',
	},
	description: {
		zh: '由芯片 IO 驱动的 MOS 管，栅极到源极（或地、电源）没有电阻。上电、复位、烧录时 IO 是高阻，栅极悬空会让管子半开或误导通，负载乱动、发热。常用 10k~100k。由专用栅极驱动芯片（HO/LO、GH/GL 输出）驱动的不查，驱动芯片欠压时自己会拉低。',
		en: 'A MOSFET driven from an IC pin with no resistor from gate to source (or ground / a rail). IO pins are high-impedance during power-up, reset and flashing, so a floating gate can half-turn-on the FET. 10k to 100k is typical.',
	},
	basis: {
		kind: 'practice',
		source: 'MCU 驱动的 MOS 栅极加下拉，防止上电和复位时 IO 高阻误导通',
	},
	defaults: {},
	messages: {
		missing: {
			zh: '{ref} 的栅极由 {driver} 驱动，但没有下拉电阻，上电和复位时可能误导通',
			en: '{ref} gate is driven by {driver} but has no pull-down, so it may turn on during power-up or reset',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		const rails = get('rails');
		for (const q of snapshot.components) {
			if (q.kind !== 'transistor')
				continue;
			const gate = q.pins.find(p => /^G$/i.test(p.name))?.net;
			const source = q.pins.find(p => /^S$/i.test(p.name))?.net;
			if (!gate || !source || fixed(gate, topo, rails))
				continue;

			const nets = [gate, ...topo.componentsOn(gate, 'resistor').map(r => topo.otherEnd(r, gate)).filter((n): n is string => !!n && !fixed(n, topo, rails))];
			const drivers = nets.flatMap(n => topo.pins(n)).filter(({ component, pin }) => component !== q && component.kind === 'ic' && !isSupplyPin(pin.name));
			if (!drivers.length || drivers.some(d => GATE_DRIVER_PIN.test(d.pin.name)))
				continue;
			const pulled = nets.some(n => topo.componentsOn(n, 'resistor').some((r) => {
				const other = topo.otherEnd(r, n);
				return !!other && (other === source || fixed(other, topo, rails));
			}));
			if (pulled)
				continue;
			const driver = drivers[0]!;
			report({
				message: 'missing',
				confidence: 'heuristic',
				refs: [q.ref, driver.component.ref],
				nets: [gate],
				params: { ref: q.ref, driver: `${driver.component.ref} ${driver.pin.name}` },
			});
		}
	},
});

function fixed(net: string, topo: Topology, rails: Rails): boolean {
	return topo.isGround(net) || !!rails.get(net);
}
