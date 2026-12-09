import type { Block, ChatMessage, Workspace } from '@jlc-magpie/agent';
import type { MenuItem } from './menu';
import type { NewItem } from './tui/store';
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { mendInterrupted, pruneToolResults } from '@jlc-magpie/agent';
import { clip, humanizeArgs, relativeTime, summarizeResult } from './tui/format';

export interface SessionTarget {
	kind: 'window' | 'project';
	session?: string;
	project?: string;
	/** 窗口标题或工程名，给人看 */
	title?: string;
}

export interface WorkspaceState {
	assumptions?: Workspace['assumptions'];
	routing?: Workspace['routing'];
	strategy?: Workspace['strategy'];
	assembly?: Workspace['assembly'];
	testAccessPreference?: string;
	documentGuidance?: Array<[string, unknown]>;
	pendingPartReplacements?: Array<[string, { from?: string; to: string; error: string }]>;
	/** update_plan 的任务清单 */
	plan?: Workspace['plan'];
}

export interface SessionFile {
	version: 1;
	id: string;
	created: number;
	updated: number;
	title: string;
	target: SessionTarget;
	board: string;
	model: string;
	turns: number;
	history: ChatMessage[];
	workspace: WorkspaceState;
}

export type SessionSummary = Omit<SessionFile, 'history' | 'workspace'>;

export const KEEP_SESSIONS = 50;
const MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_NOTE = '[图片已省略]';

export function sessionsDir(): string {
	return join(homedir(), '.magpie', 'sessions');
}

export function newSessionId(now = Date.now()): string {
	return `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function stripImages(history: ChatMessage[]): ChatMessage[] {
	return history.map(m => ({
		...m,
		content: m.content.map((b): Block => {
			if (b.type === 'image')
				return { type: 'text', text: IMAGE_NOTE };
			if (b.type === 'tool_result' && b.images?.length) {
				const { images: _, ...rest } = b;
				return { ...rest, content: `${rest.content}\n${IMAGE_NOTE}` };
			}
			return b;
		}),
	}));
}

export function countTurns(history: ChatMessage[]): number {
	return history.filter(m => m.role === 'user' && m.content.some(b => b.type === 'text')).length;
}

/** 第一句话当标题 */
export function titleOf(history: ChatMessage[]): string {
	for (const m of history) {
		if (m.role !== 'user')
			continue;
		const text = m.content.find(b => b.type === 'text');
		if (text?.type === 'text' && text.text.trim())
			return clip(text.text.trim().split('\n')[0]!, 40);
	}
	return '（空对话）';
}

export function captureWorkspace(ws: Workspace): WorkspaceState {
	return structuredClone({
		assumptions: ws.assumptions,
		routing: ws.routing,
		strategy: ws.strategy,
		...ws.assembly && { assembly: ws.assembly },
		...ws.testAccessPreference && { testAccessPreference: ws.testAccessPreference },
		documentGuidance: [...ws.documentGuidance.entries()],
		pendingPartReplacements: [...ws.pendingPartReplacements.entries()],
		...ws.plan && { plan: ws.plan },
	});
}

export function restoreWorkspace(ws: Workspace, state: WorkspaceState): void {
	const s = structuredClone(state);
	if (s.assumptions)
		ws.assumptions = { ...s.assumptions, rails: s.assumptions.rails ?? {}, loads: s.assumptions.loads ?? {} };
	if (Array.isArray(s.routing))
		ws.routing = s.routing;
	if (s.strategy && typeof s.strategy === 'object')
		ws.strategy = s.strategy;
	if (s.assembly === 'single' || s.assembly === 'double')
		ws.assembly = s.assembly;
	if (typeof s.testAccessPreference === 'string')
		ws.testAccessPreference = s.testAccessPreference;
	if (Array.isArray(s.documentGuidance))
		ws.documentGuidance = new Map(s.documentGuidance as Array<[string, any]>);
	if (Array.isArray(s.pendingPartReplacements))
		ws.pendingPartReplacements = new Map(s.pendingPartReplacements);
	ws.plan = s.plan && Array.isArray(s.plan.items) ? s.plan : undefined;
}

export function serialize(file: SessionFile): string {
	const history = stripImages(file.history);
	mendInterrupted(history);
	let text = JSON.stringify({ ...file, history });
	for (const keep of [2, 0]) {
		if (Buffer.byteLength(text) <= MAX_BYTES)
			break;
		pruneToolResults(history, keep);
		text = JSON.stringify({ ...file, history });
	}
	return text;
}

export function saveSession(file: SessionFile, dir = sessionsDir(), keep = KEEP_SESSIONS): void {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${file.id}.json`);
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, serialize(file), { encoding: 'utf8', mode: 0o600 });
		renameSync(tmp, path);
	}
	catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
	pruneSessions(dir, keep, file.id);
}

