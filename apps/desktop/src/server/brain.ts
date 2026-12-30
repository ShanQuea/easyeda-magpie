import type { ChatMessage, DesignHost, Team, Tool, Workspace } from '@jlc-magpie/agent';
import type { TuiPrompts } from '@jlc-magpie/cli/src/tui/io';
import type { Item, TuiState } from '@jlc-magpie/cli/src/tui/store';
import type { ChatItem, ChatState, PromptInfo } from '../shared/types';
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { createProvider, runAgent, systemPrompt, tools } from '@jlc-magpie/agent';
import { nodeDeps } from '@jlc-magpie/cli/src/detect';
import { memoryFor, remember } from '@jlc-magpie/cli/src/memory';
import { loadNetwork } from '@jlc-magpie/cli/src/proxy';
import { buildTeam, chooseDesigner, lightReader } from '@jlc-magpie/cli/src/roles';
import { tuiPrompts } from '@jlc-magpie/cli/src/tui/io';
import { TuiStore } from '@jlc-magpie/cli/src/tui/store';
import { ownPartsText, readUserConfig } from '@jlc-magpie/cli/src/user-config';
import { doing } from './plain';

const MANNER = `

You are talking inside the Magpie desktop app. The user has most likely never made a circuit board. The board is shown big on the right side of the window and updates by itself, so never paste coordinates, tables or file paths.
- Speak everyday Chinese, two or three short sentences at a time. Never say net, DRC, GPIO, footprint, netlist, via or pour unless the user uses the word first: say 线, 检查, 零件, 接地 instead.
- For light-up gifts (heart lamp, birthday card, cat lamp, star, cloud, name plate, or the outline of the user's picture) use change_gift: the picture on the right follows at once. When the user is happy and asks for the real board, call build_board; it does every drawing, placing and wiring step by itself and needs nothing else from you.
- For anything else you choose the circuit bricks yourself: search with find_bricks, check with plan_bricks and fix what it reports (for example add the level shifter) until it passes. Never ask the user to pick parts, bricks, a chip or pins, and never list options for them; take sensible defaults and say in one sentence what you chose and why. Ask only when you cannot tell what the thing is for.
- plan_bricks already checks supply, current, levels and I2C pull-ups (modules marked as having their own do not need more). Once it passes, call make_board with the same design. It is the only step to a real board: it creates the project, draws the schematic, places, routes and checks everything by itself in a few minutes. Never draw first with draw_bricks unless the user asked for a schematic only. Do not call update_pcb, place_parts, arrange, route_board or the like for a brick board.
- make_board gives a sound first draft made by fixed rules, and rules do not know how this thing will be used. You do. Read its layout text like a critical designer: picture the thing in the user's hand or on the desk, and check what gets covered, what is hard to reach, what is beside something warm or bright, which wire runs right across the board, how much space is wasted. When something is worth improving, use adjust_board with concrete moves (at most 3 tries); it tests the change first and keeps the better version. When the draft is already good, leave it. Tell the user in one sentence what you changed and why.
- When you need a number from a part's manual (a part no brick covers, or a real doubt), get_component_guidance finds the exact lines in about a second: you choose what to look up and judge what it says. When the thing needs a part no brick covers, do not give up and do not substitute quietly: first read_guide when a design guide covers that kind of circuit (a motor driver, a switching supply), because it says which parts fit together, then search_parts, read its manual, make a brick with new_brick, then plan with it like any other. Tell the user in one sentence that this part follows the manual but nobody has built it yet.
- When the user only wants a brick (做一块积木), make it with new_brick, say in plain words what it does and what is still unchecked, and stop there: no plan, no board. Get there quickly: one search for the main part, its manual once with everything you need asked together, one search each for the small parts, then new_brick. Do not check pins, stock or small values one by one beforehand: new_brick checks them all and tells you exactly what to fix. To keep part of the open board as a brick, use save_brick with the parts of that block. When asked to finish checking a brick, use check_brick, then make_board with the smallest design that uses it. Finished bricks are in 积木库, where the user can publish them.
- When most of the circuit has no brick (a motor driver built from separate transistors, for example), drawing it yourself with draw_block, one block per function, is fine. Then call make_board with from_sheet: true, layers, shape, spots, title and amps: it groups the parts by the blocks you drew and does placement, routing and checks in minutes. Never place such a board part by part with place_parts, that takes ages and comes out worse. Give a chip that must sit in a named place (a magnetic sensor in the centre) a block of its own.
- The app saves by itself after every turn; never tell the user to save.
- Match every detail the user named (colour, sound, size). light.led is red only: for any other colour use light.ws2812-2020. If no brick can do a detail, say so plainly instead of quietly substituting.
- After make_board, write the program and finish with simulate_board, which shows the real 3D board running it. When the user wants something changed (bigger, another shape, one more part, other words), call make_board again with the whole design plus the change; it only redraws what differs and leaves the other parts where they are. When they want something moved, use adjust_board with apply: "always". If EasyEDA is not installed, stop after plan_bricks and simulate_board, and say so.
- Point at things with show_on_board instead of describing where they are.
- Ordering and paying is the user's own decision; never claim you have ordered anything. Say honestly when something failed or was not checked.`;

