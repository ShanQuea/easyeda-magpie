const E24 = [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1];
const E96 = Array.from({ length: 96 }, (_, i) => Math.round(10 ** (i / 96) * 100) / 100);

export type Series = 'E24' | 'E96';

const TABLE: Record<Series, number[]> = { E24, E96 };

/** 按比例最接近的标准值 */
export function nearestStandard(value: number, series: Series): number {
	const decade = 10 ** Math.floor(Math.log10(value));
	let best = value;
	let bestErr = Infinity;
	for (const scale of [decade / 10, decade, decade * 10]) {
		for (const m of TABLE[series]) {
			const candidate = Number((m * scale).toPrecision(3));
			const err = Math.abs(Math.log(candidate / value));
			if (err < bestErr) {
				best = candidate;
				bestErr = err;
			}
		}
	}
	return best;
}
