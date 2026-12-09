import { describe, expect, it } from 'vitest';
import { nearestStandard } from './eseries';

describe('nearestStandard', () => {
	it('e24', () => {
		expect(nearestStandard(675e3, 'E24')).toBe(680e3);
		expect(nearestStandard(4.6e3, 'E24')).toBe(4.7e3);
		expect(nearestStandard(97, 'E24')).toBe(100);
	});

	it('e96', () => {
		expect(nearestStandard(675e3, 'E96')).toBe(681e3);
		expect(nearestStandard(10.05e3, 'E96')).toBe(10.0e3);
		expect(nearestStandard(31.9e3, 'E96')).toBe(31.6e3);
	});
});
