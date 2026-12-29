import type { CommunityShelf } from '../shared/types';
import { act, call, state } from './api';
import { h, live, toast } from './dom';

export interface Prefs { big: boolean; setBig: (v: boolean) => void; theme: string; setTheme: (v: string) => void }

export function settingsPage(prefs: Prefs): { node: HTMLElement; update: () => void } {
	const big = h('input', { type: 'checkbox', checked: prefs.big, onchange: () => prefs.setBig(big.checked) });
	const looks = h('div', { class: 'pills' });
	const drawLooks = () => looks.replaceChildren(...[['dark', '深色'], ['light', '浅色'], ['auto', '跟随系统']].map(([v, t]) => h('button', { 'aria-pressed': String(v === prefs.theme), 'onclick': () => {
		prefs.theme = v!;
		prefs.setTheme(v!);
		drawLooks();
	} }, t!)));
	drawLooks();
	const bell = h('input', { type: 'checkbox', checked: Notification.permission === 'granted', disabled: Notification.permission === 'denied', onchange: async () => {
		if (bell.checked)
			bell.checked = await Notification.requestPermission() === 'granted';
	} });
	const eda = h('div', {});
	const drawEda = live(eda, () => state.env, () => {
		const e = state.env;
		return e.eda === 'missing'
			? [h('p', {}, '没找到嘉立创EDA 专业版。画真板子要用它，免费。'), h('div', { class: 'line' }, h('button', { class: 'main', onclick: () => act('site', { name: 'eda' }) }, '去下载'), h('button', { class: 'soft', onclick: () => act('scan') }, '再找一次'))]
			: [h('p', {}, e.eda === 'ok' ? [e.edaVersion, e.edaPath].filter(Boolean).join('，') || '找到了' : '正在找…')];
	});
	const place = h('input', { 'type': 'url', 'aria-label': '积木社区的网址', 'placeholder': 'https://', 'maxlength': 300 });
	void call<CommunityShelf>('communityShelf').then(b => place.value = b.url ?? '', () => {});
	const community = h('form', { class: 'line', onsubmit: async (e: Event) => {
		e.preventDefault();
		if (await act('community', { url: place.value }))
			toast(place.value.trim() ? '连上了' : '用回灵鹊自己的社区');
	} }, place, h('button', { class: 'soft' }, '保存'));
	const row = (label: string, hint: string, ...body: Array<Node | false>) => h('section', {}, h('div', {}, h('h3', {}, label), h('small', {}, hint)), h('div', {}, ...body.filter(x => !!x) as Node[]));
	return { node: h('main', { class: 'page' }, h('div', { class: 'column prefs' }, h('h1', {}, '设置'), row('外观', '首页的架子一直是夜里', looks), row('字号', '看着费劲就放大', h('label', { class: 'switch' }, big, '字大一点')), row('提醒', '画板子要等几分钟，可以先去忙', h('label', { class: 'switch' }, bell, '做好了发通知')), row('嘉立创EDA', '灵鹊在后台用它画图', eda), row('积木社区', '不填就用灵鹊自己的', community), row('作品放在', '每个作品一个文件夹', h('p', {}, state.env.folder)), row('更多', '网络代理这些', h('button', { class: 'soft', onclick: () => act('config') }, '在浏览器里打开'))), h('p', { class: 'column soft' }, `灵鹊 ${state.env.version}`)), update: drawEda };
}
