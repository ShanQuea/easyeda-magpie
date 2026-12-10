import type { PartClass } from '@jlc-magpie/model';
import type { Catalog, CatalogPart, Transport } from './types';
import { jlcpcbCatalog, limiter } from './jlcpcb';
import { CatalogError } from './types';

const URL = 'https://pro.lceda.cn/api/eda/product/search';

const ATTRS = ['Tolerance', 'Voltage Rating', 'Voltage Rated', 'Temperature Coefficient', 'Power', 'Power(Watts)'];

interface Product {
	'code'?: string;
	'model'?: string;
	'brandName'?: string;
	'standard'?: string;
	'catalogName'?: string;
	'JLCPCB Part Class'?: string;
	'device_info'?: { attributes?: Record<string, string> } | null;
}

export function lcedaCatalog(transport: Transport, { concurrency = 4 } = {}): Catalog {
	const queue = limiter(concurrency);
	const parts = new Map<string, Promise<CatalogPart | undefined>>();
	const searches = new Map<string, Promise<CatalogPart[]>>();

	async function query(keyword: string, pageSize: number): Promise<Product[]> {
		const res = await queue(() => transport(URL, {
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ keyword, currPage: '1', pageSize: String(pageSize) }).toString(),
		}));
		if (res.status !== 200)
			throw new CatalogError(`lceda.cn ${res.status}`);
		const json = JSON.parse(res.body) as { result?: { productList?: Product[] } | null };
		return json.result?.productList ?? [];
	}

	return {
		source: 'lceda.cn',
		hasStock: false,

		async lookup(codes) {
			const result = new Map<string, CatalogPart>();
			await Promise.all([...new Set(codes)].map(async (code) => {
				if (!parts.has(code))
					parts.set(code, query(code, 5).then(list => toPart(list.find(p => p.code === code))));
				const part = await parts.get(code)!;
				if (part)
					result.set(code, part);
			}));
			return result;
		},

		async search(keyword) {
			return (await query(keyword, 25)).map(toPart).filter((p): p is CatalogPart => !!p);
		},

		// 没有按库分类筛的参数，多拿一页自己挑
		searchBasic(keyword) {
			if (!searches.has(keyword))
				searches.set(keyword, query(keyword, 100).then(list => list.map(toPart).filter((p): p is CatalogPart => p?.partClass === 'basic')));
			return searches.get(keyword)!;
		},
	};
}

function toPart(p: Product | undefined): CatalogPart | undefined {
	if (!p?.code)
		return undefined;
	const raw = p.device_info?.attributes ?? {};
	const attrs: Record<string, string> = {};
	for (const key of ATTRS) {
		if (raw[key])
			attrs[key] = raw[key];
	}
	// 器件属性里阻值容值都叫 Value
	const valueKey = /电容/.test(p.catalogName ?? '') ? 'Capacitance' : /电阻/.test(p.catalogName ?? '') ? 'Resistance' : undefined;
	if (valueKey && raw.Value)
		attrs[valueKey] = raw.Value;
	return {
		lcsc: p.code,
		mpn: p.model,
		manufacturer: p.brandName,
		partClass: partClass(p['JLCPCB Part Class']),
		package: p.standard,
		attrs,
	};
}

function partClass(text = ''): PartClass {
	if (/basic|基础/i.test(text))
		return 'basic';
	if (/prefer|优选/i.test(text))
		return 'preferred';
	if (/extend|扩展/i.test(text))
		return 'extended';
	return 'unknown';
}

export function withFallback(primary: Catalog, fallback: Catalog): Catalog {
	let active = primary;
	async function run<T>(call: (c: Catalog) => Promise<T>): Promise<T> {
		if (active === fallback)
			return call(fallback);
		try {
			return await call(primary);
		}
		catch {
			active = fallback;
			return call(fallback);
		}
	}
	return {
		get source() { return active.source; },
		get hasStock() { return active.hasStock; },
		lookup: codes => run(c => c.lookup(codes)),
		searchBasic: keyword => run(c => c.searchBasic(keyword)),
		search: keyword => run(c => c.search?.(keyword) ?? Promise.resolve([])),
	};
}

export function defaultCatalog(transport: Transport): Catalog {
	return withFallback(jlcpcbCatalog(transport), lcedaCatalog(transport));
}
