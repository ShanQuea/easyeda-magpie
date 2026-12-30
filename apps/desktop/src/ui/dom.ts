type Child = Node | string | false | undefined | null;
type Props = Record<string, unknown>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Array<Child | Child[]>): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === undefined || value === false || value === null)
			continue;
		if (key.startsWith('on') && typeof value === 'function')
			node.addEventListener(key.slice(2), value as EventListener);
		else
			node.setAttribute(key, value === true ? '' : String(value));
	}
	node.append(...children.flat().filter((c): c is Node | string => !!c || c === ''));
	return node;
}

const NS = 'http://www.w3.org/2000/svg';
export function s(tag: string, props: Record<string, string | number | undefined> = {}, ...children: Array<Node | string>): SVGElement {
	const node = document.createElementNS(NS, tag) as SVGElement;
	for (const [key, value] of Object.entries(props)) {
		if (value !== undefined)
			node.setAttribute(key, String(value));
	}
	node.append(...children);
	return node;
}

/** 线条图标，24×24 */
const ICONS: Record<string, string> = {
	back: 'M15 5l-7 7 7 7',
	phone: 'M8 3h8a1 1 0 011 1v16a1 1 0 01-1 1H8a1 1 0 01-1-1V4a1 1 0 011-1zM11 18h2',
	burn: 'M7 7h10v10H7zM10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5',
	undo: 'M9 7L4 12l5 5M4 12h10a6 6 0 016 6',
	gear: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
	lamp: 'M12 3v3M7 14a5 5 0 1110 0zM10 14v1a2 2 0 004 0v-1M18 14v5',
	spin: 'M20 12a8 8 0 11-2.4-5.7M20 4v4h-4',
	camera: 'M4 8h3l2-3h6l2 3h3v11H4zM12 16a3 3 0 100-6 3 3 0 000 6z',
	full: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
	send: 'M5 12h13M13 6l6 6-6 6',
	stop: 'M7 7h10v10H7z',
	check: 'M5 12.5l4.5 4.5L19 7.5',
	cross: 'M6 6l12 12M18 6L6 18',
	folder: 'M3 6h6l2 2h10v11H3z',
	picture: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
	next: 'M9 5l7 7-7 7',
	plus: 'M12 5v14M5 12h14',
	minus: 'M5 12h14',
	up: 'M12 19V6M6 11.5L12 5.5l6 6',
	compose: 'M13 5H6a1 1 0 00-1 1v12a1 1 0 001 1h12a1 1 0 001-1v-7M18.5 3.5l2 2L12 14l-3 1 1-3z',
	file: 'M6 3h8l4 4v14H6zM14 3v4h4',
	bricks: 'M5.5 4.5h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4a1 1 0 011-1zM14.5 4.5h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4a1 1 0 011-1zM5.5 13.5h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4a1 1 0 011-1zM14.5 13.5h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4a1 1 0 011-1z',
	team: 'M9 11a3.2 3.2 0 100-6.4A3.2 3.2 0 009 11zM3.5 19.5a5.5 5.5 0 0111 0M15.5 5a3 3 0 010 5.8M17 14.6a5.2 5.2 0 013.5 4.9',
	drawer: 'M5 4.5h14a1 1 0 011 1v13a1 1 0 01-1 1H5a1 1 0 01-1-1v-13a1 1 0 011-1zM4 12h16M10 8.3h4M10 15.7h4',
	inspect: 'M10.5 17a6.5 6.5 0 100-13 6.5 6.5 0 000 13zM15.5 15.5L20 20M8 10.5l2 2 3.5-3.5',
};
export function icon(name: keyof typeof ICONS | string): SVGElement {
	return s('svg', { 'viewBox': '0 0 24 24', 'class': 'icon', 'fill': 'none', 'stroke': 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, s('path', { d: ICONS[name] ?? '' }));
}

export function live(node: HTMLElement, key: () => unknown, draw: () => Array<Child>): () => void {
	let last: string | undefined;
	return () => {
		const now = JSON.stringify(key()) ?? '';
		if (now === last)
			return;
		last = now;
		node.replaceChildren(...draw().filter((c): c is Node | string => !!c));
	};
}

export function ago(at: number): string {
	const m = Math.round((Date.now() - at) / 60_000);
	return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : m < 43_200 ? `${Math.round(m / 1440)} 天前` : new Date(at).toLocaleDateString('zh-CN');
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string, bad = false): void {
	document.querySelector('.toast')?.remove();
	document.body.append(h('div', { class: `toast${bad ? ' bad' : ''}`, role: 'status' }, text));
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => document.querySelector('.toast')?.remove(), bad ? 6000 : 2600);
}

export function sheet(title: string, ...body: Array<Child | Child[]>): { close: () => void; box: HTMLElement } {
	const back = h('div', { class: 'veil', onclick: (e: MouseEvent) => e.target === back && back.remove() });
	const close = () => back.remove();
	const box = h('div', { 'class': 'sheet', 'role': 'dialog', 'aria-label': title }, h('header', {}, h('h2', {}, title), h('button', { 'class': 'ghost', 'aria-label': '关上', 'onclick': close }, icon('cross'))), ...body);
	back.append(box);
	document.body.append(back);
	return { close, box };
}
