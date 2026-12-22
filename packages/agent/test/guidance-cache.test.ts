import type { GuidanceRecord, GuidanceSummary } from '../src';
import { describe, expect, it } from 'vitest';
import { freshGuidance, GUIDANCE_MAX_RECORDS, guidanceEvictions, guidanceMarkdown, guidanceRecord, guidanceTtl, mergeGuidance, newerGuidance, validGuidanceRecord } from '../src';
import { utf8Length } from '../src/guidance-cache';

const DAY = 24 * 60 * 60 * 1000;

function summary(partNumber = 'TPS5430', extra: Partial<GuidanceSummary> = {}): GuidanceSummary {
	return {
		partNumber,
		documentUrl: 'https://example.com/tps5430.pdf',
		contentHash: 'abc',
		pageCount: 3,
		textTruncated: false,
		status: 'extracted',
		applicability: { status: 'exact', explanation: 'Title names the exact part.' },
		claims: [{ topic: 'layout', requirement: 'Keep the input capacitor close to VIN.', page: 2, basis: 'text', quote: 'place close', confidence: 'high' }],
		unknowns: [],
		...extra,
	};
}

const record = (key: string, savedAt: number, size = 10): GuidanceRecord => ({ ...guidanceRecord(key, summary(), savedAt)!, size });

describe('guidance cache rules', () => {
	it('builds the same record as the extension stored: markdown and UTF-8 size', () => {
		const made = guidanceRecord('guidance-v2|TPS5430|u|abc|q:%E5%B8%83%E5%B1%80', summary('TPS5430', { question: '布局 `间距` 😀' }), 123)!;
		expect(made.savedAt).toBe(123);
		expect(made.markdown).toBe(guidanceMarkdown(made.summary));
		expect(made.markdown).toContain('- Design question: `布局 \'间距\' 😀`');
		expect(made.size).toBe(new TextEncoder().encode(made.markdown).byteLength);
		expect(validGuidanceRecord(made)).toBe(true);
	});

	it('counts UTF-8 bytes like TextEncoder, lone surrogates included', () => {
		for (const text of ['abc', 'é', '中文', '😀', '\uD800x', 'x\uDC00'])
			expect(utf8Length(text)).toBe(new TextEncoder().encode(text).byteLength);
	});

	it('rejects invalid summaries and oversized markdown', () => {
		expect(guidanceRecord('k', { ...summary(), contentHash: '' })).toBeUndefined();
		expect(guidanceRecord('k', summary('X', { unknowns: ['x'.repeat(9 * 1024 * 1024)] }))).toBeUndefined();
		expect(validGuidanceRecord({ key: 'k', savedAt: 1, size: 1, markdown: '', summary: { partNumber: 'x' } })).toBe(false);
	});

	it('expires by the configured retention and falls back to 90 days for unknown settings', () => {
		const now = 1_000 * DAY;
		expect(guidanceTtl(7)).toBe(7 * DAY);
		expect(guidanceTtl(8)).toBe(90 * DAY);
		expect(freshGuidance(record('a', now - 7 * DAY), guidanceTtl(7), now)).toBe(true);
		expect(freshGuidance(record('a', now - 7 * DAY - 1), guidanceTtl(7), now)).toBe(false);
	});

	it('evicts stale, over-count and over-size records from oldest, always keeping the new one', () => {
		const now = 1_000 * DAY;
		const ttl = guidanceTtl(90);
		expect(guidanceEvictions([record('old', now - 91 * DAY), record('new', now)], undefined, ttl, now)).toEqual(['old']);
		const many = Array.from({ length: GUIDANCE_MAX_RECORDS + 2 }, (_, i) => record(`k${i}`, now - i));
		expect(guidanceEvictions(many, undefined, ttl, now)).toEqual([`k${GUIDANCE_MAX_RECORDS}`, `k${GUIDANCE_MAX_RECORDS + 1}`]);
		const big = [record('a', now, 5 * 1024 * 1024), record('b', now - 1, 5 * 1024 * 1024)];
		expect(guidanceEvictions(big, undefined, ttl, now)).toEqual(['b']);
		expect(guidanceEvictions(big, 'b', ttl, now)).toEqual([]);
	});

	it('merges by key with the newest savedAt winning', () => {
		const a1 = record('a', 1);
		const a2 = record('a', 2);
		const b = record('b', 5);
		expect(newerGuidance(a1, a2)).toBe(a2);
		expect(newerGuidance(a2, a1)).toBe(a2);
		expect(newerGuidance(a1, record('a', 1))).toBe(a1);
		expect(newerGuidance(undefined, b)).toBe(b);
		const merged = mergeGuidance([a2, b], [a1, record('c', 3)]);
		expect(merged.map(r => [r.key, r.savedAt]).sort()).toEqual([['a', 2], ['b', 5], ['c', 3]]);
	});
});
