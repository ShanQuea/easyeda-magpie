import type { GiftChoice } from '../shared/types';
import { act, state } from './api';
import { bird } from './bird';
import { h, icon, live } from './dom';
import { glider } from './motion';

export type Page = 'new' | 'works' | 'bricks' | 'parts' | 'review' | 'ai' | 'settings';
const PAGES: Array<[Page, string, string]> = [['new', '新建', 'compose'], ['works', '作品', 'folder'], ['bricks', '积木库', 'bricks'], ['parts', '我的料', 'drawer'], ['review', '检查板子', 'inspect']];

export const ledOf = (g?: GiftChoice) => (!g ? undefined : g.effect === 'rainbow' ? 'conic-gradient(#ff5b5b, #ffd34d, #4be08a, #4db8ff, #b06bff, #ff5b5b)' : g.effect === 'candle' ? '#ff9a3c' : `rgb(${g.color.join(' ')})`);

export function nav(options: { page: () => Page; go: (page: Page) => void }): { node: HTMLElement; update: () => void } {
	const main = h('div', { class: 'items' });
	const recent = h('div', { class: 'recent' });
	const foot = h('div', { class: 'items foot' });
	const item = (id: Page, label: string, glyph: string, under?: string, bad = false) => h('button', { 'title': under ? `${label}：${under}` : label, 'aria-label': label, 'aria-current': !state.work && options.page() === id ? 'page' : undefined, 'onclick': () => options.go(id) }, icon(glyph), h('span', {}, label, under && h('small', { class: bad ? 'off' : '' }, under)));
	const draws = [
		live(main, () => [options.page(), !!state.work], () => PAGES.map(([id, label, glyph]) => item(id, label, glyph))),
		live(recent, () => state.works.slice(0, 12).map(w => [w.id, w.name, ledOf(w.gift), state.work?.id === w.id]), () => (state.works.length ? [h('h2', {}, '最近'), ...state.works.slice(0, 12).map(w => h('button', { 'title': w.name, 'aria-current': state.work?.id === w.id ? 'page' : undefined, 'onclick': () => act('open', { id: w.id }) }, h('i', { class: 'led', style: w.gift && `--c:${ledOf(w.gift)}` }), h('span', {}, w.name)))] : [])),
		live(foot, () => [options.page(), !!state.work, state.env], () => {
			const { ai, aiName, eda, edaVersion } = state.env;
			return [item('ai', 'AI', 'team', ai ? aiName || '接好了' : '还没接', !ai), item('settings', '设置', 'gear', eda === 'ok' ? `嘉立创EDA ${edaVersion ?? '找到了'}` : eda === 'missing' ? '没找到嘉立创EDA' : '正在找嘉立创EDA', eda === 'missing')];
		}),
	];
	const node = h('nav', { 'class': 'nav', 'aria-label': '主菜单' }, h('div', { class: 'brand' }, bird() as unknown as Node, h('b', {}, '灵鹊')), main, recent, foot);
	const glide = glider(node);
	return { node, update: () => {
		draws.forEach(draw => draw());
		glide();
		node.classList.toggle('busy', state.chat.busy || !!state.work?.working);
	} };
}
