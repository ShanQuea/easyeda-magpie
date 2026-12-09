import type { Localized } from '@jlc-magpie/model';
import type { RailLoad } from '../analyses';
import { formatQuantity, quantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'PWR-005',
	category: 'power',
	severity: 'warning',
	title: {
		zh: '线性稳压器发热',
		en: 'Linear regulator heat',
	},
	description: {
		zh: '线性稳压器把 (Vin − Vout) × Iout 全变成热。按负载电流估算（配置 > 器件库参数 > 内置常见芯片表 > LED 按电阻算），再按封装热阻估结温，和器件参数里的工作温度上限比。负载数据不全时算出来的是下限。',
		en: 'A linear regulator burns (Vin − Vout) × Iout as heat. Load current is estimated (config > part parameters > built-in table of common chips > LEDs from their resistors) and junction temperature from the package thermal resistance, compared with the rated operating temperature of the part. With missing load data the result is a lower bound.',
	},
	basis: {
		kind: 'physics',
		source: 'P = (Vin − Vout) × I，Tj = Ta + P × θJA',
		caveat: { zh: 'θJA 按封装取典型值，实际随铺铜面积变化很大；负载电流是估算', en: 'θJA is a typical value per package and varies a lot with copper area; load current is estimated' },
	},
	defaults: {
		/** 板子周围的环境温度 */
		ambient: 40,
		maxJunction: 0,
		margin: 25,
		thetaJA: {
			'SOT-23-5': 200,
			'SOT-23-6': 200,
			'SOT-23': 250,
			'SC-70': 300,
			'SOT-89': 120,
			'SOT-223': 90,
			'TO-252': 60,
			'DPAK': 60,
			'TO-263': 40,
			'TO-220': 60,
			'SOIC-8-EP': 50,
			'SOIC': 120,
			'SOP': 120,
			'MSOP': 150,
			'DFN': 70,
			'QFN': 50,
		} as Record<string, number>,
		/** 匹配不到时用这个 */
		defaultThetaJA: 150,
	},
	messages: {
		hot: {
			zh: '{ref}（{mpn}）{vin} 降到 {vout}，负载 {current} 时要耗掉 {power}，{pkg} 封装结温约 {tj}（上限 {max}）。{partial}可以换开关稳压、降低输入电压，或换大封装并加铺铜散热',
			en: '{ref} ({mpn}) drops {vin} to {vout}; at {current} it burns {power}, putting the {pkg} junction near {tj} (limit {max}). {partial}Consider a switching regulator, a lower input voltage, or a larger package with more copper',
		},
	},
	run({ get, options, report, unchecked }) {
		const rails = get('rails');
		const budget = get('loads');
		for (const reg of get('regulators')) {
			if (reg.topology !== 'linear' || !reg.inputNet || !reg.outputNet)
				continue;
			const vin = rails.voltageOf(reg.inputNet)?.value;
			const vout = reg.vout?.value ?? rails.voltageOf(reg.outputNet)?.value;
			const out = budget.outputOf(reg);
			if (!vin || !vout || vin <= vout || !out?.typ) {
				if (!vin || !vout)
					unchecked([reg.component.ref], { zh: '输入或输出电压未知', en: 'input or output voltage unknown' });
				continue;
			}
			const power = (vin - vout) * out.typ;
			const pkg = reg.component.footprint ?? '';
			const theta = thetaOf(pkg, options.thetaJA) ?? options.defaultThetaJA;
			const tj = options.ambient + power * theta;
			const max = options.maxJunction || maxJunction(reg.component.params) || 125;
			if (tj <= max - options.margin)
				continue;
			report({
				message: 'hot',
				severity: tj > max ? 'error' : 'warning',
				confidence: 'computed',
				refs: [reg.component.ref],
				nets: [reg.inputNet, reg.outputNet],
				params: {
					ref: reg.component.ref,
					mpn: reg.component.mpn ?? '?',
					vin: formatQuantity(quantity(vin, 'V')),
					vout: formatQuantity(quantity(vout, 'V')),
					current: formatQuantity(quantity(out.typ, 'A')),
					power: formatQuantity(quantity(power, 'W')),
					pkg: pkg || '?',
					tj: `${Math.round(tj)}°C`,
					max: `${max}°C`,
					partial: partial(out),
				},
			});
		}
	},
});

function maxJunction(params: Record<string, string>): number | undefined {
	const text = params['Operating Temperature'] ?? params['Operating Temperature Range'];
	if (!text || /@\s*\(?T[Aa]\b/.test(text))
		return undefined;
	const m = text.match(/~\s*\+?(\d+(?:\.\d+)?)\s*(?:℃|°C)/);
	return m ? Number(m[1]) : undefined;
}

export function thetaOf(footprint: string, table: Record<string, number>): number | undefined {
	const upper = footprint.toUpperCase();
	return Object.entries(table).find(([key]) => upper.includes(key.toUpperCase()))?.[1];
}

function partial(out: RailLoad): Localized {
	if (!out.unknown.length)
		return { zh: '', en: '' };
	const refs = listRefs(out.unknown.map(c => c.ref), 4);
	return {
		zh: `${refs} 的耗电没有数据，没算进去，实际更热。`,
		en: `No current data for ${refs}, so the real figure is higher. `,
	};
}
