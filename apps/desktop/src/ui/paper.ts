import { call } from './api';
import { h } from './dom';

const cache = new Map<string, Promise<string>>();
const covers = new Map<string, Promise<{ url: string; photo: boolean }>>();
export function sheetUrl(key: string, action: 'sheet' | 'brickSheet', data: unknown): Promise<string> {
	let url = cache.get(key);
	if (!url) {
		url = call<{ svg: string }>(action, data).then(r => URL.createObjectURL(new Blob([r.svg], { type: 'image/svg+xml' })));
		cache.set(key, url);
		url.catch(() => cache.delete(key));
	}
	return url;
}

export function coverUrl(id: string, version: number): Promise<{ url: string; photo: boolean }> {
	const got = covers.get(`${id}/${version}`) ?? call<{ photo?: string; svg?: string }>('cover', { id }).then((r) => {
		if (!r.photo && !r.svg)
			throw new Error('还没有图');
		return { url: r.photo ?? URL.createObjectURL(new Blob([r.svg!], { type: 'image/svg+xml' })), photo: !!r.photo };
	});
	covers.set(`${id}/${version}`, got);
	got.catch(() => covers.delete(`${id}/${version}`));
	return got;
}

type Box = [x: number, y: number, w: number, h: number];
export interface Paper {
	node: HTMLElement;
	zoom: (by: number) => void;
	fit: () => void;
	/** 换一张新的，缩放位置不动 */
	load: (url: Promise<string>) => void;
	/** 凑近看图上的一块（按比例给），框一下 */
	focus: (box: Box) => void;
}

export function paper(url: Promise<string>, label: string): Paper {
	const img = h('img', { alt: label, draggable: 'false' });
	const mark = h('div', { class: 'mark', hidden: true });
	const leaf = h('div', { class: 'leaf' }, img, mark);
	const node = h('div', { class: 'paper', tabindex: 0 }, leaf);
	let [scale, x, y] = [1, 0, 0];
	const put = () => (leaf.style.transform = `translate(${x}px, ${y}px) scale(${scale})`);
	const zoomAt = (by: number, px: number, py: number) => {
		const next = Math.min(12, Math.max(1, scale * by));
		x = px - (px - x) * next / scale;
		y = py - (py - y) * next / scale;
		scale = next;
		if (scale === 1)
			[x, y] = [0, 0];
		put();
	};
	node.addEventListener('wheel', (e) => {
		e.preventDefault();
		leaf.classList.remove('glide');
		const r = node.getBoundingClientRect();
		zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
	}, { passive: false });
	node.addEventListener('pointerdown', e => node.setPointerCapture(e.pointerId));
	node.addEventListener('pointermove', (e) => {
		if (!e.buttons || scale === 1)
			return;
		leaf.classList.remove('glide');
		x += e.movementX;
		y += e.movementY;
		put();
	});
	const fit = () => {
		leaf.classList.add('glide');
		mark.hidden = true;
		[scale, x, y] = [1, 0, 0];
		put();
	};
	const load = (next: Promise<string>) => void next.then(u => (img.src = u), () => !img.src && node.replaceChildren(h('p', { class: 'soft' }, '还没有原理图')));
	let wanted: Box | undefined;
	const focus = (box: Box) => {
		wanted = box;
		const [W, H, pad] = [node.clientWidth, node.clientHeight, 16];
		if (!img.naturalWidth || !W)
			return;
		wanted = undefined;
		const k = Math.min((W - pad * 2) / img.naturalWidth, (H - pad * 2) / img.naturalHeight);
		const [w, t] = [img.naturalWidth * k, img.naturalHeight * k];
		const [bx, by, bw, bh] = [(W - w) / 2 + box[0] * w, (H - t) / 2 + box[1] * t, box[2] * w, box[3] * t];
		scale = Math.min(4, Math.max(1, Math.min(W * 0.72 / bw, H * 0.66 / bh)));
		x = W / 2 - (bx + bw / 2) * scale;
		y = H / 2 - (by + bh / 2) * scale;
		leaf.classList.add('glide');
		put();
		mark.setAttribute('style', `left:${bx}px;top:${by}px;width:${bw}px;height:${bh}px`);
		// 藏一下再出来，闪动才会重播
		mark.hidden = true;
		void mark.offsetWidth;
		mark.hidden = false;
	};
	img.addEventListener('load', () => wanted && focus(wanted));
	node.addEventListener('dblclick', fit);
	load(url);
	return { node, fit, load, focus, zoom: by => zoomAt(by, node.clientWidth / 2, node.clientHeight / 2) };
}
