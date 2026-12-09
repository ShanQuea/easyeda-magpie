import type { PartCandidate } from '../src';
import { describe, expect, it } from 'vitest';
import { comparePartCandidates, isDeprecatedLifecycle, lifecycleWarning, needsLifecycleReview, partLifecycle } from '../src';

describe('器件选型证据', () => {
	it('已知 ESP32-C3-MINI-1-N4 的官方 NRND 标记优先于不完整的库状态', () => {
		const part: PartCandidate = {
			lcsc: 'C2838502',
			mpn: 'ESP32-C3-MINI-1-N4',
			partClass: 'extended',
			lifecycle: 'unknown',
		};
		expect(partLifecycle(part)).toMatchObject({ status: 'nrnd', evidence: expect.stringContaining('datasheet v2.2') });
		expect(isDeprecatedLifecycle(part)).toBe(true);
		expect(lifecycleWarning(part, 'zh')).toContain('NRND');
	});

	it('把关键射频/传感/电源器件的无生命周期资料标成需复核，不能当作 active', () => {
		const part: PartCandidate = { lcsc: 'C1', mpn: 'Example RF Module', partClass: 'basic' };
		expect(partLifecycle(part).status).toBe('unknown');
		expect(needsLifecycleReview(part)).toBe(true);
		expect(isDeprecatedLifecycle(part)).toBe(false);
		expect(lifecycleWarning(part, 'en')).toContain('unverified');
	});

	it('候选排序优先生命周期证据，再参考装配等级和可用库存', () => {
		const make = (lcsc: string, lifecycle: PartCandidate['lifecycle'], partClass: PartCandidate['partClass']): PartCandidate => ({ lcsc, lifecycle, partClass });
		expect([
			make('obsolete', 'obsolete', 'basic'),
			make('unknown', 'unknown', 'preferred'),
			make('nrnd', 'nrnd', 'basic'),
			make('active', 'active', 'extended'),
		].sort(comparePartCandidates).map(part => part.lcsc)).toEqual(['active', 'unknown', 'nrnd', 'obsolete']);
	});
});