export function pruneSessions(dir: string, keep: number, protect?: string): string[] {
	const files = readdirSync(dir)
		.filter(f => f.endsWith('.json'))
		.map(f => ({ f, at: statSync(join(dir, f)).mtimeMs }))
		.sort((a, b) => b.at - a.at);
	const removed: string[] = [];
	for (const { f } of files.slice(keep)) {
		if (f === `${protect}.json`)
			continue;
		rmSync(join(dir, f), { force: true });
		removed.push(f.replace(/\.json$/, ''));
	}
	return removed;
}

function validate(data: any): SessionFile | undefined {
	if (!data || data.version !== 1 || typeof data.id !== 'string' || !Array.isArray(data.history))
		return undefined;
	return {
		version: 1,
		id: data.id,
		created: Number(data.created) || 0,
		updated: Number(data.updated) || 0,
		title: String(data.title ?? ''),
		target: data.target && typeof data.target === 'object' ? data.target : { kind: 'project' },
		board: String(data.board ?? ''),
		model: String(data.model ?? ''),
		turns: Number(data.turns) || countTurns(data.history),
		history: data.history,
		workspace: data.workspace && typeof data.workspace === 'object' ? data.workspace : {},
	};
}

export function loadSession(id: string, dir = sessionsDir()): SessionFile | undefined {
	if (!/^[\w-]+$/.test(id))
		return undefined;
	const path = join(dir, `${id}.json`);
	if (!existsSync(path))
		return undefined;
	try {
		const file = validate(JSON.parse(readFileSync(path, 'utf8')));
		if (file)
			mendInterrupted(file.history);
		return file;
	}
	catch {
		return undefined;
	}
}

/** 列出来，最近的在前 */
export function listSessionFiles(dir = sessionsDir()): SessionSummary[] {
	if (!existsSync(dir))
		return [];
	const out: SessionSummary[] = [];
	for (const f of readdirSync(dir)) {
		if (!f.endsWith('.json'))
			continue;
		try {
			const file = validate(JSON.parse(readFileSync(join(dir, f), 'utf8')));
			if (file) {
				const { history: _, workspace: __, ...summary } = file;
				out.push(summary);
			}
		}
		catch {}
	}
	return out.sort((a, b) => b.updated - a.updated);
}

function norm(p: string) {
	const r = resolve(p);
	return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function sameTarget(a: SessionTarget, b: SessionTarget): boolean {
	if (a.project && b.project)
		return norm(a.project) === norm(b.project);
	if (a.session && b.session)
		return a.session === b.session;
	return !!a.title && a.title === b.title;
}

export function latestFor(list: SessionSummary[], target: SessionTarget): SessionSummary | undefined {
	return list.find(s => sameTarget(s.target, target));
}

/** 要恢复的记录是不是别的工程或别的板子 */
export function mismatch(saved: Pick<SessionSummary, 'target' | 'board'>, target: SessionTarget, board: string): 'target' | 'board' | undefined {
	if (!sameTarget(saved.target, target))
		return 'target';
	return saved.board && board && saved.board !== board ? 'board' : undefined;
}

function parseResult(content: string): unknown {
	const text = content.replace(`\n${IMAGE_NOTE}`, '');
	try {
		return JSON.parse(text);
	}
	catch {
		return text;
	}
}

export function replayItems(history: ChatMessage[]): NewItem[] {
	const results = new Map<string, Extract<Block, { type: 'tool_result' }>>();
	for (const m of history) {
		for (const b of m.content) {
			if (b.type === 'tool_result')
				results.set(b.id, b);
		}
	}
	const items: NewItem[] = [];
	for (const m of history) {
		for (const b of m.content) {
			if (m.role === 'user' && b.type === 'text' && b.text.trim()) {
				items.push({ kind: 'user', text: b.text.trim(), faded: true });
			}
			else if (m.role === 'assistant' && b.type === 'text' && b.text.trim()) {
				items.push({ kind: 'assistant', text: b.text.trim(), faded: true });
			}
			else if (b.type === 'tool_use') {
				const r = results.get(b.id);
				const pictures = r?.images?.length || (r?.content.includes(IMAGE_NOTE) ? 1 : 0);
				const summary = r ? summarizeResult(b.name, parseResult(r.content), !!r.isError, pictures) : { lines: ['（没有结果）'], tone: 'warn' as const };
				items.push({ kind: 'tool', name: b.name, args: humanizeArgs(b.input), summary, sub: [], faded: true });
			}
		}
	}
	return items;
}

export function sessionItems(list: SessionSummary[], target: SessionTarget, currentId?: string, now = Date.now()): MenuItem[] {
	const sorted = [...list].sort((a, b) => b.updated - a.updated);
	const here = sorted.filter(x => sameTarget(x.target, target));
	const other = sorted.filter(x => !here.includes(x));
	const item = (x: SessionSummary, group: string): MenuItem => ({
		value: x.id,
		group,
		label: x.title,
		hint: `${relativeTime(x.updated, now)} · ${[group === '其他工程' ? x.target.title : undefined, x.board, x.model].filter(Boolean).join(' · ')} · ${x.turns} 轮`,
		...x.id === currentId && { current: true },
	});
	return [...here.map(x => item(x, '当前工程')), ...other.map(x => item(x, '其他工程'))];
}
