import { defineRule } from '../engine/types';

export default defineRule({
	id: 'NET-002',
	category: 'connectivity',
	severity: 'warning',
	title: {
		zh: '网络只连了一个引脚',
		en: 'Net with a single pin',
	},
	description: {
		zh: '起了名字的网络只连着一个引脚，多半是网络标签写错（大小写、多空格、O 和 0）或者忘了接另一头，这根线实际上是断的。网络名只是重复引脚自己的名字（给大芯片每个脚都贴了同名标签）的不算。',
		en: 'A named net that reaches only one pin. Usually a mistyped label (case, stray space, O vs 0) or a forgotten connection, so the signal is actually open.',
	},
	basis: {
		kind: 'heuristic',
		source: '有名字的网络只连一个脚，多半是标签写错或漏接',
	},
	defaults: {},
	messages: {
		alone: {
			zh: '网络 {net} 只连着 {ref} 的 {pin} 脚，检查标签是否写错或漏接',
			en: 'Net {net} only reaches {ref} pin {pin}; check for a mistyped label or a missing connection',
		},
	},
	run({ get, report }) {
		const topo = get('topology');
		for (const net of topo.netNames) {
			const pins = topo.pins(net);
			if (pins.length !== 1 || topo.isAutoNamed(net))
				continue;
			const { component, pin } = pins[0]!;
			if (restates(net, pin.name) || restates(net, pin.number))
				continue;
			report({ message: 'alone', confidence: 'heuristic', refs: [component.ref], nets: [net], params: { net, ref: component.ref, pin: pin.name } });
		}
	},
});

function restates(net: string, pinName: string): boolean {
	const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^P(?=\d)/, '');
	return !!pinName && norm(net) === norm(pinName);
}