export interface Turn {
	text: string;
	workspace: Workspace;
	history: ChatMessage[];
	/** 桌面端自己的工具 */
	own: Tool[];
	project?: string;
	/** 现在的样子，告诉 AI */
	situation: string;
	/** AI 正在写的工具参数 */
	onToolInput?: (tool: string, json: string) => void;
}

export function aiName(): string | undefined {
	try {
		return chooseDesigner(process.env, {}, readUserConfig()).label;
	}
	catch {
		return undefined;
	}
}

export class Brain {
	readonly store: TuiStore;
	readonly prompts: TuiPrompts;
	auto = true;
	private tool?: string;
	private controller?: AbortController;
	private readonly session = randomBytes(6).toString('hex');

	constructor() {
		this.store = new TuiStore({ designer: '', reviewer: '', route: '', board: '', unsaved: 0 }, { roleLabel: () => '' });
		this.prompts = tuiPrompts(this.store, { yes: false, currentTool: () => this.tool, bypass: () => this.auto });
	}

	confirm: DesignHost['confirm'] = async (lines, options) => (this.auto && !options?.always) || this.prompts.confirm(lines, options);
	ask: NonNullable<DesignHost['ask']> = (text, options) => this.prompts.ask(text, options);

	get busy(): boolean {
		return !!this.store.get().busy;
	}

	stop(): void {
		this.controller?.abort();
		this.dismiss();
	}

	/** 弹着的问题作废（停下、换作品时） */
	dismiss(): void {
		const p = this.store.get().prompt;
		if (p?.kind === 'permission')
			p.resolve({ choice: 'deny' });
		else if (p?.kind === 'select')
			p.resolve({ kind: 'cancel' });
		else
			p?.resolve(undefined);
	}

	answer(id: number, value: string | undefined): void {
		const p = this.store.get().prompt;
		if (!p || p.id !== id)
			return;
		if (p.kind === 'permission')
			p.resolve({ choice: value === 'yes' ? 'allow' : value === 'always' && !p.sensitive ? 'always' : 'deny' });
		else if (p.kind === 'select')
			p.resolve(value === undefined ? { kind: 'cancel' } : { kind: 'pick', value });
		else
			p.resolve(value);
	}

	wrote = false;

