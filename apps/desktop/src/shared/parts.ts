export interface PastedPart { lcsc: string; qty?: number }

/** 这些数字多半是封装，不是数量 */
const SIZES = new Set(['1005', '1206', '1210', '1608', '1806', '1812', '2010', '2012', '2512', '2835', '3216', '3225', '3528', '5050']);

export function pastedParts(text: string): PastedPart[] {
	const found = new Map<string, PastedPart>();
	for (const line of text.split(/\r?\n/)) {
		const codes = [...line.matchAll(/(?<![A-Z\d])C\d{2,}(?![A-Z\d])/gi)];
		for (const code of codes) {
			const lcsc = code[0].toUpperCase();
			const numbers = codes.length > 1
				? []
				: line.slice(code.index + code[0].length).split(/[\s,，;；|]+/).flatMap(word => /^[x×*]?(0|[1-9]\d{0,6})(?:[个片只颗]|pcs)?$/i.exec(word)?.[1] ?? []).filter(n => !SIZES.has(n));
			const qty = numbers.at(-1);
			found.set(lcsc, { ...found.get(lcsc), lcsc, ...qty !== undefined && { qty: Number(qty) } });
		}
	}
	return [...found.values()];
}
