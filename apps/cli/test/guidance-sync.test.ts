import type { GuidanceRecord, GuidanceSummary } from '@jlc-magpie/agent';
import type { Exec } from '../src/eda/cli-host';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GUIDANCE_SCHEMA, guidanceRecord } from '@jlc-magpie/agent';
import { afterEach, describe, expect, it } from 'vitest';
import { CliHost } from '../src/eda/cli-host';
import { GuidanceStore } from '../src/guidance-store';

const runtime = { code: 'var __jlcMagpieCliRuntime = { /*RUNTIME*/ };', id: 'abc123' };
const SESSION = '11111111-2222-3333-4444-555555555555';
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function summary(partNumber: string): GuidanceSummary {
	return {
		partNumber,
		documentUrl: 'https://example.com/a.pdf',
		contentHash: 'hash',
		pageCount: 4,
		textTruncated: false,
		status: 'extracted',
		applicability: { status: 'exact', explanation: 'exact' },
		claims: [],
		unknowns: [],
	};
}

const rec = (key: string, part: string, savedAt: number) => guidanceRecord(key, summary(part), savedAt)!;

function fakeWindow(options: { extension: boolean; records?: GuidanceRecord[] }) {
	const remote = new Map((options.records ?? []).map(r => [r.key, r]));
	const apis: string[] = [];
	const put = (r: GuidanceRecord) => {
		const old = remote.get(r.key);
		if (old && old.savedAt > r.savedAt)
			return false;
		remote.set(r.key, r);
		return true;
	};
	const handle = (method: string, params: unknown[]): unknown => {
		if (method === 'cli.openBoard')
			return { board: 'B1', pcb: 'PCB1' };
		if (method === 'cli.supports')
			return ['readNetlist'];
		if (method !== 'cli.guidance')
			return undefined;
		const [api, ...args] = params as [string, ...unknown[]];
		apis.push(api);
		if (!options.extension)
			throw new Error(`[external] 接口 magpie.${api} 未注册或已被卸载`);
		switch (api) {
			case 'guidanceInfo': return { schema: GUIDANCE_SCHEMA, version: '0.1.143', cacheDays: 30 };
			case 'guidanceFind': return remote.get(args[0] as string) ?? null;
			case 'guidanceWrite': return put(args[0] as GuidanceRecord);
			case 'guidanceImport': return (args[0] as GuidanceRecord[]).filter(put).length;
			case 'guidanceList': return [...remote.values()];
		}
		throw new Error(api);
	};
	const exec: Exec = async (_args, input) => {
		const envelope = (value: unknown) => ({ status: 0, stdout: `${JSON.stringify({ ok: true, value })}\n`, stderr: '' });
		const request = JSON.parse(/const request = (.*);/.exec(input!)![1]!) as { method: string; params: unknown[] };
		try {
			return envelope({ result: handle(request.method, request.params), logs: [] });
		}
		catch (error) {
			return envelope({ error: (error as Error).message, logs: [] });
		}
	};
	return { exec, remote, apis };
}

function setup(window: ReturnType<typeof fakeWindow>) {
	const dir = mkdtempSync(join(tmpdir(), 'magpie-sync-'));
	dirs.push(dir);
	const local = new GuidanceStore(join(dir, 'guidance'));
	const notes: string[] = [];
	const host = CliHost.attach(SESSION, { runtime, confirm: async () => false, exec: window.exec, guidance: local, note: line => notes.push(line) });
	return { host, local, notes };
}

describe('cli guidance sharing', () => {
	it('syncs both ways on attach: pulls newer extension entries and pushes local-only or newer ones', async () => {
		const now = Date.now();
		const window = fakeWindow({ extension: true, records: [rec('shared', 'EXT-NEW', now - 10), rec('ext-only', 'EXT', now - 20), rec('stale-remote', 'EXT-OLD', now - 1000)] });
		const { host, local, notes } = setup(window);
		local.put(rec('shared', 'CLI-OLD', now - 100));
		local.put(rec('cli-only', 'CLI', now - 30));
		local.put(rec('stale-remote', 'CLI-NEW', now - 5));

		await host.openBoard();
		await host.guidance!.connect();

		expect(local.get('shared')?.summary.partNumber).toBe('EXT-NEW');
		expect(local.get('ext-only')?.summary.partNumber).toBe('EXT');
		expect(window.remote.get('cli-only')?.summary.partNumber).toBe('CLI');
		expect(window.remote.get('stale-remote')?.summary.partNumber).toBe('CLI-NEW');
		expect(local.cacheDays).toBe(30);
		expect(notes.join('\n')).toMatch(/灵鹊扩展 0\.1\.143 共用（拉取 2 条，推送 2 条）/);
		// 探一次就记住
		await host.guidance!.connect();
		expect(window.apis.filter(a => a === 'guidanceInfo')).toHaveLength(1);
	});

	it('reads the newest copy from either side and writes through to both', async () => {
		const now = Date.now();
		const window = fakeWindow({ extension: true });
		const { host, local } = setup(window);
		await host.guidance!.connect();

		await host.writeGuidanceMemory!('k1', summary('WRITTEN'));
		expect(local.get('k1')?.summary.partNumber).toBe('WRITTEN');
		expect(window.remote.get('k1')?.summary.partNumber).toBe('WRITTEN');

		window.remote.set('k1', rec('k1', 'PANEL', now + 60_000));
		await expect(host.readGuidanceMemory!('k1')).resolves.toMatchObject({ partNumber: 'PANEL' });
		expect(local.get('k1')?.summary.partNumber).toBe('PANEL');

		// 只有本机有：照样读到，并补给扩展
		local.put(rec('k2', 'LOCAL', now));
		await expect(host.readGuidanceMemory!('k2')).resolves.toMatchObject({ partNumber: 'LOCAL' });
		expect(window.remote.get('k2')?.summary.partNumber).toBe('LOCAL');
		await expect(host.readGuidanceMemory!('missing')).resolves.toBeUndefined();
	});

	it('falls back to the local cache when the window has no Magpie extension', async () => {
		const window = fakeWindow({ extension: false });
		const { host, local, notes } = setup(window);
		await host.writeGuidanceMemory!('k', summary('LOCAL'));
		await expect(host.readGuidanceMemory!('k')).resolves.toMatchObject({ partNumber: 'LOCAL' });
		expect(local.get('k')).toBeDefined();
		expect(notes).toEqual([expect.stringContaining('器件指南缓存：本机')]);
		expect(window.apis).toEqual(['guidanceInfo']);
		expect(host.supports('extractDatasheet')).toBe(true);
	});
});
