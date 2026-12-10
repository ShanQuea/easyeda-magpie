import type { Tool } from './tools';
import { isToolGroup, TOOL_GROUPS } from './tool-groups';

export type PlanStatus = 'pending' | 'active' | 'done' | 'skipped';
export interface PlanItem { id: string; title: string; status: PlanStatus }
export interface Plan { items: PlanItem[]; note?: string }
export type MemoryScope = 'project' | 'team';
export interface BoardSwitch { board: string; pcb?: string; schematic?: string; boards: string[] }

const STATUSES: PlanStatus[] = ['pending', 'active', 'done', 'skipped'];
const MAX_PLAN_ITEMS = 30;
export const MAX_REMEMBER_CHARS = 500;
export const MEMORY_MAX_CHARS = 8000;

/** 像密钥、口令的内容不记 */
const SECRET = /\b(?:sk|pk|ghp|gho|xox[bp]|AKIA)[\w-]{12,}|api[-_ ]?key|secret|password|passwd|token|密码|口令|密钥/i;

export function parsePlan(input: Record<string, unknown>): Plan {
	const raw = Array.isArray(input.items) ? input.items as Array<Record<string, unknown>> : undefined;
	if (!raw?.length)
		throw new Error('items must be a non-empty list of {id, title, status}');
	if (raw.length > MAX_PLAN_ITEMS)
		throw new Error(`At most ${MAX_PLAN_ITEMS} plan items; group small steps together`);
	const ids = new Set<string>();
	const items = raw.map((item, index) => {
		const id = String(item.id ?? index + 1).trim();
		const title = String(item.title ?? '').trim();
		const status = String(item.status ?? 'pending') as PlanStatus;
		if (!title)
			throw new Error(`Plan item ${id} has no title`);
		if (!STATUSES.includes(status))
			throw new Error(`Plan item ${id}: status must be one of ${STATUSES.join(', ')}`);
		if (ids.has(id))
			throw new Error(`Duplicate plan item id ${id}`);
		ids.add(id);
		return { id, title, status };
	});
	const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : undefined;
	return { items, ...note && { note } };
}

/** 截到上限，从末尾截掉并注明 */
function capped(text: string): string {
	const t = text.trim();
	return t.length <= MEMORY_MAX_CHARS ? t : `${t.slice(0, MEMORY_MAX_CHARS)}\n[truncated: memory exceeds ${MEMORY_MAX_CHARS} characters]`;
}

export function memoryPrompt(memory: { team?: string; project?: string; parts?: string } | undefined, canRemember: boolean): string {
	const parts: string[] = [];
	if (memory?.parts?.trim())
		parts.push(`The user's own parts list (parts they have on hand or prefer, and their selection preferences). Prefer these whenever one fits the job; they need no JLCPCB stock check because the user supplies them, and search_parts marks them with userParts:\n${capped(memory.parts)}`);
	if (memory?.team?.trim())
		parts.push(`Team rules — follow unless the user overrides in this conversation:\n${capped(memory.team)}`);
	if (memory?.project?.trim())
		parts.push(`Project memory (preferences and decisions saved for this project):\n${capped(memory.project)}`);
	if (canRemember)
		parts.push('Memory: when the user corrects you or states a lasting preference or decision (e.g. "电容统一0603", "J1 放左边"), offer to remember it and call remember after they agree (scope project for this board, team for rules that apply to every project). One short rule per call, in the user\'s words. Never store secrets, keys or personal data.');
	return parts.length ? `\n\n${parts.join('\n\n')}` : '';
}

