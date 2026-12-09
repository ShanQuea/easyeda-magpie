import process from 'node:process';

export function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6D2B79F5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export class Rand {
	private readonly next: () => number;

	constructor(readonly seed: number) {
		this.next = mulberry32(seed);
	}

	float(lo = 0, hi = 1): number {
		return lo + (hi - lo) * this.next();
	}

	/** [lo, hi] 里的整数 */
	int(lo: number, hi: number): number {
		return lo + Math.floor(this.next() * (hi - lo + 1));
	}

	bool(p = 0.5): boolean {
		return this.next() < p;
	}

	pick<T>(items: readonly T[]): T {
		return items[Math.floor(this.next() * items.length)]!;
	}

	snap(lo: number, hi: number, step: number): number {
		return Math.round(this.float(lo, hi) / step) * step;
	}

	shuffle<T>(items: T[]): T[] {
		for (let i = items.length - 1; i > 0; i--) {
			const j = Math.floor(this.next() * (i + 1));
			[items[i], items[j]] = [items[j]!, items[i]!];
		}
		return items;
	}
}

export interface ForAllOptions<T> {
	cases?: number;
	seed?: number;
	minSize?: number;
	maxSize?: number;
	/** 找最小反例时每个规模试几个种子 */
	shrinkTries?: number;
	/** 反例怎么打印，默认 JSON */
	show?: (value: T) => unknown;
}

export function forAll<T>(gen: (r: Rand, size: number) => T, check: (value: T) => void, options: ForAllOptions<T> = {}): void {
	const cases = options.cases ?? 100;
	const base = Number(process.env.MAGPIE_SEED ?? options.seed ?? 1);
	const minSize = options.minSize ?? 1;
	const maxSize = options.maxSize ?? 10;
	const sizeAt = (i: number) => minSize + Math.floor(i * (maxSize - minSize + 1) / cases);
	const fails = (seed: number, size: number): { value: T; error: unknown } | undefined => {
		const value = gen(new Rand(seed), size);
		try {
			check(value);
			return undefined;
		}
		catch (error) {
			return { value, error };
		}
	};
	const shrink = (seed: number, size: number, first: { value: T; error: unknown }) => {
		for (let s = minSize; s < size; s++) {
			for (let k = 0; k < (options.shrinkTries ?? 30); k++) {
				const trial = base + 100_000 + s * 1000 + k;
				const hit = fails(trial, s);
				if (hit)
					return { seed: trial, size: s, ...hit };
			}
		}
		return { seed, size, ...first };
	};
	for (let i = 0; i < cases; i++) {
		const seed = base + i;
		const size = sizeAt(i);
		const first = fails(seed, size);
		if (!first)
			continue;
		const min = shrink(seed, size, first);
		const show = options.show ?? (v => v);
		const message = min.error instanceof Error ? min.error.message : String(min.error);
		throw new Error(`property failed (first at seed ${seed} size ${size}); minimal case seed ${min.seed} size ${min.size}:\n${JSON.stringify(show(min.value), null, 1)}\n${message}`);
	}
}
