import type { BurnLook } from '../shared/types';
import { act, call, state } from './api';
import { h, sheet } from './dom';
import { size } from './extensions';

export function burnSheet(): () => void {
	const body = h('div', { class: 'burn' });
	const { box, close } = sheet('烧进板子', body);
	let look: BurnLook | undefined;
	let failed: string | undefined;
	let picked = 0;
	let shown = '';

	const find = async () => {
		look = failed = undefined;
		await act('burnClear');
		draw(true);
		try {
			look = await call<BurnLook>('burnLook');
			picked = 0;
		}
		catch (error) {
			failed = error instanceof Error ? error.message : String(error);
		}
		draw(true);
	};
	const start = () => {
		const one = look?.found[picked];
		if (one)
			void act('burn', { label: one.label });
	};
	const again = () => h('button', { class: 'soft', onclick: () => void find() }, '再找一次');

	function draw(force = false): void {
		if (!box.isConnected)
			return;
		const now = state.work?.burn;
		const key = JSON.stringify([now, look, failed, picked]);
		if (!force && key === shown)
			return;
		shown = key;
		if (now?.done) {
			body.replaceChildren(
				h('p', {}, h('b', {}, '烧好了，板子已经在跑。'), now.done.notes.length ? ` 顺便${now.done.notes.join('、')}。` : ''),
				...now.done.said ? [h('p', { class: 'soft' }, '它刚才在串口里说：'), h('pre', {}, now.done.said)] : [],
				h('div', { class: 'line' }, h('button', { class: 'main', onclick: () => {
					void act('burnClear');
					close();
				} }, '好'), h('button', { class: 'soft', onclick: () => void find() }, '再烧一块')),
			);
			return;
		}
		if (now?.failed) {
			body.replaceChildren(h('p', {}, h('b', {}, '没烧进去')), h('p', {}, now.failed), h('div', { class: 'line' }, h('button', { class: 'main', onclick: () => void find() }, '再试一次')));
			return;
		}
		if (now) {
			const bar = body.querySelector<HTMLElement>('.bar i');
			const what = body.querySelector<HTMLElement>('.what');
			if (bar && what) {
				what.textContent = now.what;
				bar.style.width = `${Math.round((now.part ?? 0) * 100)}%`;
				return;
			}
			body.replaceChildren(h('p', { 'class': 'what', 'aria-live': 'polite' }, now.what), h('div', { class: 'bar' }, h('i', { style: `width:${Math.round((now.part ?? 0) * 100)}%` })), h('p', { class: 'soft' }, '写完之前别拔线。'));
			return;
		}
		if (failed) {
			body.replaceChildren(h('p', {}, failed));
			return;
		}
		if (!look) {
			body.replaceChildren(h('p', { class: 'soft' }, '正在找插着的板子…'));
			return;
		}
		const one = look.found[picked];
		body.replaceChildren(
			h('p', {}, `把试玩里这份程序，写进你手上的真板子。这块板子的主控是 ${look.chip}。`),
			...one
				? [
						look.found.length > 1
							? h('div', { 'class': 'pills', 'role': 'group', 'aria-label': '烧哪一个' }, look.found.map((f, i) => h('button', { 'aria-pressed': String(i === picked), 'onclick': () => {
									picked = i;
									draw();
								} }, f.label)))
							: h('p', {}, '找到了：', h('b', {}, one.label)),
						h('ul', {}, [...one.lines, ...look.install ? [`要先装「${look.install.label} 扩展」：下载约 ${size(look.install.download)}，占 ${size(look.install.disk)}，只装一次`] : []].map(t => h('li', {}, t))),
						h('div', { class: 'line' }, h('button', { class: 'main', onclick: start }, look.install ? '装上并开始烧' : '开始烧'), again()),
					]
				: [h('p', {}, h('b', {}, '没找到能烧的板子。'), ` ${look.hint}。`), h('div', { class: 'line' }, again())],
		);
	}
	if (state.work?.burn && !state.work.burn.done && !state.work.burn.failed)
		draw(true);
	else
		void find();
	return () => draw();
}