	async turn(turn: Turn): Promise<{ wrote: boolean; end: string }> {
		this.wrote = false;
		const config = readUserConfig();
		const designer = chooseDesigner(process.env, {}, config, this.session);
		const net = await loadNetwork(config.proxy, undefined, nodeDeps().run);
		const transport = net.transport(designer.channelProxy);
		const team = buildTeam(config, p => net.transport(p), tools, this.session);
		const light = team.team.reader ? undefined : lightReader(designer.config);
		const crew: Team = light ? { ...team.team, reader: createProvider(light, transport) } : team.team;
		const writes = new Set([...team.tools, ...turn.own].filter(t => t.write && t.name !== 'run_drc').map(t => t.name));
		const mine = new Set(turn.own.map(t => t.name));
		this.controller = new AbortController();
		const { signal } = this.controller;
		this.store.ctx.contextWindow = designer.contextWindow;
		turn.history.push({ role: 'user', content: [{ type: 'text', text: `${turn.situation}\n\n${turn.text}` }] });
		this.store.startRun();
		try {
			turn.workspace.ownParts = config.parts?.items ?? [];
			const parts = ownPartsText(config.parts);
			const end = await runAgent({
				provider: createProvider(designer.config, transport),
				inbox: () => this.store.inbox.splice(0),
				tools: [...team.tools.filter(t => !mine.has(t.name)), ...turn.own],
				team: crew,
				context: { workspace: turn.workspace, locale: 'zh', ...designer.vision === false && { vision: false } },
				system: systemPrompt('zh', { auto: this.auto, surface: 'cli' }) + MANNER,
				continuePcbRepair: this.auto,
				history: turn.history,
				signal,
				contextWindow: designer.contextWindow,
				memory: { ...memoryFor(turn.project), ...parts && { parts } },
				onRemember: async (scope, text) => void remember(scope, text, turn.project),
				...turn.onToolInput && { onToolInput: turn.onToolInput },
				onEvent: (event) => {
					if (signal.aborted)
						return;
					if (event.type === 'tool')
						this.tool = event.name;
					if (event.type === 'tool_result' && !event.isError && writes.has(event.name))
						this.wrote = true;
					this.store.event(event);
				},
			});
			return { wrote: this.wrote, end };
		}
		finally {
			this.tool = undefined;
			this.controller = undefined;
			this.store.endRun();
		}
	}
}

function chatItem(item: Item): ChatItem | undefined {
	switch (item.kind) {
		case 'user':
		case 'assistant':
			return { id: item.id, kind: item.kind, text: item.text };
		case 'tool':
			return { id: item.id, kind: 'step', text: doing(item.name), ok: item.summary.tone !== 'error', ...item.summary.lines.length && { detail: `${item.name}\n${item.summary.lines.join('\n')}` } };
		case 'note':
			return item.tone === 'dim' ? undefined : { id: item.id, kind: item.tone === 'error' ? 'error' : item.tone === 'warn' ? 'warn' : 'note', text: item.text.replace(/^模型请求出错，第 (\d+) 次重试[\s\S]*/, 'AI 那边没接上，正在试第 $1 次') };
		default:
			return undefined;
	}
}

function promptInfo(p: TuiState['prompt']): PromptInfo | undefined {
	if (!p)
		return undefined;
	if (p.kind === 'permission')
		return { id: p.id, kind: 'confirm', title: p.words?.title ?? (p.sensitive ? '这一步要你点头' : `要${p.tool ? doing(p.tool) : '改板子'}，可以吗？`), lines: p.lines, sensitive: p.sensitive, ...p.words?.yes && { yes: p.words.yes }, ...p.words?.no && { no: p.words.no } };
	if (p.kind === 'select')
		return { id: p.id, kind: 'choose', title: p.title, options: p.items.map(i => ({ value: i.value, label: i.label, ...i.hint && { hint: i.hint } })) };
	return { id: p.id, kind: 'question', title: p.prompt };
}

export function chatState(state: TuiState, auto: boolean): ChatState {
	const items: ChatItem[] = [];
	for (const raw of state.items) {
		const item = chatItem(raw);
		if (!item)
			continue;
		// 连着做同一件事只留一行
		const last = items.at(-1);
		if (item.kind === 'step' && last?.kind === 'step' && last.text === item.text && last.ok === item.ok)
			items[items.length - 1] = item;
		else
			items.push(item);
	}
	const prompt = promptInfo(state.prompt);
	return {
		items: items.slice(-200),
		busy: !!state.busy,
		auto,
		...state.streamText.trim() && { stream: state.streamText },
		...state.busy && { doing: state.running.length ? doing(state.running.at(-1)!.name) : state.streamText ? '在说' : '在想' },
		...state.plan?.items.length && { plan: state.plan.items.map(i => ({ title: i.title, status: i.status })) },
		...prompt && { prompt },
	};
}
