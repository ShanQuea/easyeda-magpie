import type { BoardView, ViewPart } from '../shared/types';
import { h, s } from './dom';

export interface Flat {
	node: HTMLElement;
	light: (refs: string[], at?: Array<[number, number]>) => void;
	layers: (show: { front: boolean; back: boolean; inner: boolean; names: boolean }) => void;
}

export function flat(board: BoardView, onPick: (part: ViewPart | undefined) => void, grow = false): Flat {
	const [W, H] = board.size;
	const pad = 4;
	const Y = (y: number) => H - y;
	const home = { x: -pad, y: -pad, w: W + pad * 2, h: H + pad * 2 };
	let view = { ...home };
	const svg = s('svg', { 'class': `flat${grow ? ' grow' : ''}`, 'role': 'img', 'aria-label': '板子平面图' });
	const apply = () => svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
	apply();
	svg.append(s('path', { class: 'pcb', d: `M${board.outline.map(([x, y]) => `${x},${Y(y)}`).join('L')}Z` }));
	const lines = (at: number, cls: string) => {
		const by = new Map<number, string>();
		for (const [x1, y1, x2, y2, w, side] of board.tracks) {
			if (side === at)
				by.set(w, `${by.get(w) ?? ''}M${x1},${Y(y1)}L${x2},${Y(y2)}`);
		}
		return s('g', { class: cls }, ...[...by].map(([w, d]) => s('path', { d, 'stroke-width': w, 'pathLength': 1 })));
	};
	const back = lines(1, 'back');
	const inner = lines(2, 'inner');
	const front = lines(0, 'front');
	const vias = s('g', { class: 'vias' }, ...board.vias.map(([x, y, d]) => s('circle', { cx: x, cy: Y(y), r: d / 2 })));
	let moved = false;
	const parts = s('g', { class: 'parts' });
	const nodes = new Map<string, SVGElement>();
	for (const p of board.parts) {
		if (!p.box)
			continue;
		const [x0, y0, x1, y1] = p.box;
		const g = s('g', { 'class': 'part', 'style': `--i:${nodes.size}`, 'tabindex': 0, 'role': 'button', 'aria-label': `${p.name} ${p.ref}` }, s('rect', { class: 'body', x: x0, y: Y(y1), width: x1 - x0, height: y1 - y0, rx: 0.3 }), ...(p.pads ?? []).map(([x, y, w, ph]) => s('rect', { class: 'pad', x: x - w / 2, y: Y(y) - ph / 2, width: w, height: ph })));
		const size = Math.min(2.2, Math.max(0.7, Math.min((x1 - x0) / p.ref.length * 1.5, (y1 - y0) * 0.6)));
		g.append(s('text', { 'class': 'name', 'x': (x0 + x1) / 2, 'y': Y((y0 + y1) / 2) + size * 0.35, 'font-size': size }, p.ref), s('title', {}, `${p.name}：${p.what}`));
		g.addEventListener('click', () => !moved && onPick(p));
		g.addEventListener('keydown', e => (e as KeyboardEvent).key === 'Enter' && onPick(p));
		nodes.set(p.ref, g);
		parts.append(g);
	}
	const marks = s('g', { class: 'marks' });
	const words = s('g', { class: 'words' }, ...(board.words ?? []).map(([text, x, y, w, high]) => {
		const size = Math.min(high, w / Math.max(1, [...text].reduce((n, c) => n + (c > '\u2E80' ? 1 : 0.6), 0)));
		return s('text', { x, 'y': Y(y) + size * 0.36, 'font-size': size }, text);
	}));
	svg.append(back, inner, front, vias, words, parts, marks);

	let drag: { x: number; y: number } | undefined;
	const scale = () => Math.max(view.w / svg.clientWidth, view.h / svg.clientHeight);
	svg.addEventListener('pointerdown', (e) => {
		drag = { x: e.clientX, y: e.clientY };
		moved = false;
	});
	svg.addEventListener('pointermove', (e) => {
		if (!drag || !e.buttons)
			return;
		const k = scale();
		if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 3)
			moved = true;
		if (!moved)
			return;
		view.x -= (e.clientX - drag.x) * k;
		view.y -= (e.clientY - drag.y) * k;
		drag = { x: e.clientX, y: e.clientY };
		apply();
	});
	svg.addEventListener('pointerup', () => (drag = undefined));
	svg.addEventListener('dblclick', () => {
		view = { ...home };
		apply();
	});
	const node = h('div', { class: 'flatwrap' }, svg as unknown as Node);
	node.addEventListener('wheel', (e) => {
		e.preventDefault();
		const f = Math.exp(e.deltaY * 0.0012);
		const w = Math.min(home.w * 2, Math.max(home.w / 14, view.w * f));
		const k = w / view.w;
		const r = svg.getBoundingClientRect();
		const now = scale();
		const px = view.x + view.w / 2 + (e.clientX - r.left - r.width / 2) * now;
		const py = view.y + view.h / 2 + (e.clientY - r.top - r.height / 2) * now;
		view = { x: px - (px - view.x) * k, y: py - (py - view.y) * k, w, h: view.h * k };
		apply();
	}, { passive: false });

	return {
		node,
		light: (refs, at = []) => {
			svg.classList.toggle('pick', refs.length + at.length > 0);
			for (const [ref, g] of nodes)
				g.classList.toggle('lit', refs.includes(ref));
			const boxes = board.parts.filter(p => p.box && refs.includes(p.ref)).map(p => p.box!);
			for (const [x, y] of at)
				boxes.push([x - 1, y - 1, x + 1, y + 1]);
			// 一两个小件才画圈，一整组时描边就够了
			marks.replaceChildren(...(boxes.length > 2 ? [] : boxes).map(([x0, y0, x1, y1]) => s('circle', { cx: (x0 + x1) / 2, cy: Y((y0 + y1) / 2), r: Math.hypot(x1 - x0, y1 - y0) / 2 + 1 })));
			if (!boxes.length)
				return;
			// 挪过去，但留着周围，别只看见一个焊点
			const box = [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))] as const;
			const w = Math.min(home.w, Math.max(box[2] - box[0] + 14, home.w * 0.45, (box[3] - box[1] + 14) * home.w / home.h));
			const hh = w * home.h / home.w;
			view = { x: (box[0] + box[2]) / 2 - w / 2, y: Y((box[1] + box[3]) / 2) - hh / 2, w, h: hh };
			apply();
		},
		layers: (show) => {
			front.style.display = show.front ? '' : 'none';
			back.style.display = show.back ? '' : 'none';
			inner.style.display = show.inner ? '' : 'none';
			svg.classList.toggle('noname', !show.names);
		},
	};
}
