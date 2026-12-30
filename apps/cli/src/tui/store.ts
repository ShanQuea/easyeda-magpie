import type { AgentEvent, Plan } from '@jlc-magpie/agent';
import type { MenuItem, MenuResult } from '../menu';
import type { ResultSummary, Tone } from './format';
import type { PermissionResult } from './permission';
import type { AgentDone, AgentLive, SubagentRun } from './subagents';
import { clip, humanizeArgs, summarizeResult } from './format';
import { agentTitle, finalTitle, isHeartbeat, liveTail, slowestStep, SUBAGENT_TOOLS } from './subagents';

export interface WelcomeInfo {
	version: string;
	target: string;
	board: string;
	designer: string;
	team: string[];
	route: string;
	cwd: string;
}

export interface SubLine {
	role: string;
	text: string;
}

export type Item
	= | { id: number; kind: 'welcome'; info: WelcomeInfo }
		| { id: number; kind: 'user'; text: string; queued?: boolean; faded?: boolean }
		| { id: number; kind: 'assistant'; text: string; faded?: boolean }
		| { id: number; kind: 'reasoning'; text: string }
		| { id: number; kind: 'tool'; name: string; args: string; summary: ResultSummary; sub: SubLine[]; faded?: boolean; agent?: AgentDone }
		/** Ctrl+O 打开的子代理全过程 */
		| { id: number; kind: 'detail'; text: string }
		| { id: number; kind: 'note'; text: string; tone: Tone | 'dim' };

/** 还没编号的条目 */
export type NewItem = Item extends infer T ? T extends Item ? Omit<T, 'id'> : never : never;

export interface Running {
	id: string;
	name: string;
	args: string;
	progress?: string;
	sub: SubLine[];
	/** 是派出去的子代理（资料员、审查员） */
	agent?: AgentLive;
}

export interface StatusInfo {
	designer: string;
	reviewer: string;
	route: string;
	board: string;
	unsaved: number;
	context?: number;
	/** 好几个终端开着时分得清 */
	pid?: number;
	/** 只读接入 */
	readOnly?: boolean;
	bypass?: boolean;
}

export interface PromptWords { title?: string; yes?: string; no?: string }

export type Prompt = { id: number } & PromptBody;
type PromptBody
	= | { kind: 'select'; title: string; items: MenuItem[]; resolve: (r: MenuResult) => void }
		| { kind: 'permission'; title: string; lines: string[]; sensitive: boolean; tool?: string; words?: PromptWords; resolve: (r: PermissionResult) => void }
		| { kind: 'question'; prompt: string; resolve: (answer: string | undefined) => void };

export interface TuiState {
	items: Item[];
	streamText: string;
	streamReasoning: string;
	running: Running[];
	busy?: { startedAt: number; outputTokens: number; tool?: string };
	prompt?: Prompt;
	status: StatusInfo;
	/** 按过一次 Ctrl+C，再按就退出 */
	exitArmed: boolean;
	epoch: number;
	plan?: Plan;
	agents: SubagentRun[];
}

export interface EventContext {
	roleLabel: (role: 'reader' | 'reviewer' | 'vision') => string;
	contextWindow?: number;
	nextId: () => number;
	/** 测试里固定时间 */
	now?: () => number;
}

export function initState(status: StatusInfo): TuiState {
	return { items: [], streamText: '', streamReasoning: '', running: [], status, exitArmed: false, epoch: 0, agents: [] };
}

const GROUP_NAMES: Record<string, string> = { 'core': '基础', 'schematic-edit': '改原理图', 'layout': '布局', 'routing': '布线', 'copper-edit': '改铜皮', 'measure': '测量', 'datasheet': '手册', 'manufacturing': '生产', 'calc': '计算' };
const groupName = (g: string) => GROUP_NAMES[g] ?? g;

function flush(state: TuiState, ctx: EventContext, text = true): TuiState {
	const items = [...state.items];
	if (state.streamReasoning.trim())
		items.push({ id: ctx.nextId(), kind: 'reasoning', text: state.streamReasoning.trim() });
	if (text && state.streamText.trim())
		items.push({ id: ctx.nextId(), kind: 'assistant', text: state.streamText.trim() });
	return { ...state, items, streamReasoning: '', ...text && { streamText: '' } };
}

function firstLine(text: string, width = 88): string {
	return clip(text.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '', width);
}

const MAX_AGENTS = 30;

/** 子代理记录：开一条 */
function startAgent(state: TuiState, ctx: EventContext, id: string, name: string, input: Record<string, unknown>): { state: TuiState; live?: AgentLive } {
	const role = SUBAGENT_TOOLS[name];
	if (!role)
		return { state };
	const now = (ctx.now ?? Date.now)();
	const title = agentTitle(name, input);
	const question = typeof input.question === 'string' ? input.question : undefined;
	const run: SubagentRun = { id, tool: name, role: ctx.roleLabel(role), title, ...question && { question }, startedAt: now, steps: [], transcript: [], streams: {} };
	const agents = [...state.agents.filter(a => a.id !== id), run].slice(-MAX_AGENTS);
	return { state: { ...state, agents }, live: { role: run.role, title, startedAt: now, steps: [] } };
}

