import type { GuidanceRecord, GuidanceSummary } from '@jlc-magpie/agent';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { freshGuidance, GUIDANCE_CACHE_DAYS, guidanceEvictions, guidanceRecord, guidanceTtl, validGuidanceRecord } from '@jlc-magpie/agent';

export function guidanceDir(): string {
	return join(homedir(), '.magpie', 'guidance');
}

export class GuidanceStore {
	/** 保留天数；接上扩展时跟扩展设置走 */
	cacheDays = GUIDANCE_CACHE_DAYS;

	constructor(readonly dir = guidanceDir()) {}

	get(key: string, now = Date.now()): GuidanceRecord | undefined {
		const record = this.load(this.file(key));
		if (!record || record.key !== key)
			return undefined;
		if (!freshGuidance(record, guidanceTtl(this.cacheDays), now)) {
			this.remove(key);
			return undefined;
		}
		return record;
	}

	/** 新写一条，savedAt 是现在 */
	write(key: string, summary: GuidanceSummary): GuidanceRecord | undefined {
		const record = guidanceRecord(key, summary);
		return record && this.put(record) ? record : undefined;
	}

	put(record: GuidanceRecord): boolean {
		if (!validGuidanceRecord(record))
			return false;
		const existing = this.load(this.file(record.key));
		if (existing && existing.savedAt > record.savedAt)
			return false;
		mkdirSync(this.dir, { recursive: true });
		const target = this.file(record.key);
		const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
		writeFileSync(temp, JSON.stringify(record));
		try {
			renameSync(temp, target);
		}
		catch (error) {
			rmSync(temp, { force: true });
			throw error;
		}
		this.evict(record.key);
		return true;
	}

	list(since = 0, now = Date.now()): GuidanceRecord[] {
		const ttl = guidanceTtl(this.cacheDays);
		return this.all().filter(record => record.savedAt > since && freshGuidance(record, ttl, now));
	}

	private all(): GuidanceRecord[] {
		let names: string[];
		try {
			names = readdirSync(this.dir);
		}
		catch {
			return [];
		}
		return names.filter(name => /^[\da-f]{64}\.json$/.test(name)).flatMap((name) => {
			const record = this.load(join(this.dir, name));
			return record ? [record] : [];
		});
	}

	private evict(keepKey: string): void {
		for (const key of guidanceEvictions(this.all(), keepKey, guidanceTtl(this.cacheDays)))
			this.remove(key);
	}

	private remove(key: string): void {
		rmSync(this.file(key), { force: true });
	}

	private file(key: string): string {
		return join(this.dir, `${createHash('sha256').update(key).digest('hex')}.json`);
	}

	private load(file: string): GuidanceRecord | undefined {
		try {
			const value = JSON.parse(readFileSync(file, 'utf8')) as unknown;
			return validGuidanceRecord(value) ? value : undefined;
		}
		catch {
			return undefined;
		}
	}
}
