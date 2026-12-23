import type { WorkState } from '../shared/types';
import { act } from './api';
import { h, toast } from './dom';
import { sheetUrl } from './paper';

const spent = (s: number) => (s < 90 ? `${s} 秒` : `${Math.round(s / 60)} 分钟`);
/** 对话里那句话可能很长，卡上只放一两行 */
const short = (t: string, n: number) => ([...t].length > n ? `${[...t].slice(0, n).join('')}…` : t);

function picture(w: WorkState): Promise<string> {
	const page = (w.sheets?.length ?? 1) - 1;
	return w.board?.photo ? Promise.resolve(w.board.photo) : sheetUrl(`${w.id}/${page}/${w.sheets?.[page]?.at}/tight`, 'sheet', { index: page, tight: true });
}

export function workCard(w: WorkState, on: { say: (text: string) => void; share: () => void }): HTMLElement[] {
	const c = w.card!;
	const board = c.milestone === 'board';
	const img = h('img', { alt: board ? '板子' : '原理图', class: w.board?.photo ? '' : 'paperlike' });
	void picture(w).then(u => (img.src = u), () => img.remove());
	const name = h('input', { 'type': 'text', 'aria-label': '你的名字', 'placeholder': '署上你的名字', 'maxlength': 16, 'value': c.author ?? '' });
	const stamp = h('input', { type: 'checkbox', checked: c.stamp });
	const sign = () => act('sign', { name: name.value, stamp: stamp.checked });
	name.addEventListener('change', () => void sign());
	stamp.addEventListener('change', () => void sign());
	const facts = [c.parts && `${c.parts} 个零件`, c.blocks.length && `${c.blocks.length} 块电路`, board && w.board && `${w.board.size.map(n => n.toFixed(0)).join(' × ')} 毫米`, c.seconds && `画了 ${spent(c.seconds)}`].filter(Boolean).join('，');
	return [h('article', {}, h('div', { class: 'shot' }, img), h('div', { class: 'words' }, h('h1', {}, w.name), h('blockquote', {}, short(c.idea, 60)), h('div', { class: 'sign' }, h('span', {}, '出主意的人'), name), h('p', { class: 'soft' }, `${facts}。${board ? '这是一块能拿去工厂做的真板子。' : '这是一张用真零件画的电路图，还差一步就是板子。'}`), h('div', { class: 'line' }, !board && h('button', { class: 'main', onclick: () => on.say('原理图没问题，接着做成真板子') }, '接着做成真板子'), h('button', { class: board ? 'main' : 'soft', onclick: () => void poster(w, name.value.trim()) }, '存成海报'), w.play && h('button', { class: 'soft', onclick: on.share }, '拿给朋友玩')), h('label', { class: 'switch' }, stamp, board ? '下次画板子时把我的名字印上去' : '做板子时把我的名字印上去'))), c.blocks.length ? h('section', {}, h('h2', {}, '它是这样工作的'), h('ol', {}, c.blocks.map(b => h('li', {}, h('b', {}, b.name), h('span', {}, b.what))))) : h('i')];
}

function lines(c: CanvasRenderingContext2D, text: string | string[], width: number, most: number): string[] {
	const out = [''];
	for (const ch of text) {
		if (c.measureText(out.at(-1)! + ch).width > width) {
			if (out.length === most) {
				out[most - 1] = `${out[most - 1]!.slice(0, -1)}…`;
				break;
			}
			out.push(ch.replace(/^ {2}· {2}/, ''));
			continue;
		}
		out[out.length - 1] += ch;
	}
	return out;
}

export async function poster(w: WorkState, author: string): Promise<void> {
	const info = w.card!;
	const [W, H, M] = [1200, 1600, 80];
	const canvas = h('canvas', { width: W, height: H });
	const c = canvas.getContext('2d')!;
	const font = (size: number, weight = 400) => (c.font = `${weight} ${size}px "Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif`);
	try {
		const img = new Image();
		img.src = await picture(w);
		await img.decode();
		const dark = !!w.board?.photo;
		c.fillStyle = '#fff';
		c.fillRect(0, 0, W, H);
		c.fillStyle = dark ? '#13161b' : '#f1f1f4';
		c.fillRect(0, 0, W, 900);
		const k = Math.min((W - M) / img.naturalWidth, 820 / img.naturalHeight);
		const [iw, ih] = [img.naturalWidth * k, img.naturalHeight * k];
		if (!dark) {
			c.fillStyle = '#fff';
			c.fillRect((W - iw) / 2, (900 - ih) / 2, iw, ih);
		}
		c.drawImage(img, (W - iw) / 2, (900 - ih) / 2, iw, ih);
		let y = 1010;
		c.fillStyle = '#1d1d1f';
		font(68, 700);
		for (const l of lines(c, w.name, W - M * 2, 1))
			c.fillText(l, M, y);
		y += 70;
		c.fillStyle = '#68686e';
		font(32);
		for (const l of lines(c, info.idea, W - M * 2, 2)) {
			c.fillText(l, M, y);
			y += 48;
		}
		y += 24;
		c.fillStyle = '#1d1d1f';
		font(30, 600);
		for (const l of lines(c, info.blocks.map((b, i) => (i ? `  ·  ${b.name}` : b.name)), W - M * 2, 3)) {
			c.fillText(l, M, y);
			y += 46;
		}
		font(40, 700);
		c.fillText(author ? `${author} 的作品` : '我的作品', M, H - 90);
		c.textAlign = 'right';
		c.fillStyle = '#68686e';
		font(26);
		c.fillText(`${info.parts ? `${info.parts} 个零件 · ` : ''}和灵鹊一起做的`, W - M, H - 90);
		h('a', { href: canvas.toDataURL('image/png'), download: `${w.name}.png` }).click();
		toast('海报存到「下载」里了');
	}
	catch {
		toast('海报没存成，再试一次', true);
	}
}
