import type { GuidanceSummary } from '@jlc-magpie/agent';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guidanceRecord } from '@jlc-magpie/agent';
import { afterEach, describe, expect, it } from 'vitest';
import { GuidanceStore } from '../src/guidance-store';

const DAY = 24 * 60 * 60 * 1000;
const dirs: string[] = [];

function store(): GuidanceStore {
	const dir = mkdtempSync(join(tmpdir(), 'magpie-guidance-'));
	dirs.push(dir);
	return new GuidanceStore(join(dir, 'guidance'));
}

function summary(partNumber = 'ESP32-C3'): GuidanceSummary {
	return {
		partNumber,
		documentUrl: 'https://example.com/esp32c3.pdf',
		contentHash: 'hash',
		pageCount: 40,
		textTruncated: false,
		status: 'extracted',
		applicability: { status: 'exact', explanation: 'exact' },
		claims: [],
		unknowns: [],
	};
}

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe('cli guidance file cache', () => {
	it('stores one record per key in the extension schema and reads it back', () => {
		const s = store();
		const written = s.write('guidance-v1|ESP32-C3|u|hash', summary())!;
		expect(s.get('guidance-v1|ESP32-C3|u|hash')).toEqual(written);
		const files = readdirSync(s.dir);
		expect(files).toHaveLength(1);
		expect(files[0]).toMatch(/^[\da-f]{64}\.json$/);
		expect(Object.keys(JSON.parse(readFileSync(join(s.dir, files[0]!), 'utf8'))).sort()).toEqual(['key', 'markdown', 'savedAt', 'size', 'summary']);
		expect(s.get('other')).toBeUndefined();
	});

	it('keeps the newer record when a synced copy is older', () => {
		const s = store();
		const now = Date.now();
		expect(s.put(guidanceRecord('k', summary('NEW'), now - 100)!)).toBe(true);
		expect(s.put(guidanceRecord('k', summary('OLD'), now - 200)!)).toBe(false);
		expect(s.get('k')?.summary.partNumber).toBe('NEW');
		expect(s.put(guidanceRecord('k', summary('NEWER'), now)!)).toBe(true);
		expect(s.get('k')?.summary.partNumber).toBe('NEWER');
	});

	it('drops expired records on read and lists only fresh ones newer than since', () => {
		const s = store();
		const now = Date.now();
		s.put(guidanceRecord('stale', summary(), now - 91 * DAY)!);
		s.put(guidanceRecord('a', summary(), now - 2 * DAY)!);
		s.put(guidanceRecord('b', summary(), now - DAY)!);
		expect(s.list().map(r => r.key).sort()).toEqual(['a', 'b']);
		expect(s.list(now - 1.5 * DAY).map(r => r.key)).toEqual(['b']);
		s.cacheDays = 7;
		expect(s.get('a')).toBeDefined();
		s.cacheDays = 14;
		expect(s.get('stale')).toBeUndefined();
		expect(readdirSync(s.dir)).toHaveLength(2);
	});

	it('ignores corrupt files and leaves no temporary files behind', () => {
		const s = store();
		s.write('k', summary());
		writeFileSync(join(s.dir, `${'0'.repeat(64)}.json`), '{ broken');
		expect(s.list().map(r => r.key)).toEqual(['k']);
		expect(readdirSync(s.dir).some(name => name.endsWith('.tmp'))).toBe(false);
	});
});
