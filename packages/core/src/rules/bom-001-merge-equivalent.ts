import type { Component, FixAction, PartClass } from '@jlc-magpie/model';
import type { Usage } from './util';
import { chipPackage, formatQuantity } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { DEFAULT_DERATING, listRefs, PART_CLASS_NAME, rating, tolerance, usage } from './util';

const PASSIVE = new Set(['resistor', 'capacitor', 'inductor', 'ferrite']);
const CLASS_RANK: Record<PartClass, number> = { basic: 0, preferred: 1, extended: 2, unknown: 3 };

interface Variant {
	lcsc: string;
	partClass: PartClass;
	refs: string[];
	/** 电容是耐压，电阻是功率；越大越好 */
	rating?: number;
	/** 精度百分比；越小越好 */
	tolerance?: number;
}

export default defineRule({
	id: 'BOM-001',
	category: 'bom',
	severity: 'info',
	title: {
		zh: '同规格被动件用了多种料号',
		en: 'Equivalent passives use different part numbers',
	},
	description: {
		zh: '容值/阻值、封装、介质相同的被动件用了不同的立创编号。统一成一种可以少一种贴片物料，若淘汰的是扩展库料还能省一笔换料费。电容按每颗实际承受的电压（含降额）判断能否换料，电压未知时保守地按原耐压处理。',
		en: 'Passives with the same value, footprint and dielectric use different LCSC parts. Merging removes a feeder line and, for extended parts, a loading fee. Capacitors are checked against the voltage each one actually sees, including derating.',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创 SMT 按物料种类收换料费',
	},
	defaults: {
		derating: DEFAULT_DERATING,
	},
	messages: {
		merge: {
			zh: '{spec} 用了 {count} 种料：{variants}。可统一为 {target}（{class}）{hint}',
			en: '{spec} uses {count} parts: {variants}. Consider using {target} ({class}) for all{hint}',
		},
		mergeFix: {
			zh: '把 {refs} 换成 {target}',
			en: 'Replace {refs} with {target}',
		},
		variants: {
			zh: '{spec} 用了 {count} 种料：{variants}。规格互有高低，需人工判断能否统一',
			en: '{spec} uses {count} parts: {variants}. Ratings differ, so check manually before merging',
		},
	},
	run({ snapshot, get, options, report }) {
		const rails = get('rails');
		const groups = new Map<string, Component[]>();
		for (const c of snapshot.components) {
			if (!PASSIVE.has(c.kind) || !c.value || !c.lcsc || !c.inBom)
				continue;
			const key = specKey(c);
			groups.set(key, [...groups.get(key) ?? [], c]);
		}

		for (const [key, members] of groups) {
			const variants = toVariants(members);
			if (variants.length < 2)
				continue;

			const usages = members.map(c => usage(c, rails, options.derating));
			const target = pickTarget(variants, usages);
			const assumed = usages.filter(u => u.assumed && variants.some(v => (v.rating ?? 0) < u.required));
			const params = {
				spec: key.split('|').slice(1).filter(Boolean).join(' '),
				count: variants.length,
				variants: variants.map(v => `${v.lcsc}×${v.refs.length}`).join(', '),
			};
			const others = members.filter(c => c.lcsc !== target?.lcsc).map(c => c.ref);
			const fixable = target && !assumed.length && variants.every(v => CLASS_RANK[target.partClass] <= CLASS_RANK[v.partClass]);
			report({
				message: target ? 'merge' : 'variants',
				confidence: 'library',
				refs: members.map(c => c.ref),
				params: target
					? {
							...params,
							target: target.lcsc,
							class: PART_CLASS_NAME[target.partClass],
							hint: assumed.length
								? {
										zh: `。${listRefs(assumed.map(u => u.ref))} 的工作电压未知，暂按原耐压处理；在配置 rails 里补上电压可能得到更省的方案`,
										en: `. Working voltage of ${listRefs(assumed.map(u => u.ref))} is unknown and its rating was kept; adding it under rails may allow a cheaper choice`,
									}
								: '',
						}
					: params,
				...fixable && {
					fix: {
						message: 'mergeFix',
						params: { refs: listRefs(others), target: target.lcsc },
						actions: [{ kind: 'usePart', refs: others, lcsc: target.lcsc } satisfies FixAction],
					},
				},
			});
		}
	},
});

function specKey(c: Component): string {
	const dielectric = c.kind === 'capacitor' ? c.params['Temperature Coefficient'] ?? '' : '';
	return [c.kind, formatQuantity(c.value!), chipPackage(c.footprint) ?? c.footprint ?? '', dielectric].join('|');
}

function toVariants(members: Component[]): Variant[] {
	const map = new Map<string, Variant>();
	for (const c of members) {
		const v = map.get(c.lcsc!);
		if (v)
			v.refs.push(c.ref);
		else
			map.set(c.lcsc!, { lcsc: c.lcsc!, partClass: c.partClass, refs: [c.ref], rating: rating(c), tolerance: tolerance(c) });
	}
	return [...map.values()].sort((a, b) => b.refs.length - a.refs.length);
}

function pickTarget(variants: Variant[], usages: Usage[]): Variant | undefined {
	const required = Math.max(0, ...usages.map(u => u.required));
	const minTol = Math.min(...variants.map(v => v.tolerance ?? Infinity));
	return variants
		.filter(v => (required === 0 || (v.rating ?? 0) >= required * 0.999) && (minTol === Infinity || (v.tolerance ?? Infinity) <= minTol))
		.sort((a, b) => CLASS_RANK[a.partClass] - CLASS_RANK[b.partClass] || b.refs.length - a.refs.length)[0];
}