function updateAgent(state: TuiState, id: string, fn: (run: SubagentRun) => SubagentRun): TuiState {
	return state.agents.some(a => a.id === id) ? { ...state, agents: state.agents.map(a => a.id === id ? fn(a) : a) } : state;
}

function updateLive(state: TuiState, id: string, fn: (live: AgentLive) => AgentLive): TuiState {
	return { ...state, running: state.running.map(r => r.id === id && r.agent ? { ...r, agent: fn(r.agent) } : r) };
}

export function applyEvent(state: TuiState, event: AgentEvent, ctx: EventContext): TuiState {
	const now = (ctx.now ?? Date.now)();
	switch (event.type) {
		case 'delta':
			return event.kind === 'text' ? { ...state, streamText: state.streamText + event.text } : { ...state, streamReasoning: state.streamReasoning + event.text };
		case 'text': {
			const next = flush({ ...state, streamText: '' }, ctx, false);
			return { ...next, items: [...next.items, { id: ctx.nextId(), kind: 'assistant', text: event.text.trim() }] };
		}
		case 'tool': {
			let next = flush(state, ctx);
			const existing = next.running.find(r => r.id === event.id);
			if (existing?.agent) {
				// 排过队的子代理：从真正开始算时间
				next = updateAgent(next, event.id, run => ({ ...run, startedAt: now }));
				next = { ...next, running: next.running.map(r => r.id === event.id ? { ...r, progress: undefined, agent: { ...r.agent!, startedAt: now } } : r) };
			}
			else if (!existing) {
				const started = startAgent(next, ctx, event.id, event.name, event.input);
				next = { ...started.state, running: [...next.running, { id: event.id, name: event.name, args: humanizeArgs(event.input), sub: [], ...started.live && { agent: started.live } }] };
			}
			return { ...next, ...next.busy && { busy: { ...next.busy, tool: event.name } } };
		}
		case 'tool_queued': {
			if (state.running.some(r => r.id === event.id))
				return state;
			const started = startAgent(state, ctx, event.id, event.name, event.input);
			return { ...started.state, running: [...state.running, { id: event.id, name: event.name, args: humanizeArgs(event.input), progress: '排队中', sub: [], ...started.live && { agent: started.live } }] };
		}
		case 'tool_progress': {
			const running = state.running.find(r => r.id === event.id);
			if (!running?.agent)
				return { ...state, running: state.running.map(r => r.id === event.id ? { ...r, progress: firstLine(event.message) } : r) };
			const text = firstLine(event.message, 200);
			if (isHeartbeat(text))
				return updateLive(state, event.id, live => ({ ...live, live: live.live ?? text }));
			const step = { at: now, text };
			return updateLive(updateAgent(state, event.id, run => ({ ...run, steps: [...run.steps, step] })), event.id, live => ({ ...live, steps: [...live.steps, step], live: undefined }));
		}
		case 'subagent_message': {
			const next = updateAgent(state, event.id, run => ({ ...run, transcript: [...run.transcript, event.message] }));
			if (event.message.role !== 'assistant' || !event.message.text.trim())
				return next;
			if (next.running.find(r => r.id === event.id)?.agent)
				return updateLive(next, event.id, live => ({ ...live, live: undefined }));
			const line = { role: ctx.roleLabel('reader'), text: `${event.message.batchCount > 1 ? `第 ${event.message.batch}/${event.message.batchCount} 批：` : ''}${firstLine(event.message.text, 72)}` };
			return { ...next, running: next.running.map(r => r.id === event.id ? { ...r, sub: [...r.sub, line].slice(-3) } : r) };
		}
		case 'subagent_delta': {
			const batch = event.message.batch;
			const next = updateAgent(state, event.id, run => ({ ...run, streams: { ...run.streams, [batch]: (run.streams[batch] ?? '') + event.message.text } }));
			const run = next.agents.find(a => a.id === event.id);
			return run ? updateLive(next, event.id, live => ({ ...live, live: liveTail(run, batch) })) : next;
		}
		case 'tool_result': {
			const run = state.running.find(r => r.id === event.id);
			const result = event.result as any;
			let agents = state.agents;
			let agent: AgentDone | undefined;
			if (run?.agent) {
				agents = agents.map(a => a.id === event.id ? { ...a, endedAt: now, result: event.result, isError: event.isError } : a);
				const record = agents.find(a => a.id === event.id)!;
				const slowest = slowestStep(record);
				agent = { role: record.role, title: finalTitle(record), seconds: Math.round((now - record.startedAt) / 1000), ...slowest && { slowest } };
			}
			const sub = [...run?.sub ?? []];
			if (event.name === 'ask_reviewer' && typeof result?.reviewer === 'string')
				sub.push({ role: ctx.roleLabel('reviewer'), text: firstLine(result.reviewer, 72) });
			if (result && typeof result === 'object' && typeof result.picture === 'string')
				sub.push({ role: ctx.roleLabel('vision'), text: firstLine(result.picture, 72) });
			const summary = event.name === 'ask_reviewer' && !event.isError
				? { lines: [`审查意见 ${result?.sawPicture ? '（看了布局图）' : ''}`.trim()], tone: 'plain' as const }
				: summarizeResult(event.name, event.result, event.isError, event.images?.length ?? 0);
			return {
				...state,
				agents,
				running: state.running.filter(r => r.id !== event.id),
				items: [...state.items, { id: ctx.nextId(), kind: 'tool', name: event.name, args: run?.args ?? '', summary, sub, ...agent && { agent } }],
			};
		}
		case 'usage': {
			const context = ctx.contextWindow ? Math.min(1, event.usage.input / ctx.contextWindow) : state.status.context;
			return {
				...state,
				...state.busy && { busy: { ...state.busy, outputTokens: state.busy.outputTokens + event.usage.output } },
				status: { ...state.status, ...context !== undefined && { context } },
			};
		}
		case 'retry':
			return { ...state, items: [...state.items, { id: ctx.nextId(), kind: 'note', tone: 'warn', text: `模型请求出错，第 ${event.attempt} 次重试：${firstLine(event.error)}` }] };
		case 'context_compacted':
			return { ...state, items: [...state.items, { id: ctx.nextId(), kind: 'note', tone: 'dim', text: `上下文已压缩：收起 ${event.toolResults} 个工具结果、${event.images} 张图` }] };
		case 'user':
			return { ...state, items: [...state.items, { id: ctx.nextId(), kind: 'user', text: event.text, queued: true }] };
		case 'plan':
			return { ...state, plan: { items: event.items, ...event.note && { note: event.note } } };
		case 'tools_loaded': {
			const names = event.tools.slice(0, 3).join('、') + (event.tools.length > 3 ? '…' : '');
			return { ...state, items: [...state.items, { id: ctx.nextId(), kind: 'note', tone: 'dim', text: `加载工具：${event.groups.map(groupName).join('、')}${names ? `（${names}）` : ''}${event.auto ? ' · 自动' : ''}` }] };
		}
		case 'remembered':
			return { ...state, items: [...state.items, { id: ctx.nextId(), kind: 'note', tone: 'ok', text: `已记住（${event.scope === 'team' ? '团队规范' : '工程记忆'}）：${event.text}` }] };
	}
	return state;
}

