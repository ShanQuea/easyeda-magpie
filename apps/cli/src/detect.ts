import type { Exec } from './eda/cli-host';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { parseEnvelope, spawnExec } from './eda/cli-host';

export type LcedaSource = 'flag' | 'config' | 'env' | 'path' | 'dir' | 'registry' | 'manual';

export interface LcedaCandidate {
	path: string;
	source: LcedaSource;
	ok: boolean;
	/** --help 第一行里的版本号 */
	version?: string;
	error?: string;
}

export interface EdaSession {
	sessionId: string;
	status?: string;
	origin?: string;
	path?: string;
	title?: string;
	headless?: boolean;
}

export interface RecentProject {
	path: string;
	name: string;
	modified: number;
	/** 从会话列表里来的（用户最近开过） */
	fromSession?: boolean;
}

export interface EnvReport {
	lceda: LcedaCandidate[];
	chosen?: string;
	sessions: EdaSession[];
	projects: RecentProject[];
	scannedAt: number;
	ms: number;
}

/** 扫描用到的系统调用，测试里换成假的 */
export interface DetectDeps {
	platform: NodeJS.Platform;
	env: Record<string, string | undefined>;
	home: string;
	cwd: string;
	exists: (path: string) => boolean;
	/** 目录下的条目，读不了给空 */
	list: (dir: string) => Array<{ name: string; dir: boolean }>;
	mtime: (path: string) => number;
	run: (file: string, args: string[], timeout: number) => Promise<{ status: number | null; stdout: string } | undefined>;
}

export function nodeDeps(): DetectDeps {
	return {
		platform: process.platform,
		env: process.env,
		home: homedir(),
		cwd: process.cwd(),
		exists: existsSync,
		list: (dir) => {
			try {
				return readdirSync(dir, { withFileTypes: true }).map(d => ({ name: d.name, dir: d.isDirectory() }));
			}
			catch {
				return [];
			}
		},
		mtime: (path) => {
			try {
				return statSync(path).mtimeMs;
			}
			catch {
				return 0;
			}
		},
		run: async (file, args, timeout) => {
			const exec: Exec = spawnExec(file);
			try {
				return await exec(args, undefined, timeout);
			}
			catch {
				return undefined;
			}
		},
	};
}

const EXE = (platform: NodeJS.Platform) => platform === 'win32' ? 'lceda-pro.exe' : 'lceda-pro';
const VERIFY_TIMEOUT = 10_000;

function key(path: string, platform: NodeJS.Platform): string {
	const p = resolve(path);
	return platform === 'win32' ? p.toLowerCase() : p;
}

export function parseRegistry(stdout: string): string[] {
	const found: string[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		const m = /^\s+(?:InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:EXPAND_)?SZ\s+(\S.*)$/i.exec(line);
		if (!m)
			continue;
		let value = m[1]!.trim().replace(/^"|"(?:,.*)?$|,\d+$/g, '').trim();
		if (/\.exe$/i.test(value) && !/lceda-pro\.exe$/i.test(value))
			value = dirname(value);
		found.push(/\.exe$/i.test(value) ? value : join(value, 'lceda-pro.exe'));
	}
	return found;
}

export async function lcedaPlaces(deps: DetectDeps): Promise<Array<{ path: string; source: LcedaSource }>> {
	const exe = EXE(deps.platform);
	const out: Array<{ path: string; source: LcedaSource }> = [];
	const add = (path: string, source: LcedaSource) => out.push({ path, source });
	if (deps.env.MAGPIE_LCEDA)
		add(deps.env.MAGPIE_LCEDA, 'env');
	for (const dir of (deps.env.PATH ?? deps.env.Path ?? '').split(deps.platform === 'win32' ? ';' : delimiter)) {
		if (dir && deps.exists(join(dir, exe)))
			add(join(dir, exe), 'path');
	}
	if (deps.platform === 'win32') {
		const dirs: string[] = [];
		for (let c = 67; c <= 90; c++) {
			const drive = `${String.fromCharCode(c)}:\\`;
			if (!deps.exists(drive))
				continue;
			for (const sub of ['lceda-pro', 'JLCEDA Pro', 'Program Files\\lceda-pro', 'Program Files\\JLCEDA Pro', 'Program Files (x86)\\lceda-pro', 'Program Files (x86)\\JLCEDA Pro'])
				dirs.push(join(drive, sub));
		}
		if (deps.env.LOCALAPPDATA) {
			for (const sub of ['lceda-pro', 'JLCEDA Pro'])
				dirs.push(join(deps.env.LOCALAPPDATA, 'Programs', sub));
		}
		for (const dir of dirs) {
			if (deps.exists(join(dir, exe)))
				add(join(dir, exe), 'dir');
		}
		const roots = ['HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'];
		const replies = await Promise.all(roots.map(root => deps.run('reg', ['query', root, '/s', '/f', 'lceda'], 5_000)));
		for (const reply of replies) {
			for (const path of parseRegistry(reply?.stdout ?? '')) {
				if (deps.exists(path))
					add(path, 'registry');
			}
		}
	}
	else if (deps.platform === 'darwin') {
		for (const root of ['/Applications', join(deps.home, 'Applications')]) {
			for (const app of deps.list(root)) {
				if (!app.dir || !/lceda|jlceda/i.test(app.name))
					continue;
				const macos = join(root, app.name, 'Contents', 'MacOS');
				for (const bin of deps.list(macos)) {
					if (!bin.dir && /lceda/i.test(bin.name))
						add(join(macos, bin.name), 'dir');
				}
			}
		}
	}
	else {
		for (const dir of ['/opt/lceda-pro', '/opt/JLCEDA Pro', '/usr/lib/lceda-pro', join(deps.home, '.local', 'lceda-pro')]) {
			if (deps.exists(join(dir, exe)))
				add(join(dir, exe), 'dir');
		}
		for (const d of deps.list('/opt')) {
			if (d.dir && /lceda|jlceda/i.test(d.name) && deps.exists(join('/opt', d.name, exe)))
				add(join('/opt', d.name, exe), 'dir');
		}
	}
	return out;
}

