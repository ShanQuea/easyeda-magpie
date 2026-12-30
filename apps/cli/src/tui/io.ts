import type { DesignHost } from '@jlc-magpie/agent';
import type { MenuItem, MenuResult } from '../menu';
import type { TuiStore } from './store';
import { elapsed } from './format';
import { finalTitle, formatAgentDetail } from './subagents';

export interface TuiPrompts {
	confirm: DesignHost['confirm'];
	ask: NonNullable<DesignHost['ask']>;
	menu: (title: string, items: MenuItem[]) => Promise<MenuResult>;
	question: (prompt: string) => Promise<string | undefined>;
	/** 「同类不再问」记下的工具名 */
	always: Set<string>;
}

export function tuiPrompts(store: TuiStore, options: { yes: boolean; currentTool: () => string | undefined; bypass?: () => boolean }): TuiPrompts {
	const always = new Set<string>();
	const confirm: DesignHost['confirm'] = async (lines, opts) => {
		const sensitive = !!opts?.sensitive;
		const tool = options.currentTool();
		if (options.bypass?.() && !opts?.always) {
			store.note(`已自动批准${tool ? ` · ${tool}` : ''}：${lines[0] ?? ''}${lines.length > 1 ? ` 等 ${lines.length} 项` : ''}`);
			return true;
		}
		if (!sensitive && (options.yes || (tool && always.has(tool))))
			return true;
		const title = opts?.title ?? (sensitive ? '敏感改动' : `将要修改${tool ? ` · ${tool}` : ''}`);
		const answer = await store.permission(title, lines, sensitive, tool, opts);
		if (answer.choice === 'always' && tool)
			always.add(tool);
		if (answer.choice === 'deny') {
			store.note(`已拒绝${answer.note ? `：${answer.note}` : ''}`, 'warn');
			if (answer.note)
				store.inbox.push(`我拒绝了刚才的改动（${tool ?? '写操作'}）：${answer.note}`);
			return false;
		}
		return true;
	};
	const ask: TuiPrompts['ask'] = async (question, opts) => {
		const items: MenuItem[] = [
			...opts.map((o, i) => ({ value: String(i), label: o.label, ...o.description && { hint: o.description } })),
			{ value: 'other', label: '其他（自己输入）' },
		];
		const picked = await store.select(question, items);
		if (picked.kind !== 'pick')
			return undefined;
		if (picked.value === 'other')
			return store.question(question);
		return opts[Number(picked.value)]?.label;
	};
	return {
		confirm,
		ask,
		menu: (title, items) => store.select(title, items),
		question: prompt => store.question(prompt),
		always,
	};
}

export async function showAgents(store: TuiStore): Promise<void> {
	const runs = store.get().agents;
	if (!runs.length) {
		store.note('这段对话还没有派过子代理（资料员读手册、审查员挑错）');
		return;
	}
	let run = runs.at(-1)!;
	if (runs.length > 1) {
		const picked = await store.select('看哪个子代理的过程？', [...runs].reverse().map(r => ({
			value: r.id,
			label: `${r.role.split(' · ')[0]} · ${finalTitle(r)}`,
			hint: r.endedAt ? `用时 ${elapsed(r.endedAt - r.startedAt)}${r.isError ? ' · 出错' : ''}` : '还在跑',
		})));
		if (picked.kind !== 'pick')
			return;
		run = runs.find(r => r.id === picked.value) ?? run;
	}
	store.push({ kind: 'detail', text: formatAgentDetail(run) });
}
