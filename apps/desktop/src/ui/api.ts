import type { AppState } from '../shared/types';
import { toast } from './dom';

const token = new URLSearchParams(location.search).get('t') ?? '';

export const state: AppState = {
	env: { eda: 'checking', ai: false, folder: '', version: '' },
	works: [],
	chat: { items: [], busy: false, auto: true },
};

export async function call<T = unknown>(action: string, data: unknown = {}): Promise<T> {
	const res = await fetch(`/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-magpie-token': token }, body: JSON.stringify(data) });
	const out = await res.json().catch(() => ({})) as T & { error?: string };
	if (!res.ok)
		throw new Error(out.error ?? '没成功，再试一次');
	return out;
}

/** 点按钮用：出错弹一句话，不往外抛 */
export async function act(action: string, data: unknown = {}): Promise<boolean> {
	try {
		await call(action, data);
		return true;
	}
	catch (error) {
		toast(error instanceof Error ? error.message : String(error), true);
		return false;
	}
}

export function listen(onState: () => void, onPoint: (refs: string[]) => void, onLost: (lost: boolean) => void): void {
	const events = new EventSource(`/events?t=${encodeURIComponent(token)}`);
	events.addEventListener('state', (e) => {
		onLost(false);
		const patch = JSON.parse((e as MessageEvent<string>).data) as Record<string, any>;
		if (patch.env)
			state.env = patch.env;
		if (patch.works)
			state.works = patch.works;
		if (patch.chat)
			state.chat = patch.chat;
		if ('work' in patch) {
			const board = state.work && patch.work && state.work.id === patch.work.id ? state.work.board : undefined;
			state.work = patch.work ? { ...patch.work, ...board && { board } } : undefined;
		}
		if ('board' in patch && state.work)
			state.work.board = patch.board ?? undefined;
		onState();
	});
	events.addEventListener('point', e => onPoint(JSON.parse((e as MessageEvent<string>).data) as string[]));
	events.onerror = () => onLost(true);
}
