export type PermissionChoice = 'allow' | 'always' | 'deny';

export interface PermissionState {
	index: number;
	/** 选了「否」以后在填说明 */
	editing: boolean;
	note: string;
	/** 敏感改动不给「不再问」 */
	sensitive: boolean;
}

export interface PermissionKey {
	input?: string;
	upArrow?: boolean;
	downArrow?: boolean;
	return?: boolean;
	escape?: boolean;
	backspace?: boolean;
	delete?: boolean;
	ctrl?: boolean;
	tab?: boolean;
}

export interface PermissionResult { choice: PermissionChoice; note?: string }

export function permissionOptions(sensitive: boolean): Array<{ choice: PermissionChoice; label: string }> {
	return [
		{ choice: 'allow', label: '是' },
		...sensitive ? [] : [{ choice: 'always' as const, label: '是，本次会话同类改动都不再问' }],
		{ choice: 'deny', label: '否（可以补充说明，会告诉 AI）' },
	];
}

export function initPermission(sensitive = false): PermissionState {
	return { index: 0, editing: false, note: '', sensitive };
}

export function permissionKey(state: PermissionState, key: PermissionKey): { state: PermissionState; result?: PermissionResult } {
	const options = permissionOptions(state.sensitive);
	if (state.editing) {
		if (key.return)
			return { state, result: { choice: 'deny', ...state.note.trim() && { note: state.note.trim() } } };
		if (key.escape)
			return { state: { ...state, editing: false, note: '' } };
		if (key.backspace || key.delete)
			return { state: { ...state, note: [...state.note].slice(0, -1).join('') } };
		if (key.input && !key.ctrl)
			return { state: { ...state, note: state.note + key.input.replace(/[\r\n]+/g, ' ') } };
		return { state };
	}
	if (key.escape || (key.ctrl && key.input === 'c'))
		return { state, result: { choice: 'deny' } };
	if (key.upArrow)
		return { state: { ...state, index: (state.index + options.length - 1) % options.length } };
	if (key.downArrow || key.tab)
		return { state: { ...state, index: (state.index + 1) % options.length } };
	const pick = (i: number) => {
		const option = options[i]!;
		if (option.choice === 'deny')
			return { state: { ...state, index: i, editing: true } };
		return { state: { ...state, index: i }, result: { choice: option.choice } };
	};
	if (key.return)
		return pick(state.index);
	const n = Number(key.input);
	if (Number.isInteger(n) && n >= 1 && n <= options.length)
		return pick(n - 1);
	if (key.input === 'y')
		return pick(0);
	if (key.input === 'n')
		return pick(options.length - 1);
	return { state };
}