export const sessionTools: Tool[] = [
	{
		name: 'load_tools',
		description: 'Load tool groups (listed in the system prompt) for the rest of the conversation. Load every group the next stage needs in one call.',
		input: {
			type: 'object',
			properties: {
				groups: { type: 'array', items: { type: 'string' }, description: 'Group names, e.g. ["layout","routing"]' },
				reason: { type: 'string', description: 'What you are about to do, one short sentence' },
			},
			required: ['groups'],
		},
		async run(ctx, input) {
			const groups = Array.isArray(input.groups) ? input.groups.map(String) : [];
			const unknown = groups.filter(g => !isToolGroup(g));
			if (!groups.length || unknown.length)
				throw new Error(`Unknown tool group ${unknown.join(', ') || '(none given)'}; groups: ${Object.keys(TOOL_GROUPS).join(', ')}`);
			if (!ctx.loadTools)
				return { loaded: groups, note: 'All tools are already available here.' };
			return ctx.loadTools(groups);
		},
	},
	{
		name: 'update_plan',
		description: 'Set or update the task plan shown to the user: the full list of stages each time, with status pending, active (the one being worked on), done or skipped. Use it for multi-stage work (a creation brief, full layout + routing), not for small edits; update it as each stage starts and finishes.',
		input: {
			type: 'object',
			properties: {
				items: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"id":"1","title":"原理图：电源与MCU","status":"done"},{"id":"2","title":"PCB 布局","status":"active"}]' },
				note: { type: 'string', description: 'Optional one-line note shown with the plan' },
			},
			required: ['items'],
		},
		async run({ workspace }, input) {
			const plan = parsePlan(input);
			workspace.plan = plan;
			const done = plan.items.filter(i => i.status === 'done' || i.status === 'skipped').length;
			return { ...plan, progress: `${done}/${plan.items.length}` };
		},
	},
	{
		name: 'remember',
		description: 'Save a lasting rule or preference after the user agreed: scope project (this board, e.g. "J1 放左边") or team (every project, e.g. "电容统一0603"). The user confirms before it is saved. Never store secrets.',
		input: {
			type: 'object',
			properties: {
				scope: { type: 'string', enum: ['project', 'team'] },
				text: { type: 'string', description: 'The rule, one short sentence in the user\'s words' },
			},
			required: ['scope', 'text'],
		},
		async run(ctx, input) {
			const scope = input.scope === 'team' ? 'team' : input.scope === 'project' ? 'project' : undefined;
			const text = String(input.text ?? '').trim();
			if (!scope)
				throw new Error('scope must be project or team');
			if (!text)
				throw new Error('text is empty');
			if (text.length > MAX_REMEMBER_CHARS)
				throw new Error(`Keep it under ${MAX_REMEMBER_CHARS} characters; one rule per call`);
			if (SECRET.test(text))
				throw new Error('This looks like a secret or credential; it is never stored in memory');
			if (!ctx.onRemember)
				throw new Error('This host cannot save memory; tell the user to add it to their project notes instead');
			const zh = ctx.locale === 'zh';
			const line = zh
				? `记住（${scope === 'team' ? '团队规则，所有工程' : '本工程'}）：${text}`
				: `Remember (${scope === 'team' ? 'team rule, every project' : 'this project'}): ${text}`;
			if (!await ctx.workspace.host.confirm([line]))
				return { remembered: false, reason: 'User declined' };
			await ctx.onRemember(scope, text);
			return { remembered: true, scope, text };
		},
	},
	{
		name: 'switch_board',
		description: 'Switch the working board (schematic + PCB) of this project, e.g. to check the mating board of a connector in a multi-board task, or because the user asked to work on another board. The user confirms. Everything read from the previous board is invalid afterwards: call review_design again before any other design tool.',
		input: {
			type: 'object',
			properties: {
				board: { type: 'string', description: 'Board name to switch to' },
				reason: { type: 'string', description: 'Why, one short sentence shown to the user' },
			},
			required: ['board', 'reason'],
		},
		write: true,
		async run(ctx, input) {
			const board = String(input.board ?? '').trim();
			const reason = String(input.reason ?? '').trim();
			if (!board)
				throw new Error('board is empty');
			if (!ctx.onSwitchBoard)
				throw new Error('This host cannot switch boards');
			const zh = ctx.locale === 'zh';
			if (!await ctx.workspace.host.confirm([zh ? `切换到板子 ${board}${reason ? `：${reason}` : ''}` : `Switch to board ${board}${reason ? `: ${reason}` : ''}`]))
				return { switched: false, reason: 'User declined' };
			const result = await ctx.onSwitchBoard(board, reason);
			ctx.workspace.forgetBoard();
			return {
				switched: true,
				...result,
				note: 'Facts, findings, layout and routing drafts from the previous board no longer apply. Read this board again (review_design) before planning or editing.',
			};
		},
	},
];
