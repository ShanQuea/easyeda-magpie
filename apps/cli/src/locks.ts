import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

export interface LockInfo {
	pid: number;
	startedAt: number;
	host: string;
	/** 给人看的目标描述 */
	target: string;
	/** 只读接入的不占锁；这里只记写锁 */
	key: string;
}

export interface LockDeps {
	dir: string;
	pid: number;
	host: string;
	now: () => number;
	/** 进程还在不在 */
	alive: (pid: number) => boolean;
}

export type Acquired
	= | { status: 'acquired'; keys: string[]; stale: LockInfo[] }
		| { status: 'held'; by: LockInfo };

export function lockDeps(home = homedir()): LockDeps {
	return {
		dir: join(home, '.magpie', 'locks'),
		pid: process.pid,
		host: hostname(),
		now: Date.now,
		alive: (pid) => {
			try {
				process.kill(pid, 0);
				return true;
			}
			catch (error) {
				// EPERM：进程在，只是没权限发信号
				return (error as NodeJS.ErrnoException).code === 'EPERM';
			}
		},
	};
}

export function lockKeys(target: { session?: string; project?: string }, platform = process.platform): string[] {
	const keys: string[] = [];
	if (target.session)
		keys.push(`session-${target.session.replace(/[^\w-]/g, '_')}`);
	if (target.project) {
		const p = resolve(target.project);
		keys.push(`project-${createHash('sha1').update(platform === 'win32' ? p.toLowerCase() : p).digest('hex').slice(0, 16)}`);
	}
	return keys;
}

function read(deps: LockDeps, key: string): LockInfo | undefined {
	try {
		return JSON.parse(readFileSync(join(deps.dir, `${key}.lock`), 'utf8')) as LockInfo;
	}
	catch {
		return undefined;
	}
}

function holderAlive(deps: LockDeps, info: LockInfo): boolean {
	if (info.pid === deps.pid && info.host === deps.host)
		return false;
	return info.host !== deps.host || deps.alive(info.pid);
}

function create(deps: LockDeps, key: string, info: LockInfo): boolean {
	const path = join(deps.dir, `${key}.lock`);
	try {
		const fd = openSync(path, 'wx', 0o600);
		writeFileSync(fd, JSON.stringify(info));
		closeSync(fd);
		return true;
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST')
			return false;
		throw error;
	}
}

export function acquire(keys: string[], target: string, deps: LockDeps, force = false): Acquired {
	mkdirSync(deps.dir, { recursive: true });
	const taken: string[] = [];
	const stale: LockInfo[] = [];
	for (const key of keys) {
		const info: LockInfo = { pid: deps.pid, startedAt: deps.now(), host: deps.host, target, key };
		for (let attempt = 0; ; attempt++) {
			if (create(deps, key, info)) {
				taken.push(key);
				break;
			}
			const holder = read(deps, key);
			if (holder && holderAlive(deps, holder) && !force) {
				release(taken, deps);
				return { status: 'held', by: holder };
			}
			if (holder && !(holder.pid === deps.pid && holder.host === deps.host))
				stale.push(holder);
			rmSync(join(deps.dir, `${key}.lock`), { force: true });
			if (attempt > 2)
				throw new Error(`拿不到锁 ${key}`);
		}
	}
	return { status: 'acquired', keys: taken, stale };
}

/** 只删自己拿着的 */
export function release(keys: string[], deps: LockDeps): void {
	for (const key of keys) {
		const holder = read(deps, key);
		if (holder && holder.pid === deps.pid && holder.host === deps.host)
			rmSync(join(deps.dir, `${key}.lock`), { force: true });
	}
}

/** 提示用：谁、从什么时候拿着 */
export function describeHolder(info: LockInfo, now = Date.now()): string {
	const min = Math.max(0, Math.round((now - info.startedAt) / 60_000));
	return `另一个灵鹊（进程 ${info.pid}${info.host ? ` · ${info.host}` : ''}，${min < 1 ? '刚刚' : `${min} 分钟前`}开始）正在改 ${info.target}`;
}

export function findOpenSession<T extends { sessionId: string; status?: string; path?: string }>(sessions: T[], project: string, platform = process.platform): T | undefined {
	const norm = (p: string) => {
		const r = resolve(p);
		return platform === 'win32' ? r.toLowerCase() : r;
	};
	const want = norm(project);
	return sessions.find(s => s.status !== 'closed' && !!s.path && norm(s.path) === want);
}

export function cleanTitle(title: string | null | undefined): string | undefined {
	const t = title?.replace(/\s*\|\s*(?:嘉立创EDA|EasyEDA|JLCEDA).*$/i, '').trim();
	return t || undefined;
}
