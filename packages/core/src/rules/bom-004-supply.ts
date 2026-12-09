import type { Component } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'BOM-004',
	category: 'bom',
	severity: 'warning',
	title: {
		zh: '缺货或已下架',
		en: 'Out of stock or discontinued',
	},
	description: {
		zh: '需要在线复核。嘉立创贴片库里查不到的编号（可能已下架、不支持贴片或填错了），以及缺货、库存偏低的料。',
		en: 'Needs the online check. LCSC numbers JLC no longer lists for assembly (discontinued, not assemblable or mistyped), plus parts out of or low on stock.',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创贴片库实时库存',
	},
	needs: ['stock'],
	defaults: {
		/** 库存低于这个数提示一下 */
		minStock: 100,
	},
	messages: {
		missing: {
			zh: '{refs} 的 {lcsc} 在嘉立创贴片库里查不到，可能已下架、不支持贴片或编号有误',
			en: '{lcsc} ({refs}) is not listed by JLC for assembly; it may be discontinued, not assemblable or mistyped',
		},
		outOfStock: {
			zh: '{refs} 的 {lcsc} 目前缺货',
			en: '{lcsc} ({refs}) is out of stock',
		},
		lowStock: {
			zh: '{refs} 的 {lcsc} 库存只剩 {stock}',
			en: '{lcsc} ({refs}) has only {stock} in stock',
		},
	},
	run({ snapshot, options, report }) {
		const groups = new Map<string, Component[]>();
		for (const c of snapshot.components) {
			if (c.inBom && c.lcsc && c.supply)
				groups.set(c.lcsc, [...groups.get(c.lcsc) ?? [], c]);
		}
		for (const [lcsc, members] of groups) {
			const { found, stock } = members[0]!.supply!;
			const refs = members.map(c => c.ref);
			const params = { refs: listRefs(refs), lcsc, stock: stock ?? 0 };
			if (!found)
				report({ message: 'missing', confidence: 'library', refs, params });
			else if (stock === 0)
				report({ message: 'outOfStock', confidence: 'library', refs, params });
			else if (stock !== undefined && stock < options.minStock)
				report({ message: 'lowStock', severity: 'info', confidence: 'library', refs, params });
		}
	},
});
