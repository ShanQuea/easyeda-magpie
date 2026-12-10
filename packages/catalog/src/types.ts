import type { PartClass } from '@jlc-magpie/model';

/** 嘉立创那边查到的一颗料 */
export interface CatalogPart {
	lcsc: string;
	mpn?: string;
	manufacturer?: string;
	partClass: PartClass;
	/** 数据源不给贴片库存时为空 */
	stock?: number;
	/** 最小档单价 */
	price?: number;
	/** 如 0603 */
	package?: string;
	attrs: Record<string, string>;
}

export interface Catalog {
	readonly source: string;
	readonly hasStock: boolean;
	/** 查不到的编号不在结果里 */
	lookup: (lcsc: string[]) => Promise<Map<string, CatalogPart>>;
	searchBasic: (keyword: string) => Promise<CatalogPart[]>;
	search?: (keyword: string) => Promise<CatalogPart[]>;
}

export type Transport = (url: string, init: { headers: Record<string, string>; body: string }) => Promise<{ status: number; body: string }>;

export class CatalogError extends Error {
	override name = 'CatalogError';
}
