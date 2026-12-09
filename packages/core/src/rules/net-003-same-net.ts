import { defineRule } from '../engine/types';
import { listRefs } from './util';

const SHORTABLE = new Set(['resistor', 'capacitor', 'inductor', 'ferrite', 'diode', 'led']);

export default defineRule({
	id: 'NET-003',
	category: 'connectivity',
	severity: 'warning',
	title: {
		zh: '两脚器件两端接在同一个网络',
		en: 'Two-pin part shorted to one net',
	},
	description: {
		zh: '电阻、电容、电感、磁珠、二极管两只脚接在同一个网络上，这颗器件什么也不做。多半是连线接错，或者两个本该分开的网络被同名的网络标签并到了一起，ERC 和 DRC 都看不出来。0Ω 电阻和不贴的器件不算。',
		en: 'A resistor, capacitor, inductor, ferrite or diode with both pins on one net does nothing. Usually a wiring slip, or two nets merged by a shared label, which ERC and DRC cannot see. 0Ω links and unfitted parts are skipped.',
	},
	basis: {
		kind: 'physics',
		source: '两端同电位，器件不起作用',
	},
	defaults: {},
	messages: {
		shorted: {
			zh: '{refs} 两只脚都接在 {net} 上，起不到作用。检查连线，或者是不是有两个网络被同名标签并到了一起',
			en: '{refs} have both pins on {net} and do nothing. Check the wiring, or whether two nets were merged by a shared label',
		},
	},
	run({ snapshot, report }) {
		const byNet = new Map<string, string[]>();
		for (const c of snapshot.components) {
			if (!SHORTABLE.has(c.kind) || !c.inBom || c.pins.length !== 2 || c.ref.includes('?'))
				continue;
			const [a, b] = c.pins.map(p => p.net);
			if (!a || a !== b || (c.kind === 'resistor' && c.value?.value === 0))
				continue;
			byNet.set(a, [...byNet.get(a) ?? [], c.ref]);
		}
		for (const [net, refs] of byNet)
			report({ message: 'shorted', confidence: 'computed', refs, nets: [net], params: { refs: listRefs(refs), net } });
	},
});
