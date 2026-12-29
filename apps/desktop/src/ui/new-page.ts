import type { GiftEffect } from '@jlc-magpie/bricks';
import type { Page } from './nav';
import { act, state } from './api';
import { h, icon, live } from './dom';
import { sendPicture } from './picture';
import { shelfView } from './shelf';

export const EFFECTS: Array<[GiftEffect, string]> = [['breathe', '呼吸'], ['rainbow', '彩虹'], ['candle', '烛光'], ['twinkle', '星光'], ['heartbeat', '心跳'], ['chase', '跑马']];
const IDEAS = [['小夜灯', '天黑自己亮的小夜灯，按一下换颜色'], ['倒计时提醒器', '倒计时提醒器，转旋钮调时间，到点又响又震'], ['桌面温湿度计', '书桌上的温湿度计，太干了亮蓝灯'], ['门口的铃铛', '放在门口的铃铛，按一下就唱歌']];
const GIFTS = [['给妈妈的爱心灯', '给妈妈的爱心灯，写上「妈妈辛苦了」'], ['彩虹猫猫灯', '猫猫灯，彩虹色'], ['生日贺卡', '会唱歌的生日贺卡，写上「生日快乐」']];

export function newPage(go: (page: Page) => void): { node: HTMLElement; update: () => void } {
	const words = h('textarea', { 'rows': 2, 'maxlength': 2000, 'aria-label': '想做什么', 'onkeydown': (e: KeyboardEvent) => {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			void start();
		}
	} });
	const composer = h('div', { class: 'composer' });
	const send = h('button', { class: 'main', onclick: () => start() }, '开始做');
	async function start(): Promise<void> {
		if (!words.value.trim()) {
			words.focus();
			return;
		}
		send.disabled = true;
		composer.classList.add('busy');
		await act('words', { text: words.value });
		send.disabled = false;
		composer.classList.remove('busy');
	}
	const file = h('input', { type: 'file', accept: 'image/png,image/jpeg', hidden: true, onchange: async () => {
		const picked = file.files?.[0];
		file.value = '';
		if (picked && await act('start', { template: 'heart-lamp' }))
			await sendPicture(picked);
	} });
	const ideas = h('p', { class: 'ideas' });
	const notice = h('div', { class: 'notice' });
	const drawNotice = live(notice, () => [state.env.ai, state.env.eda], () => {
		const { ai, eda } = state.env;
		words.placeholder = ai ? '说说它要干什么、长什么样' : '比如：给妈妈的爱心灯，写上「妈妈辛苦了」';
		ideas.replaceChildren('比如', ...(ai ? IDEAS : GIFTS).map(([name, text]) => h('button', { title: text, onclick: () => {
			words.value = text!;
			words.focus();
		} }, name!)));
		return [
			!ai && h('p', {}, '还没接 AI，现在只认得架子上这几种样子。', h('button', { class: 'link', onclick: () => go('ai') }, '接上 AI')),
			eda === 'missing' && h('p', {}, '没找到嘉立创EDA 专业版，能试玩，画不了真板子。', h('button', { class: 'link', onclick: () => go('settings') }, '去处理')),
		];
	});
	composer.append(words, h('div', { class: 'line' }, h('button', { class: 'ghost', onclick: () => file.click() }, icon('picture'), '用我的图片做形状'), file, send));
	const node = h('main', { class: 'page room' }, h('div', { class: 'desk' }, h('h1', {}, '想做一块什么样的板子？'), composer, ideas, notice), shelfView(id => void act('start', { template: id })));
	return { node, update: drawNotice };
}