export async function verifyLceda(path: string, source: LcedaSource, deps: DetectDeps): Promise<LcedaCandidate> {
	if (/[\\/]/.test(path) && !deps.exists(path))
		return { path, source, ok: false, error: '文件不存在' };
	const reply = await deps.run(path, ['--help'], VERIFY_TIMEOUT) ?? await deps.run(path, ['--help'], 3 * VERIFY_TIMEOUT);
	if (!reply)
		return { path, source, ok: false, error: '运行失败或超时' };
	const m = /JLCEDA Pro\s+v?([\w.-]+)/.exec(reply.stdout);
	return m ? { path, source, ok: true, version: m[1] } : { path, source, ok: false, error: '不是嘉立创EDA 专业版命令行' };
}

export async function findLceda(deps: DetectDeps, extra: Array<{ path: string; source: LcedaSource }> = []): Promise<LcedaCandidate[]> {
	const seen = new Set<string>();
	const unique = [...extra, ...await lcedaPlaces(deps)].filter((c) => {
		const k = key(c.path, deps.platform);
		if (seen.has(k))
			return false;
		seen.add(k);
		return true;
	}).slice(0, 12);
	return Promise.all(unique.map(c => verifyLceda(c.path, c.source, deps)));
}

export async function listSessions(executable: string, deps: DetectDeps): Promise<EdaSession[]> {
	const reply = await deps.run(executable, ['session', 'list'], 15_000);
	const envelope = reply && parseEnvelope<EdaSession[]>(reply.stdout);
	return envelope?.ok && Array.isArray(envelope.value) ? envelope.value.filter(s => typeof s?.sessionId === 'string') : [];
}

const SKIP = /^(?:node_modules|\..*|\$recycle\.bin|appdata|windows|program files.*)$/i;

export function findProjects(deps: DetectDeps, sessions: EdaSession[] = [], limit = 20): RecentProject[] {
	const found = new Map<string, RecentProject>();
	const add = (path: string, fromSession = false) => {
		const k = key(path, deps.platform);
		if (found.has(k) || !deps.exists(path))
			return;
		found.set(k, { path: resolve(path), name: basename(path).replace(/\.eprj3$/i, ''), modified: deps.mtime(path), ...fromSession && { fromSession } });
	};
	for (const s of sessions) {
		if (s.path && /\.eprj3$/i.test(s.path))
			add(s.path, true);
	}
	const docs = join(deps.home, 'Documents');
	const roots = [join(docs, 'LCEDA-Pro'), join(docs, 'JLCEDA'), join(deps.home, 'Desktop'), docs, deps.cwd];
	let budget = 400;
	const walk = (dir: string, depth: number) => {
		if (budget-- <= 0)
			return;
		for (const entry of deps.list(dir).slice(0, 300)) {
			const path = join(dir, entry.name);
			if (/\.eprj3$/i.test(entry.name))
				add(path);
			else if (entry.dir && depth > 0 && !SKIP.test(entry.name))
				walk(path, depth - 1);
		}
	};
	for (const root of new Set(roots))
		walk(root, 2);
	return [...found.values()].sort((a, b) => b.modified - a.modified).slice(0, limit);
}

export function chooseLceda(candidates: LcedaCandidate[], configured?: string, env?: string): string | undefined {
	return configured || env || candidates.find(c => c.ok)?.path;
}

export async function detectEnvironment(options: { configured?: string; deps?: DetectDeps } = {}): Promise<EnvReport> {
	const deps = options.deps ?? nodeDeps();
	const started = Date.now();
	const lceda = await findLceda(deps, options.configured ? [{ path: options.configured, source: 'config' }] : []);
	const chosen = chooseLceda(lceda, options.configured, deps.env.MAGPIE_LCEDA);
	const sessions = chosen ? await listSessions(chosen, deps) : [];
	const projects = findProjects(deps, sessions);
	return { lceda, ...chosen && { chosen }, sessions, projects, scannedAt: Date.now(), ms: Date.now() - started };
}

export function openSessions(sessions: EdaSession[]): EdaSession[] {
	return sessions.filter(s => s.status !== 'closed');
}

export async function autoLceda(deps: DetectDeps = nodeDeps()): Promise<string | undefined> {
	const seen = new Set<string>();
	for (const place of await lcedaPlaces(deps)) {
		const k = key(place.path, deps.platform);
		if (seen.has(k))
			continue;
		seen.add(k);
		if ((await verifyLceda(place.path, place.source, deps)).ok)
			return place.path;
	}
	return undefined;
}
