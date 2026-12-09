export type Unit = 'Ω' | 'F' | 'H' | 'V' | 'A' | 'W' | 'Hz';

export interface Quantity {
	value: number;
	unit: Unit;
}

export interface Range {
	min: Quantity;
	max: Quantity;
}

const PREFIX: Record<string, number> = {
	'p': 1e-12,
	'n': 1e-9,
	'u': 1e-6,
	'µ': 1e-6,
	'μ': 1e-6,
	'm': 1e-3,
	'': 1,
	'k': 1e3,
	'K': 1e3,
	'M': 1e6,
	'G': 1e9,
};

const UNIT_ALIAS: Record<string, Unit> = {
	Ω: 'Ω',
	ohm: 'Ω',
	Ohm: 'Ω',
	F: 'F',
	H: 'H',
	V: 'V',
	A: 'A',
	W: 'W',
	Hz: 'Hz',
};

const NUMBER_RE = /^([+-]?\d+(?:\.\d+)?)([pnuµμmkKMG]?)([ΩFHVAW]|[Oo]hm|Hz)?$/;
const LETTER_DECIMAL_RE = /^(\d+)([RkKM])(\d+)Ω?$/;

export function parseQuantity(text: string | undefined, expected?: Unit): Quantity | undefined {
	if (!text)
		return undefined;
	const s = text.split('@')[0]!.replace(/\s+/g, '').replace(/^±/, '');
	if (!s || s === '-')
		return undefined;

	const ld = LETTER_DECIMAL_RE.exec(s);
	if (ld && (!expected || expected === 'Ω')) {
		const scale = ld[2] === 'R' ? 1 : PREFIX[ld[2]!]!;
		return { value: Number(`${ld[1]}.${ld[3]}`) * scale, unit: 'Ω' };
	}

	const m = NUMBER_RE.exec(s);
	if (!m)
		return undefined;
	const unit = m[3] ? UNIT_ALIAS[m[3]] : expected;
	if (!unit || (expected && unit !== expected))
		return undefined;
	return { value: Number(m[1]) * PREFIX[m[2]!]!, unit };
}

export function parseRange(text: string | undefined, expected: Unit): Range | undefined {
	if (!text)
		return undefined;
	const parts = text.split(/[~～]/);
	if (parts.length > 2)
		return undefined;
	const min = parseQuantity(parts[0], expected);
	const max = parseQuantity(parts[1] ?? parts[0], expected);
	if (!min || !max)
		return undefined;
	return { min, max };
}

export function quantity(value: number, unit: Unit): Quantity {
	return { value, unit };
}

/** 相对误差在 tolerance 以内 */
export function near(a: Quantity, b: Quantity, tolerance: number): boolean {
	if (a.unit !== b.unit)
		return false;
	if (b.value === 0)
		return Math.abs(a.value) <= tolerance;
	return Math.abs(a.value - b.value) / Math.abs(b.value) <= tolerance;
}

const FORMAT_PREFIX: Array<[number, string]> = [
	[1e9, 'G'],
	[1e6, 'M'],
	[1e3, 'k'],
	[1, ''],
	[1e-3, 'm'],
	[1e-6, 'µ'],
	[1e-9, 'n'],
	[1e-12, 'p'],
];

export function formatQuantity(q: Quantity, digits = 4): string {
	if (q.value === 0)
		return `0${q.unit}`;
	const abs = Math.abs(q.value);
	const [scale, prefix] = FORMAT_PREFIX.find(([scale]) => abs >= scale * 0.9995) ?? FORMAT_PREFIX.at(-1)!;
	const n = Number((q.value / scale).toPrecision(digits));
	return `${n}${prefix}${q.unit}`;
}
