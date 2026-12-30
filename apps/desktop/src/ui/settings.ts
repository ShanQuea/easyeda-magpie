import type { CommunityShelf, ProxyView } from '../shared/types';
import { act, call, state } from './api';
import { h, live, toast } from './dom';
import { extensionList } from './extensions';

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
	const net = h('div', { class: 'stack' });
	let proxy: ProxyView | undefined;
	const drawNet = () => {
		if (!proxy)
			return;
		const { mode, system, open } = proxy;
		const url = h('input', { 'type': 'text', 'aria-label': '代理地址', 'placeholder': '127.0.0.1:7897，只写端口也行', 'maxlength': 300, 'spellcheck': 'false', 'value': proxy.url });
		const save = async (next: ProxyView['mode'], address?: string) => {
			try {
				const out = await call<{ ok: boolean; latency: number; error?: string }>('proxySave', { mode: next, url: address });
				toast(out.ok ? `存好了，网络通，${(out.latency / 1000).toFixed(1)} 秒` : `存好了，但是连不上：${out.error ?? '没有回应'}`, !out.ok);
				proxy = await call<ProxyView>('proxy');
				drawNet();
			}
			catch (error) {
				toast(error instanceof Error ? error.message : String(error), true);
			}
		};
		const pick = (next: ProxyView['mode'], name: string) => h('button', { 'aria-pressed': String(next === mode), 'onclick': () => {
			if (next !== 'manual' || proxy!.url)
				return void save(next);
			proxy = { ...proxy!, mode: next };
			drawNet();
		} }, name);
		net.replaceChildren(h('div', { class: 'pills' }, pick('system', '跟随系统'), pick('manual', '自己填'), pick('off', '不用')), ...mode === 'system'
			? [h('p', { class: 'soft' }, system ? `系统现在用的是 ${system}` : '系统里没有开代理')]
			: mode === 'manual'
				? [h('form', { class: 'line', onsubmit: (e: Event) => {
						e.preventDefault();
						url.value.trim() ? void save('manual', url.value) : url.focus();
					} }, url, h('button', { class: 'soft' }, '保存')), ...open.filter(o => o.url !== proxy!.url).map(o => h('button', { class: 'link', onclick: () => save('manual', o.url) }, `用本机的 ${o.client}（${o.url}）`))]
				: []);
	};
	void call<ProxyView>('proxy').then((p) => {
		proxy = p;
		drawNet();
	}, () => {});
	const row = (label: string, hint: string, ...body: Array<Node | false>) => h('section', {}, h('div', {}, h('h3', {}, label), h('small', {}, hint)), h('div', {}, ...body.filter(x => !!x) as Node[]));
	return { node: h('main', { class: 'page' }, h('div', { class: 'column prefs' }, h('h1', {}, '设置'), row('外观', '首页的架子一直是夜里', looks), row('字号', '看着费劲就放大', h('label', { class: 'switch' }, big, '字大一点')), row('提醒', '画板子要等几分钟，可以先去忙', h('label', { class: 'switch' }, bell, '做好了发通知')), row('嘉立创EDA', '灵鹊在后台用它画图', eda), row('网络代理', '连不上 AI 或 GitHub 时看这里', net), row('扩展', '画板不用装。想在电脑上试玩、烧录这几家的板子才用得上，用到时会先问你', extensionList()), row('积木社区', '不填就用灵鹊自己的', community), row('作品放在', '每个作品一个文件夹', h('p', {}, state.env.folder)), row('更多', '更细的设置', h('button', { class: 'soft', onclick: () => act('config') }, '在浏览器里打开'))), h('p', { class: 'column soft' }, `灵鹊 ${state.env.version}`)), update: drawEda };
}
