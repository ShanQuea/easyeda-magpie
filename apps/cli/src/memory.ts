import type { MemoryScope } from '@jlc-magpie/agent';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { MEMORY_MAX_CHARS } from '@jlc-magpie/agent';

export { MEMORY_MAX_CHARS };

export interface ProjectMemoryInfo {
	key: string;
	/** .eprj3 的路径 */
	path: string;
	name: string;
	/** 自己的笔记 */
	memory: string;
	shared?: string;
	updated: number;
}

const base = (home = homedir()) => join(home, '.magpie');

export function teamRulesPath(home?: string): string {
	return join(base(home), 'rules.md');
}

export function projectKey(eprj3: string): string {
	const p = resolve(eprj3);
	return createHash('sha1').update(process.platform === 'win32' ? p.toLowerCase() : p).digest('hex').slice(0, 16);
}

export function projectMemoryPath(eprj3: string, home?: string): string {
	return join(base(home), 'projects', projectKey(eprj3), 'memory.md');
}

/** 随工程放的共享规范 */
export function sharedMemoryPath(eprj3: string): string {
	return join(dirname(resolve(eprj3)), '.magpie', 'memory.md');
}

function read(path: string): string {
	try {
		return existsSync(path) ? readFileSync(path, 'utf8') : '';
	}
	catch {
		return '';
	}
}

function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
		renameSync(tmp, path);
	}
	catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

function touchMeta(eprj3: string, home?: string): void {
	const dir = dirname(projectMemoryPath(eprj3, home));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'meta.json'), JSON.stringify({ path: resolve(eprj3), name: basename(eprj3).replace(/\.eprj3$/i, ''), updated: Date.now() }));
}

export function readTeamRules(home?: string): string {
	return read(teamRulesPath(home));
}

export function writeTeamRules(text: string, home?: string): void {
	if (text.length > MEMORY_MAX_CHARS)
		throw new Error(`团队规范超过 ${MEMORY_MAX_CHARS} 字`);
	write(teamRulesPath(home), text);
}

export function readProjectMemory(eprj3: string, home?: string): { personal: string; shared: string } {
	return { personal: read(projectMemoryPath(eprj3, home)), shared: read(sharedMemoryPath(eprj3)) };
}

export function writeProjectMemory(eprj3: string, text: string, home?: string): void {
	if (text.length > MEMORY_MAX_CHARS)
		throw new Error(`工程记忆超过 ${MEMORY_MAX_CHARS} 字`);
	write(projectMemoryPath(eprj3, home), text);
	touchMeta(eprj3, home);
}

export function memoryFor(eprj3: string | undefined, home?: string): { team?: string; project?: string } {
	const team = readTeamRules(home).trim();
	let project = '';
	if (eprj3) {
		const { personal, shared } = readProjectMemory(eprj3, home);
		const parts = [
			shared.trim() && `## 工程共享规范（随工程提交；和个人笔记冲突时以这里为准）\n${shared.trim()}`,
			personal.trim() && `## 个人笔记\n${personal.trim()}`,
		].filter(Boolean);
		project = parts.join('\n\n');
	}
	return { ...team && { team }, ...project && { project } };
}

const normalize = (s: string) => s.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim().toLowerCase();

export function remember(scope: MemoryScope, text: string, eprj3: string | undefined, home?: string): 'added' | 'duplicate' {
	const line = text.replace(/\s+/g, ' ').trim();
	if (!line)
		throw new Error('要记的内容是空的');
	if (scope === 'project' && !eprj3)
		throw new Error('不知道当前工程的路径，记不了工程记忆；可以记成团队规范');
	const path = scope === 'team' ? teamRulesPath(home) : projectMemoryPath(eprj3!, home);
	const current = read(path);
	const existing = [...current.split(/\r?\n/), ...scope === 'project' ? readProjectMemory(eprj3!, home).shared.split(/\r?\n/) : []];
	if (existing.some(l => normalize(l) === normalize(line)))
		return 'duplicate';
	const next = `${current.replace(/\s*$/, '')}${current.trim() ? '\n' : ''}- ${line}\n`;
	if (next.length > MEMORY_MAX_CHARS)
		throw new Error(`${scope === 'team' ? '团队规范' : '工程记忆'}已经 ${current.length} 字，再记就超过 ${MEMORY_MAX_CHARS} 字上限；先在 /memory 里整理一下`);
	write(path, next);
	if (scope === 'project')
		touchMeta(eprj3!, home);
	return 'added';
}

/** 记过东西的工程，最近的在前 */
export function knownProjects(home?: string): ProjectMemoryInfo[] {
	const dir = join(base(home), 'projects');
	if (!existsSync(dir))
		return [];
	const out: ProjectMemoryInfo[] = [];
	for (const key of readdirSync(dir)) {
		try {
			const meta = JSON.parse(readFileSync(join(dir, key, 'meta.json'), 'utf8')) as { path: string; name: string; updated: number };
			const { personal, shared } = readProjectMemory(meta.path, home);
			out.push({ key, path: meta.path, name: meta.name, memory: personal, ...shared && { shared }, updated: meta.updated });
		}
		catch {}
	}
	return out.sort((a, b) => b.updated - a.updated);
}

export function registerProject(eprj3: string, home?: string): void {
	try {
		touchMeta(eprj3, home);
	}
	catch {}
}
