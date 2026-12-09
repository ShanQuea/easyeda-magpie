import type { GuidanceRecord, GuidanceSummary } from '@jlc-magpie/agent';
import type { GuidanceStore } from '../guidance-store';
import { GUIDANCE_SCHEMA, newerGuidance, validGuidanceRecord } from '@jlc-magpie/agent';

export type GuidanceRemote = <T>(api: string, args: unknown[]) => Promise<T>;

export interface GuidanceInfo {
	schema: number;
	version: string;
	cacheDays: number;
}

const PUSH_BATCH_CHARS = 1_000_000;

export class SharedGuidance {
	private ready?: Promise<boolean>;

	constructor(readonly local: GuidanceStore, private remote?: GuidanceRemote, private note?: (line: string) => void) {}

	connect(): Promise<boolean> {
		this.ready ??= this.probe();
		return this.ready;
	}

	private async probe(): Promise<boolean> {
		const localOnly = (why?: string) => {
			this.note?.(`器件指南缓存：本机 ${this.local.dir}${why ? `（${why}）` : ''}`);
			return false;
		};
		if (!this.remote)
			return localOnly();
		let info: GuidanceInfo | undefined;
		try {
			info = await this.remote<GuidanceInfo>('guidanceInfo', []);
		}
		catch {
			return localOnly('窗口里没有可共用缓存的灵鹊扩展');
		}
		if (info?.schema !== GUIDANCE_SCHEMA)
			return localOnly(`扩展的缓存格式 ${info?.schema ?? '?'} 对不上，先不同步`);
		if (Number.isFinite(info.cacheDays))
			this.local.cacheDays = info.cacheDays;
		try {
			const { pulled, pushed } = await this.sync();
			this.note?.(`器件指南缓存：和窗口里的灵鹊扩展 ${info.version} 共用（拉取 ${pulled} 条，推送 ${pushed} 条）`);
		}
		catch (error) {
			this.note?.(`器件指南缓存：和灵鹊扩展 ${info.version} 共用，首次同步没完成：${error instanceof Error ? error.message : String(error)}`);
		}
		return true;
	}

	async sync(): Promise<{ pulled: number; pushed: number }> {
		const theirs = (await this.remote!<unknown[]>('guidanceList', [{}]) ?? []).filter(validGuidanceRecord);
		const ours = new Map(this.local.list().map(record => [record.key, record]));
		let pulled = 0;
		const theirAt = new Map<string, number>();
		for (const record of theirs) {
			theirAt.set(record.key, record.savedAt);
			const mine = ours.get(record.key);
			if ((!mine || record.savedAt > mine.savedAt) && this.local.put(record))
				pulled++;
		}
		const push = [...ours.values()].filter(record => record.savedAt > (theirAt.get(record.key) ?? -Infinity));
		let pushed = 0;
		for (const batch of batches(push))
			pushed += await this.remote!<number>('guidanceImport', [batch]) ?? 0;
		return { pulled, pushed };
	}

	async read(key: string): Promise<GuidanceSummary | undefined> {
		const local = this.local.get(key);
		if (!await this.connect())
			return local?.summary;
		let remote: GuidanceRecord | undefined;
		try {
			const found = await this.remote!<unknown>('guidanceFind', [key]);
			remote = validGuidanceRecord(found) && found.key === key ? found : undefined;
		}
		catch {
			return local?.summary;
		}
		const newest = newerGuidance(local, remote);
		if (newest && newest === remote && (!local || remote.savedAt > local.savedAt))
			this.local.put(remote);
		else if (newest && newest === local && (!remote || local.savedAt > remote.savedAt))
			await this.remote!('guidanceWrite', [local]).catch(() => {});
		return newest?.summary;
	}

	async write(key: string, summary: GuidanceSummary): Promise<void> {
		const record = this.local.write(key, summary);
		if (record && await this.connect())
			await this.remote!('guidanceWrite', [record]).catch(() => {});
	}
}

function batches(records: GuidanceRecord[]): GuidanceRecord[][] {
	const out: GuidanceRecord[][] = [];
	let current: GuidanceRecord[] = [];
	let chars = 0;
	for (const record of records) {
		const size = JSON.stringify(record).length;
		if (current.length && chars + size > PUSH_BATCH_CHARS) {
			out.push(current);
			current = [];
			chars = 0;
		}
		current.push(record);
		chars += size;
	}
	if (current.length)
		out.push(current);
	return out;
}
