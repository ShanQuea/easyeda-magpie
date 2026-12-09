import type { Key } from 'node:readline';
import process from 'node:process';
import { emitKeypressEvents } from 'node:readline';

export interface MenuItem {
	value: string;
	label: string;
	/** 右边的灰字 */
	hint?: string;
	/** 分组标题，连着同一组的只画一次 */
	group?: string;
	/** 当前选中的，画个圆点 */
	current?: boolean;
	/** 不能选时的原因 */
	disabled?: string;
}

export interface MenuState {
	items: MenuItem[];
	filter: string;
	/** 光标在 visible 里的位置 */
	index: number;
}

export type MenuResult = { kind: 'pick'; value: string } | { kind: 'back' } | { kind: 'cancel' };

export function visible(state: MenuState): MenuItem[] {
	const q = state.filter.toLowerCase();
	return q ? state.items.filter(i => `${i.group ?? ''} ${i.label} ${i.hint ?? ''}`.toLowerCase().includes(q)) : state.items;
}

function step(items: MenuItem[], from: number, dir: 1 | -1): number {
	for (let i = 1; i <= items.length; i++) {
		const at = (from + dir * i + items.length * 2) % items.length;
		if (!items[at]!.disabled)
			return at;
	}
	return from;
}

function firstEnabled(items: MenuItem[], prefer?: number): number {
	if (prefer !== undefined && items[prefer] && !items[prefer]!.disabled)
		return prefer;
	const i = items.findIndex(x => !x.disabled);
	return i < 0 ? 0 : i;
}

export function initMenu(items: MenuItem[]): MenuState {
	const current = items.findIndex(i => i.current && !i.disabled);
	return { items, filter: '', index: firstEnabled(items, current < 0 ? undefined : current) };
}

export function menuKey(state: MenuState, key: Partial<Key> & { sequence?: string }): { state: MenuState; result?: MenuResult } {
	const list = visible(state);
	if (key.ctrl && key.name === 'c')
		return { state, result: { kind: 'cancel' } };
	switch (key.name) {
		case 'up':
			return { state: { ...state, index: step(list, state.index, -1) } };
		case 'down':
		case 'tab':
			return { state: { ...state, index: step(list, state.index, 1) } };
		case 'home':
			return { state: { ...state, index: firstEnabled(list) } };
		case 'end': {
			const last = list.map(i => !i.disabled).lastIndexOf(true);
			return { state: { ...state, index: last < 0 ? 0 : last } };
		}
		case 'return':
		case 'enter': {
			const item = list[state.index];
			return item && !item.disabled ? { state, result: { kind: 'pick', value: item.value } } : { state };
		}
		case 'escape':
			// 有筛选先清筛选，再按才返回
			return state.filter ? { state: { ...state, filter: '', index: firstEnabled(state.items) } } : { state, result: { kind: 'back' } };
		case 'backspace': {
			const next = { ...state, filter: state.filter.slice(0, -1) };
			return { state: { ...next, index: firstEnabled(visible(next)) } };
		}
	}
	const ch = key.sequence;
	if (ch && ch.length === 1 && ch >= ' ' && !key.ctrl && !key.meta) {
		const next = { ...state, filter: state.filter + ch };
		return { state: { ...next, index: firstEnabled(visible(next)) } };
	}
	return { state };
}

const isTty = !!process.stderr.isTTY;
const dim = (t: string) => isTty ? `\x1B[2m${t}\x1B[22m` : t;
const cyan = (t: string) => isTty ? `\x1B[36m${t}\x1B[39m` : t;
const bold = (t: string) => isTty ? `\x1B[1m${t}\x1B[22m` : t;

export function renderMenu(state: MenuState, title: string, rows = 12): string[] {
	const list = visible(state);
	const lines = [bold(title), dim(state.filter ? `筛选：${state.filter}` : '↑↓ 选择 · 回车确定 · Esc 返回 · 打字筛选')];
	if (!list.length) {
		lines.push(dim('  （没有匹配的）'));
		return lines;
	}
	const start = Math.max(0, Math.min(state.index - Math.floor(rows / 2), list.length - rows));
	const end = Math.min(list.length, start + rows);
	let group: string | undefined;
	if (start > 0)
		lines.push(dim(`  ↑ 还有 ${start} 项`));
	for (let i = start; i < end; i++) {
		const item = list[i]!;
		if (item.group && item.group !== group) {
			group = item.group;
			lines.push(dim(`  ${item.group}`));
		}
		const on = i === state.index;
		const mark = item.current ? '●' : ' ';
		const label = `${on ? '❯' : ' '} ${mark} ${item.label}`;
		const tail = item.disabled ? dim(`  ${item.disabled}`) : item.hint ? dim(`  ${item.hint}`) : '';
		lines.push(item.disabled ? dim(label) + tail : (on ? cyan(label) : label) + tail);
	}
	if (end < list.length)
		lines.push(dim(`  ↓ 还有 ${list.length - end} 项`));
	return lines;
}

export interface MenuIo {
	input: NodeJS.ReadStream;
	output: NodeJS.WriteStream;
	/** 不是终端时用：问一行，答编号 */
	ask?: (prompt: string) => Promise<string | undefined>;
}

export async function runMenu(title: string, items: MenuItem[], io: MenuIo = { input: process.stdin, output: process.stderr }): Promise<MenuResult> {
	if (!io.input.isTTY) {
		io.output.write(`${title}\n`);
		items.forEach((item, i) => io.output.write(`  ${i + 1}. ${item.current ? '● ' : ''}${item.label}${item.disabled ? `（${item.disabled}）` : item.hint ? `  ${item.hint}` : ''}\n`));
		const answer = (await io.ask?.('选哪个（编号，空着返回）> '))?.trim();
		const picked = answer ? items[Number(answer) - 1] : undefined;
		return picked && !picked.disabled ? { kind: 'pick', value: picked.value } : { kind: 'back' };
	}
	const input = io.input;
	const saved = input.listeners('keypress') as Array<(...args: unknown[]) => void>;
	const wasRaw = input.isRaw;
	const wasPaused = input.isPaused();
	input.removeAllListeners('keypress');
	emitKeypressEvents(input);
	input.setRawMode(true);
	input.resume();
	let state = initMenu(items);
	let drawn = 0;
	const draw = () => {
		const lines = renderMenu(state, title);
		io.output.write(`${drawn ? `\x1B[${drawn}A\r` : ''}\x1B[J${lines.join('\n')}\n`);
		drawn = lines.length;
	};
	io.output.write('\x1B[?25l');
	draw();
	try {
		return await new Promise<MenuResult>((resolve) => {
			const onKey = (_: string | undefined, key: Key | undefined) => {
				const next = menuKey(state, key ?? {});
				state = next.state;
				if (next.result) {
					input.off('keypress', onKey);
					resolve(next.result);
					return;
				}
				draw();
			};
			input.on('keypress', onKey);
		});
	}
	finally {
		// 收起菜单，只留一行标题
		io.output.write(`\x1B[${drawn}A\r\x1B[J\x1B[?25h`);
		input.setRawMode(wasRaw);
		if (wasPaused)
			input.pause();
		for (const fn of saved)
			input.on('keypress', fn);
	}
}
