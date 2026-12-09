import type { Component, Localized, PartClass, Quantity } from '@jlc-magpie/model';
import type { Rails } from '../analyses';
import { parseQuantity } from '@jlc-magpie/model';

export function listRefs(refs: string[], max = 6): string {
	if (refs.length <= max)
		return refs.join(', ');
	return `${refs.slice(0, max).join(', ')} … (${refs.length})`;
}

export function percent(ratio: number, digits = 1): string {
	return `${(ratio * 100).toFixed(digits)}%`;
}

const RATED_VOLTAGE_KEYS = ['Voltage Rating', 'Voltage Rated', 'Rated Voltage', 'Voltage - Rated'];

export function ratedVoltage(c: Component): Quantity | undefined {
	for (const key of RATED_VOLTAGE_KEYS) {
		const v = parseQuantity(c.params[key], 'V');
		if (v)
			return v;
	}
	return undefined;
}

export type CapacitorType = 'ceramic' | 'electrolytic' | 'tantalum' | 'other';

/** 工作电压 / 额定电压 的建议上限 */
export const DEFAULT_DERATING: Record<CapacitorType, number> = {
	ceramic: 0.5,
	electrolytic: 0.8,
	tantalum: 0.5,
	other: 0.8,
};

export const CAPACITOR_TYPE_NAME: Record<CapacitorType, Localized> = {
	ceramic: { zh: '陶瓷', en: 'ceramic' },
	electrolytic: { zh: '电解', en: 'electrolytic' },
	tantalum: { zh: '钽', en: 'tantalum' },
	other: { zh: '其它', en: 'other' },
};

export function capacitorType(c: Component): CapacitorType {
	const text = `${c.mpn ?? ''} ${c.description ?? ''} ${c.params.Type ?? ''}`;
	if (/钽|tantalum/i.test(text))
		return 'tantalum';
	if (/电解|electrolytic|有极性|polarized/i.test(`${text} ${c.params['Polarity type'] ?? ''}`) || c.params['Ripple Current'])
		return 'electrolytic';
	if (/^(?:X[5-8][RSTPV]|C0G|NP0|Y5V|Z5U)$/i.test(c.params['Temperature Coefficient'] ?? '') || /^\d{4}$/.test(c.footprint ?? ''))
		return 'ceramic';
	return 'other';
}

export function ratedPower(c: Component): Quantity | undefined {
	return parseQuantity(c.params['Power(Watts)'] ?? c.params.Power, 'W');
}

/** "±1%" → 1 */
export function tolerance(c: Component): number | undefined {
	const m = /([\d.]+)\s*%/.exec(c.params.Tolerance ?? '');
	return m ? Number(m[1]) : undefined;
}

export const PART_CLASS_NAME: Record<PartClass, Localized> = {
	basic: { zh: '基础库', en: 'basic' },
	preferred: { zh: '优选库', en: 'preferred' },
	extended: { zh: '扩展库', en: 'extended' },
	unknown: { zh: '分类未知', en: 'unknown class' },
};

const SUPPLY_PIN = /^(?:[ADP]?V(?:CC|DD)\w*|VIO|VBAT|P?VIN\d*|VSUP|VS|VM|VLED\+?)$/i;
const NOT_SUPPLY = /CAP|REF|SENSE/i;

/** IC 的电源输入脚（按引脚名判断） */
export function isSupplyPin(name: string): boolean {
	return SUPPLY_PIN.test(name) && !NOT_SUPPLY.test(name);
}

/** 电容是耐压，电阻是功率；越大越好 */
export function rating(c: Component): number | undefined {
	return (c.kind === 'capacitor' ? ratedVoltage(c) : ratedPower(c))?.value;
}

export interface Usage {
	ref: string;
	/** 这一颗实际需要的最低额定值 */
	required: number;
	/** 工作条件未知，按原料号额定值保守处理 */
	assumed: boolean;
}

export function usage(c: Component, rails: Rails, derating: typeof DEFAULT_DERATING): Usage {
	const own = rating(c) ?? 0;
	if (c.kind !== 'capacitor')
		return { ref: c.ref, required: own, assumed: false };
	const [a, b] = c.pins.map(p => rails.voltageOf(p.net));
	if (!a || !b)
		return { ref: c.ref, required: own, assumed: true };
	return { ref: c.ref, required: Math.abs(a.value - b.value) / derating[capacitorType(c)], assumed: false };
}
