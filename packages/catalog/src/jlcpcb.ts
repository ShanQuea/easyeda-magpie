import type { PartClass } from '@jlc-magpie/model';
import type { Catalog, CatalogPart, Transport } from './types';
import { CatalogError } from './types';

const URL = 'https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList';

interface Item {
	componentCode?: string;
	componentModelEn?: string;
	componentBrandEn?: string;
	componentLibraryType?: string;
	preferredComponentFlag?: boolean;
	stockCount?: number;
	componentSpecificationEn?: string;
	componentPrices?: Array<{ productPrice?: number }>;
	attributes?: Array<{ attribute_name_en?: string; attribute_value_name?: string }>;
}

export function jlcpcbCatalog(transport: Transport, { concurrency = 4 } = {}): Catalog {
	const queue = limiter(concurrency);
	const parts = new Map<string, Promise<CatalogPart | undefined>>();
	const searches = new Map<string, Promise<CatalogPart[]>>();

	async function query(body: Record<string, unknown>): Promise<Item[]> {
		const res = await queue(() => transport(URL, {
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ currentPage: 1, pageSize: 25, ...body }),
		}));
		if (res.status !== 200)
			throw new CatalogError(`JLCPCB ${res.status}`);
		const json = JSON.parse(res.body) as { data?: { componentPageInfo?: { list?: Item[] } } | null };
		return json.data?.componentPageInfo?.list ?? [];
	}

	return {
		source: 'jlcpcb.com',
		hasStock: true,

		async lookup(codes) {
			const result = new Map<string, CatalogPart>();
			await Promise.all([...new Set(codes)].map(async (code) => {
				if (!parts.has(code))
					parts.set(code, query({ keyword: code, pageSize: 5 }).then(list => toPart(list.find(i => i.componentCode === code))));
				const part = await parts.get(code)!;
				if (part)
					result.set(code, part);
			}));
			return result;
		},

		async search(keyword) {
			return (await query({ keyword, pageSize: 25 })).map(toPart).filter((p): p is CatalogPart => !!p);
		},

		searchBasic(keyword) {
			if (!searches.has(keyword))
				searches.set(keyword, query({ keyword, componentLibraryType: 'base', pageSize: 50 }).then(list => list.map(toPart).filter((p): p is CatalogPart => !!p)));
			return searches.get(keyword)!;
		},
	};
}

function toPart(item: Item | undefined): CatalogPart | undefined {
	if (!item?.componentCode)
		return undefined;
	const attrs: Record<string, string> = {};
	for (const a of item.attributes ?? []) {
		if (a.attribute_name_en && a.attribute_value_name && a.attribute_value_name !== '-')
			attrs[a.attribute_name_en] = a.attribute_value_name;
	}
	return {
		lcsc: item.componentCode,
		mpn: item.componentModelEn,
		manufacturer: item.componentBrandEn,
		partClass: partClass(item),
		stock: item.stockCount ?? 0,
		price: item.componentPrices?.[0]?.productPrice,
		package: item.componentSpecificationEn,
		attrs,
	};
}

function partClass(item: Item): PartClass {
	if (item.componentLibraryType === 'base')
		return 'basic';
	if (item.componentLibraryType === 'expand')
		return item.preferredComponentFlag ? 'preferred' : 'extended';
	return 'unknown';
}

export function limiter(n: number) {
	let active = 0;
	const waiting: Array<() => void> = [];
	return async <T>(task: () => Promise<T>): Promise<T> => {
		if (active >= n)
			await new Promise<void>(resolve => waiting.push(resolve));
		active++;
		try {
			return await task();
		}
		finally {
			active--;
			waiting.shift()?.();
		}
	};
}
