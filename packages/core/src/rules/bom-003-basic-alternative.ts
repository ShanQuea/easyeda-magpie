import type { Alternative, Component, FixAction } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { DEFAULT_DERATING, listRefs, rating, tolerance, usage } from './util';

const DIELECTRIC_RANK: Array<[RegExp, number]> = [
	[/^(?:C0G|NP0|COG)$/i, 4],
	[/^X[78][RST]$/i, 3],
	[/^X[56][RST]$/i, 2],
	[/^(?:Y5V|Z5U|Y5U)$/i, 1],
];

const SPEC_KEYS = ['Resistance', 'Capacitance', 'Voltage Rating', 'Temperature Coefficient', 'Tolerance', 'Power(Watts)'];

export default defineRule({
	id: 'BOM-003',
	category: 'bom',
	severity: 'info',
	title: {
		zh: '扩展库阻容有基础库平替',
		en: 'Extended passive has a basic-part replacement',
	},
	description: {
		zh: '需要在线复核。扩展库的电阻电容，如果基础库里有同值、同封装、规格够用的料（精度不降、介质不降，电容耐压按每颗实际承受的电压加降额判断），换过去就能少一种换料费。',
		en: 'Needs the online check. For extended resistors and capacitors, finds a basic part with the same value and package whose tolerance and dielectric are no worse and whose voltage rating covers each placement (with derating). Switching saves a loading fee.',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创 SMT 基础库 / 扩展库计费',
		caveat: { zh: '能否替换按精度、介质和降额后的耐压判断，降额比例见 DRT-001', en: 'Interchangeability uses tolerance, dielectric and derated voltage; see DRT-001 for the ratios' },
	},
	defaults: {
		derating: DEFAULT_DERATING,
	},
	messages: {
		swap: {
			zh: '{refs} 用的 {from} 是扩展库，基础库里的 {to}（{spec}）规格够用，换掉能少一种换料费',
			en: '{refs} use {from} (extended); basic part {to} ({spec}) meets the same ratings and saves a loading fee',
		},
		swapFix: {
			zh: '把 {refs} 换成 {to}',
			en: 'Replace {refs} with {to}',
		},
	},
	run({ snapshot, get, options, report }) {
		const rails = get('rails');
		const groups = new Map<string, Component[]>();
		for (const c of snapshot.components) {
			if (c.inBom && c.lcsc && c.partClass === 'extended' && c.alternatives?.length)
				groups.set(c.lcsc, [...groups.get(c.lcsc) ?? [], c]);
		}

		for (const [lcsc, members] of groups) {
			const original = members[0]!;
			const required = Math.max(0, ...members.map(c => usage(c, rails, options.derating).required));
			// 电容不知道耐压就不敢换
			if (original.kind === 'capacitor' && !required)
				continue;
			const best = original.alternatives!.find(alt => goodEnough(original, alt, required));
			if (!best)
				continue;
			const refs = members.map(c => c.ref);
			report({
				message: 'swap',
				confidence: 'library',
				refs,
				params: { refs: listRefs(refs), from: lcsc, to: best.lcsc, spec: specText(best) },
				fix: {
					message: 'swapFix',
					params: { refs: listRefs(refs), to: best.lcsc },
					actions: [{ kind: 'usePart', refs, lcsc: best.lcsc } satisfies FixAction],
				},
			});
		}
	},
});

function goodEnough(original: Component, alt: Alternative, required: number): boolean {
	const candidate: Component = { ...original, params: alt.params };
	if (required && (rating(candidate) ?? 0) < required * 0.999)
		return false;
	const tol = tolerance(original);
	if (tol !== undefined && (tolerance(candidate) ?? Infinity) > tol)
		return false;
	if (original.kind !== 'capacitor')
		return true;
	const was = dielectricRank(original.params['Temperature Coefficient']);
	const now = dielectricRank(alt.params['Temperature Coefficient']);
	return was !== undefined && now !== undefined && now >= was;
}

function dielectricRank(tc: string | undefined): number | undefined {
	return DIELECTRIC_RANK.find(([re]) => re.test(tc?.trim() ?? ''))?.[1];
}

function specText(alt: Alternative): string {
	return SPEC_KEYS.map(k => alt.params[k]).filter(Boolean).join(' ');
}
