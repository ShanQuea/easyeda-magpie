import type { Insights } from '@jlc-magpie/model';
import type { Regulator } from './analyses';
import type { AnalysisContext } from './engine/types';
import { quantity } from '@jlc-magpie/model';

export function buildInsights(ctx: AnalysisContext): Insights {
	const topo = ctx.get('topology');
	const budget = ctx.get('loads');
	const voltages = ctx.get('rails');
	const regulators = ctx.get('regulators').map(reg => ({
		ref: reg.component.ref,
		mpn: reg.component.mpn,
		kind: reg.kind,
		topology: reg.topology,
		dissipation: dissipation(reg),
		inputNet: reg.inputNet,
		outputNet: reg.outputNet,
		vinRange: reg.vinRange,
		vout: reg.vout,
		vref: reg.vref?.value,
		divider: reg.divider && {
			top: reg.divider.top.map(c => c.ref),
			bottom: reg.divider.bottom.map(c => c.ref),
		},
	}));

	const rails = ctx.get('rails').all.map(r => ({ net: r.net, voltage: r.voltage, source: r.source, nominal: r.nominal, loads: topo.pins(r.net).length, current: current(r.net) })).sort((a, b) => b.voltage.value - a.voltage.value);

	const bom = ctx.snapshot.components.filter(c => c.inBom);
	const kinds = new Map<string, string>();
	for (const c of bom)
		kinds.set(c.lcsc ?? `?${c.ref}`, c.partClass);
	const count = (cls: string) => [...kinds.values()].filter(v => v === cls).length;

	function current(net: string) {
		const load = budget.rails.get(net);
		if (!load?.typ)
			return undefined;
		return { typ: quantity(load.typ, 'A'), peak: quantity(load.peak, 'A'), partial: load.unknown.length > 0 };
	}

	function dissipation(reg: Regulator) {
		const vin = voltages.voltageOf(reg.inputNet)?.value;
		const vout = reg.vout?.value;
		const out = budget.outputOf(reg);
		if (reg.topology !== 'linear' || !vin || !vout || vin <= vout || !out?.typ)
			return undefined;
		return quantity((vin - vout) * out.typ, 'W');
	}

	return {
		regulators,
		rails,
		bom: {
			components: bom.length,
			lines: kinds.size,
			basicKinds: count('basic') + count('preferred'),
			extendedKinds: count('extended'),
			unknownKinds: count('unknown'),
		},
	};
}
