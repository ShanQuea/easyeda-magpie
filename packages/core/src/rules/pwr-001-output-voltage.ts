import type { FixAction, Quantity } from '@jlc-magpie/model';
import type { Divider } from '../analyses/regulators';
import { formatQuantity, near, quantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { nearestStandard } from './eseries';
import { listRefs, percent } from './util';

export default defineRule({
	id: 'PWR-001',
	category: 'power',
	severity: 'error',
	title: {
		zh: '稳压器输出电压与网络标称不符',
		en: 'Regulator output does not match rail name',
	},
	description: {
		zh: '按反馈分压和基准电压算出可调稳压器的实际输出，与输出网络名里的标称电压（如 +3V3）对账。分压电阻填错、上下颠倒是最常见的返工原因之一。',
		en: 'Computes the real output of adjustable regulators from the feedback divider and reference voltage, and checks it against the voltage in the output net name (e.g. +3V3).',
	},
	basis: {
		kind: 'datasheet',
		source: '反馈分压 + 器件参数里的基准电压',
	},
	defaults: {
		/** 允许的相对偏差 */
		tolerance: 0.03,
	},
	messages: {
		mismatch: {
			zh: '{ref} 按分压 {divider} 算出输出 {vout}，但网络 {net} 标称 {nominal}，偏差 {diff}',
			en: '{ref} outputs {vout} from divider {divider}, but net {net} is named for {nominal} ({diff} off)',
		},
		noDivider: {
			zh: '{ref} 有反馈引脚，但没在 {fb} 上找到完整的分压电阻，输出电压未校验',
			en: '{ref} has a feedback pin but no complete divider was found on {fb}; output not verified',
		},
		fix: {
			zh: '把 {r} 从 {from} 改为 {to}（{series}），输出约 {vout}',
			en: 'Change {r} from {from} to {to} ({series}) for about {vout}',
		},
		noVref: {
			zh: '{ref}（{mpn}）的基准电压未知，输出电压未校验。可在 vref 表里补充',
			en: '{ref} ({mpn}) has an unknown reference voltage; output not verified',
		},
	},
	run({ get, options, report }) {
		for (const reg of get('regulators')) {
			const ref = reg.component.ref;
			if (reg.unresolved === 'no-divider') {
				report({ message: 'noDivider', severity: 'info', confidence: 'heuristic', refs: [ref], nets: [reg.feedbackNet!], params: { ref, fb: reg.feedbackNet! } });
				continue;
			}
			if (reg.unresolved === 'no-vref') {
				report({ message: 'noVref', severity: 'info', confidence: 'heuristic', refs: [ref], params: { ref, mpn: reg.component.mpn ?? '?' } });
				continue;
			}
			if (reg.kind !== 'adjustable' || !reg.vout || !reg.outputNet || !reg.divider)
				continue;

			const nominal = get('rails').get(reg.outputNet)?.nominal;
			if (!nominal || near(reg.vout, nominal, options.tolerance))
				continue;

			const d = reg.divider;
			const fix = reg.vref && suggestTop(d, reg.vref.value, nominal);
			report({
				message: 'mismatch',
				confidence: reg.vref?.source === 'table' ? 'computed' : 'library',
				refs: [ref, ...d.top.map(c => c.ref), ...d.bottom.map(c => c.ref)],
				nets: [reg.outputNet],
				params: {
					ref,
					divider: `${listRefs(d.top.map(c => c.ref))} ${formatQuantity({ value: d.rTop, unit: 'Ω' })} / ${listRefs(d.bottom.map(c => c.ref))} ${formatQuantity({ value: d.rBottom, unit: 'Ω' })}`,
					vout: formatQuantity(reg.vout),
					net: reg.outputNet,
					nominal: formatQuantity(nominal),
					diff: percent(reg.vout.value / nominal.value - 1),
				},
				...fix && {
					fix: {
						message: 'fix',
						params: { r: fix.ref, from: formatQuantity({ value: d.rTop, unit: 'Ω' }), to: formatQuantity(fix.value), series: fix.series, vout: formatQuantity(fix.vout) },
						actions: [{ kind: 'changeValue', ref: fix.ref, value: fix.value } satisfies FixAction],
					},
				},
			});
		}
	},
});

function suggestTop(d: Divider, vref: Quantity, nominal: Quantity) {
	const top = d.top[0];
	if (d.top.length !== 1 || d.bottom.length !== 1 || !top)
		return undefined;
	const ideal = d.rBottom * (nominal.value / vref.value - 1);
	if (ideal <= 0)
		return undefined;
	for (const series of ['E24', 'E96'] as const) {
		const r = nearestStandard(ideal, series);
		const vout = quantity(vref.value * (1 + r / d.rBottom), 'V');
		if (near(vout, nominal, 0.01))
			return { ref: top.ref, value: quantity(r, 'Ω'), vout, series };
	}
	return undefined;
}
