import type { Alternative, Component, Quantity, Snapshot, Unit } from '@jlc-magpie/model';
import type { Catalog, CatalogPart } from './types';
import { chipPackage, formatQuantity, near, parseQuantity } from '@jlc-magpie/model';

const VALUE_ATTR: Partial<Record<Component['kind'], [string, Unit]>> = {
	resistor: ['Resistance', 'Ω'],
	capacitor: ['Capacitance', 'F'],
};

const MAX_ALTERNATIVES = 5;

export async function enrichSnapshot(snapshot: Snapshot, catalog: Catalog, now = new Date()): Promise<Snapshot> {
	const bom = snapshot.components.filter(c => c.inBom && c.lcsc);
	const found = await catalog.lookup(bom.map(c => c.lcsc!));

	const alternatives = new Map<string, Alternative[]>();
	await Promise.all(bom.map(async (c) => {
		const part = found.get(c.lcsc!);
		const spec = VALUE_ATTR[c.kind];
		const pkg = chipPackage(c.footprint) ?? part?.package;
		if (part?.partClass !== 'extended' || !spec || !c.value || !pkg || alternatives.has(c.lcsc!))
			return;
		// 先占位，同料号的其它器件就不再重复搜
		alternatives.set(c.lcsc!, []);
		alternatives.set(c.lcsc!, await basicAlternatives(catalog, c.value, spec[0], pkg, c.lcsc!));
	}));

	return {
		...snapshot,
		catalog: { source: catalog.source, checkedAt: now.toISOString(), hasStock: catalog.hasStock },
		components: snapshot.components.map((c) => {
			if (!c.inBom || !c.lcsc)
				return c;
			const part = found.get(c.lcsc);
			if (!part)
				return catalog.hasStock ? { ...c, supply: { found: false } } : c;
			const alts = alternatives.get(c.lcsc);
			return {
				...c,
				partClass: part.partClass,
				params: { ...part.attrs, ...c.params },
				supply: { found: true, stock: part.stock, price: part.price },
				...alts?.length && { alternatives: alts },
			};
		}),
	};
}

async function basicAlternatives(catalog: Catalog, value: Quantity, attr: string, pkg: string, exclude: string): Promise<Alternative[]> {
	const parts = await catalog.searchBasic(`${keywordOf(value)} ${pkg}`);
	return parts
		.filter(p => p.lcsc !== exclude && p.package === pkg && sameValue(p, attr, value))
		.sort((a, b) => (b.stock ?? 0) - (a.stock ?? 0))
		.slice(0, MAX_ALTERNATIVES)
		.map(p => ({ lcsc: p.lcsc, mpn: p.mpn, partClass: p.partClass, stock: p.stock, params: p.attrs }));
}

export function keywordOf(value: Quantity): string {
	return formatQuantity(value).replace('Ω', '').replace('µ', 'u');
}

function sameValue(part: CatalogPart, attr: string, value: Quantity): boolean {
	const v = parseQuantity(part.attrs[attr], value.unit);
	return !!v && near(v, value, 1e-3);
}
