import { describe, expect, it } from 'vitest';
import { basicResistorMpn, uniRoyalCode } from './basic-parts';

describe('basic resistors', () => {
	it.each([
		[1000, '1001'],
		[4700, '4701'],
		[680e3, '6803'],
		[100, '1000'],
		[10.2e3, '1022'],
		[47, '47R0'],
		[10, '10R0'],
		[4.7, '4R70'],
		[0, '0000'],
	])('%s Ω → %s', (ohms, code) => {
		expect(uniRoyalCode(ohms)).toBe(code);
	});

	it('拼出完整料号', () => {
		expect(basicResistorMpn(1000, 'R0603')).toBe('0603WAF1001T5E');
		expect(basicResistorMpn(4700, '0402')).toBe('0402WGF4701TCE');
		expect(basicResistorMpn(1000, 'SOT-23')).toBeUndefined();
	});
});
