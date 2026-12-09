import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'BOM-002',
	category: 'bom',
	severity: 'info',
	title: {
		zh: '贴片物料：扩展库与缺编号',
		en: 'Assembly parts: extended and unsourced',
	},
	description: {
		zh: '统计扩展库物料种类（嘉立创 SMT 按种收取换料费），并找出没有立创编号、无法直接下单贴片的器件。注意：库分类取自器件放置时的属性，可能和嘉立创当前分类不同。',
		en: 'Counts extended part kinds (JLC charges a loading fee per kind) and lists BOM parts without an LCSC number. Part classes come from placement-time attributes and may be outdated.',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创 SMT 基础库 / 扩展库计费',
	},
	defaults: {
		/** 每种扩展料的换料费，0 表示不估算 */
		feePerKind: 0,
		currency: '¥',
	},
	messages: {
		extended: {
			zh: '共 {kinds} 种扩展库物料（{parts} 个器件）{fee}。用量最多的：{top}',
			en: '{kinds} extended part kinds ({parts} components){fee}. Most used: {top}',
		},
		noLcsc: {
			zh: '{refs} 没有立创编号，嘉立创无法直接贴片',
			en: '{refs} have no LCSC part number and cannot be assembled by JLC as-is',
		},
	},
	run({ snapshot, options, report }) {
		const bom = snapshot.components.filter(c => c.inBom);

		const missing = bom.filter(c => !c.lcsc && c.kind !== 'other').map(c => c.ref);
		if (missing.length)
			report({ message: 'noLcsc', severity: 'warning', confidence: 'library', refs: missing, params: { refs: listRefs(missing, 10) } });

		const extended = new Map<string, string[]>();
		for (const c of bom) {
			if (c.partClass === 'extended' && c.lcsc)
				extended.set(c.lcsc, [...extended.get(c.lcsc) ?? [], c.ref]);
		}
		if (!extended.size)
			return;

		const kinds = extended.size;
		const top = [...extended.entries()]
			.sort((a, b) => b[1].length - a[1].length)
			.slice(0, 3)
			.map(([lcsc, refs]) => `${lcsc}×${refs.length}`)
			.join(', ');
		const total = options.feePerKind * kinds;
		report({
			message: 'extended',
			confidence: 'library',
			refs: [...extended.values()].flat(),
			params: {
				kinds,
				parts: [...extended.values()].flat().length,
				top,
				fee: total > 0
					? { zh: `，预计换料费约 ${options.currency}${total}`, en: `, about ${options.currency}${total} in loading fees` }
					: '',
			},
		});
	},
});
