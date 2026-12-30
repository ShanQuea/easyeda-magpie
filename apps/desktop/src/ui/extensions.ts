import type { BuildTools } from '../shared/types';
import { act, call, state } from './api';
import { h, toast } from './dom';

export const size = (mb: number): string => (mb < 1000 ? `${mb} MB` : `${(mb / 1024).toFixed(1)} GB`);

const look = () => call<BuildTools>('tools').catch(() => undefined);

/** 设置里的那一栏 */
export function extensionList(): HTMLElement {
	const box = h('div', { class: 'stack extensions' }, h('p', { class: 'soft' }, '正在看装了哪些…'));
	const draw = async (): Promise<void> => {
		const view = await look();
		if (!view)
			return;
		const { list, installing, failed } = view;
		const go = async (action: string, core: string) => {
			await act(action, { core });
			void draw();
		};
		box.replaceChildren(...list.map((t) => {
			const busy = installing?.core === t.core;
			const drop = h('button', { class: 'soft', onclick: () => {
				if (drop.dataset.sure)
					return void go('toolsRemove', t.core);
				drop.dataset.sure = '1';
				drop.textContent = `再点一次，腾出 ${size(t.disk)}`;
			} }, '卸载');
			return h('div', { class: 'line' }, h('p', {}, h('b', {}, `${t.label} 扩展`), h('small', {}, busy ? installing.what : t.ready ? t.own ? '装好了' : '用的是你电脑上的 Arduino IDE' : `下载约 ${size(t.download)}，占 ${size(t.disk)}`)), !installing && !t.ready && h('button', { class: 'soft', onclick: () => void go('toolsInstall', t.core) }, '安装'), !installing && t.own && drop);
		}), ...failed ? [h('p', { class: 'soft' }, `没成功：${failed}`)] : []);
		if (installing && box.isConnected)
			setTimeout(() => void draw(), 1000);
	};
	void draw();
	return box;
}

export function needBar(): { node: HTMLElement; update: () => void } {
	const node = h('div', { class: 'needbar', hidden: true });
	let shown: string | undefined;
	let later: string | undefined;
	let busy = false;

	async function draw(): Promise<void> {
		const { play } = state.work ?? {};
		if (busy)
			return;
		const t = play?.needs && play.url !== later ? (await look())?.list.find(t => t.core === play.needs) : undefined;
		if (busy || state.work?.play?.url !== play?.url)
			return;
		node.hidden = !t;
		if (!t)
			return;
		node.replaceChildren(
			h('p', {}, h('b', {}, t.ready ? '程序写好了，编译一下就能玩' : `程序写好了，装上「${t.label} 扩展」就能在这里试玩`), !t.ready && h('small', {}, `下载约 ${size(t.download)}，占 ${size(t.disk)}，只装一次。不装也不影响画板和下单`)),
			h('div', { class: 'line' }, h('button', { class: 'main', onclick: () => void start(t.label, t.ready) }, t.ready ? '编译，开始试玩' : '装上，接着试玩'), h('button', { class: 'soft', onclick: () => {
				later = play!.url;
				node.hidden = true;
			} }, '先不用')),
		);
	}
	async function start(label: string, ready: boolean): Promise<void> {
		busy = true;
		const what = h('p', { 'aria-live': 'polite' }, '准备…');
		node.replaceChildren(what);
		const follow = setInterval(async () => {
			const now = (await look())?.installing;
			if (busy)
				what.textContent = now?.what ?? '编译程序';
		}, 1000);
		const ok = await act('playBuild');
		clearInterval(follow);
		busy = false;
		if (ok && !state.work?.play?.needs)
			toast(ready ? '编译好了，可以玩了' : `「${label} 扩展」装好了，可以玩了`);
		void draw();
	}
	return { node, update: () => {
		const now = `${state.work?.id}/${state.work?.play?.url}/${state.work?.play?.needs}`;
		if (now === shown)
			return;
		shown = now;
		void draw();
	} };
}
