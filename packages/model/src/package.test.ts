import { describe, expect, it } from 'vitest';
import { chipPackage, samePackage } from './package';

describe('package', () => {
	it('认出尺寸码', () => {
		expect(chipPackage('R0603')).toBe('0603');
		expect(chipPackage('0603')).toBe('0603');
		expect(chipPackage('C0402_L1.0-W0.5')).toBe('0402');
		expect(chipPackage('SOT-23')).toBeUndefined();
		expect(chipPackage('LQFP-100_L14.0')).toBeUndefined();
	});

	it('比较', () => {
		expect(samePackage('R0603', '0603')).toBe(true);
		expect(samePackage('R0603', 'R0402')).toBe(false);
		expect(samePackage('SOT-23', 'sot-23')).toBe(true);
		expect(samePackage(undefined, '0603')).toBe(false);
	});
});
