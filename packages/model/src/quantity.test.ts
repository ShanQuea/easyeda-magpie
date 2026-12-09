import { describe, expect, it } from 'vitest';
import { formatQuantity, near, parseQuantity, parseRange, quantity } from './quantity';

describe('parseQuantity', () => {
	it.each([
		['10.2kΩ', 'Ω', 10200],
		['100nF', 'F', 100e-9],
		['2.2uF', 'F', 2.2e-6],
		['8.2uH', 'H', 8.2e-6],
		['800mV', 'V', 0.8],
		['600mΩ@100kHz', 'Ω', 0.6],
		['700mV@5A', 'V', 0.7],
		['4R7', 'Ω', 4.7],
		['2k2', 'Ω', 2200],
		['1M', 'Ω', 1e6],
		['50V', 'V', 50],
		['100mW', 'W', 0.1],
	] as const)('%s → %d', (text, unit, value) => {
		const q = parseQuantity(text, unit);
		expect(q?.unit).toBe(unit);
		expect(q?.value).toBeCloseTo(value, 15);
	});

	it('单位不符返回 undefined', () => {
		expect(parseQuantity('100nF', 'V')).toBeUndefined();
	});

	it('空值和占位符返回 undefined', () => {
		expect(parseQuantity('-', 'V')).toBeUndefined();
		expect(parseQuantity('', 'V')).toBeUndefined();
		expect(parseQuantity(undefined, 'V')).toBeUndefined();
	});
});

describe('parseRange', () => {
	it('解析范围', () => {
		const r = parseRange('800mV~58.8V', 'V');
		expect(r?.min.value).toBeCloseTo(0.8);
		expect(r?.max.value).toBeCloseTo(58.8);
	});

	it('单值视为上下限相同', () => {
		expect(parseRange('3.3V', 'V')?.max.value).toBeCloseTo(3.3);
	});
});

describe('formatQuantity', () => {
	it.each([
		[quantity(12.016, 'V'), '12.02V'],
		[quantity(10200, 'Ω'), '10.2kΩ'],
		[quantity(100e-9, 'F'), '100nF'],
		[quantity(0.6, 'V'), '600mV'],
	])('%o → %s', (q, text) => {
		expect(formatQuantity(q)).toBe(text);
	});
});

it('near 按相对误差比较', () => {
	expect(near(quantity(12.016, 'V'), quantity(12, 'V'), 0.03)).toBe(true);
	expect(near(quantity(13, 'V'), quantity(12, 'V'), 0.03)).toBe(false);
	expect(near(quantity(1, 'V'), quantity(1, 'A'), 0.5)).toBe(false);
});