export function finishRun(state: TuiState, ctx: EventContext): TuiState {
	const next = flush(state, ctx);
	const { busy: _, ...rest } = next;
	return { ...rest, running: [] };
}

export class TuiStore {
	private state: TuiState;
	private listeners = new Set<() => void>();
	private id = 0;
	readonly inbox: string[] = [];
	ctx: EventContext;

	constructor(status: StatusInfo, ctx: Omit<EventContext, 'nextId'>) {
		this.state = initState(status);
		this.ctx = { ...ctx, nextId: () => ++this.id };
	}

	get = (): TuiState => this.state;

	subscribe = (fn: () => void): (() => void) => {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	};

	update(fn: (s: TuiState) => TuiState): void {
		this.state = fn(this.state);
		for (const fn of this.listeners)
			fn();
	}

	push(item: NewItem): void {
		this.update(s => ({ ...s, items: [...s.items, { ...item, id: ++this.id } as Item] }));
	}

	note(text: string, tone: Tone | 'dim' = 'dim'): void {
		this.push({ kind: 'note', text, tone });
	}

	event(event: AgentEvent): void {
		this.update(s => applyEvent(s, event, this.ctx));
	}

	setPlan(plan: Plan | undefined): void {
		this.update(s => ({ ...s, plan }));
	}

	setStatus(patch: Partial<StatusInfo>): void {
		this.update(s => ({ ...s, status: { ...s.status, ...patch } }));
	}

	startRun(): void {
		this.update(s => ({ ...s, busy: { startedAt: Date.now(), outputTokens: 0 }, exitArmed: false }));
	}

	endRun(): void {
		this.update(s => finishRun(s, this.ctx));
	}

	clear(): void {
		this.update(s => ({ ...s, items: [], streamText: '', streamReasoning: '', running: [], agents: [], epoch: s.epoch + 1 }));
	}

	private ask<T>(make: (resolve: (v: T) => void) => PromptBody): Promise<T> {
		return new Promise<T>((resolve) => {
			const id = ++this.id;
			this.update(s => ({
				...s,
				prompt: {
					id,
					...make((value) => {
						this.update(st => ({ ...st, prompt: undefined }));
						resolve(value);
					}),
				} as Prompt,
			}));
		});
	}

	select(title: string, items: MenuItem[]): Promise<MenuResult> {
		return this.ask<MenuResult>(resolve => ({ kind: 'select', title, items, resolve }));
	}

	permission(title: string, lines: string[], sensitive: boolean, tool?: string, words?: PromptWords): Promise<PermissionResult> {
		return this.ask<PermissionResult>(resolve => ({ kind: 'permission', title, lines, sensitive, tool, ...words && { words }, resolve }));
	}

	question(prompt: string): Promise<string | undefined> {
		return this.ask<string | undefined>(resolve => ({ kind: 'question', prompt, resolve }));
	}
}
