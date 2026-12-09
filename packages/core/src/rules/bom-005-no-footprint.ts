import type { FixAction } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'BOM-005',
	category: 'bom',
	severity: 'error',
	title: {
		zh: '器件没有封装',
		en: 'Component has no footprint',
	},
	description: {
		zh: '会转到 PCB 的器件却没有关联封装，更新到 PCB 时它会被漏掉。常见于器件库里别人上传的只有符号的器件。有立创编号的，可以从系统库原位换一颗同编号的。',
		en: 'A component that goes to the PCB has no footprint linked, so it is dropped when the PCB is updated. Usually a symbol-only device uploaded by someone else; parts with an LCSC number can be swapped in place for the system-library device with the same number.',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创EDA 更新到 PCB 的行为',
	},
	defaults: {},
	messages: {
		missing: {
			zh: '{refs} 没有关联封装，更新到 PCB 时会被漏掉',
			en: '{refs} have no footprint and will be missing from the PCB',
		},
		relink: {
			zh: '把 {refs} 换成系统库里的 {lcsc}（带封装）',
			en: 'Replace {refs} with system-library {lcsc} (with footprint)',
		},
	},
	run({ snapshot, report }) {
		const missing = snapshot.components.filter(c => c.inPcb !== false && c.hasFootprint === false);
		const byLcsc = new Map<string, string[]>();
		for (const c of missing) {
			if (c.lcsc)
				byLcsc.set(c.lcsc, [...byLcsc.get(c.lcsc) ?? [], c.ref]);
		}
		for (const [lcsc, refs] of byLcsc) {
			report({
				message: 'missing',
				confidence: 'library',
				refs,
				params: { refs: listRefs(refs) },
				fix: {
					message: 'relink',
					params: { refs: listRefs(refs), lcsc },
					actions: [{ kind: 'usePart', refs, lcsc } satisfies FixAction],
				},
			});
		}
		const unsourced = missing.filter(c => !c.lcsc).map(c => c.ref);
		if (unsourced.length)
			report({ message: 'missing', confidence: 'library', refs: unsourced, params: { refs: listRefs(unsourced) } });
	},
});
