import type { Page } from './nav';
import { aiPage } from './ai';
import { act, listen, state } from './api';
import { h } from './dom';
import { bricksPage, reviewPage, worksPage } from './lists';
import { enter } from './motion';
import { nav } from './nav';
import { newPage } from './new-page';
import { partsPage } from './parts';
import { settingsPage } from './settings';
import { studio } from './studio';

const root = document.getElementById('app')!;
const store = {
	get: (k: string) => localStorage.getItem(`magpie.${k}`),
	set: (k: string, v: string) => localStorage.setItem(`magpie.${k}`, v),
};
type Theme = 'auto' | 'light' | 'dark';
let theme = (store.get('theme') ?? 'dark') as Theme;
let big = store.get('big') === '1';
const system = window.matchMedia('(prefers-color-scheme: dark)');
function dress(): void {
	const dark = theme === 'auto' ? system.matches : theme === 'dark';
	document.documentElement.dataset.theme = dark ? 'dark' : 'light';
	document.documentElement.classList.toggle('big', big);
}
system.addEventListener('change', dress);
dress();
function prefs() {
	return settingsPage({ big, setBig: (v) => {
		big = v;
		store.set('big', v ? '1' : '0');
		dress();
	}, theme, setTheme: (v) => {
		theme = v as Theme;
		store.set('theme', v);
		dress();
	} });
}

let page: Page = 'new';
function go(next: Page) {
	page = next;
	if (state.work)
		void act('home');
	else
		draw();
}
const side = nav({ page: () => page, go });
const PAGES = { new: () => newPage(go), bricks: bricksPage, parts: partsPage, works: () => worksPage(() => go('new')), review: reviewPage, ai: aiPage, settings: prefs };
const lost = h('div', { class: 'lost', hidden: true }, '灵鹊的后台停了，关掉窗口重新打开就好。');

let screen: { id: string; node: HTMLElement; update: () => void; point?: (refs: string[]) => void } | undefined;
function draw(): void {
	const id = state.work?.id ?? page;
	if (screen?.id !== id) {
		screen = { id, ...state.work ? studio(id) : PAGES[page]() };
		document.body.dataset.screen = state.work ? 'studio' : 'page';
		root.replaceChildren(side.node, screen.node, lost);
		enter(screen.node);
	}
	document.title = state.work ? `${state.work.name} · 灵鹊` : '灵鹊';
	side.update();
	screen.update();
}
listen(draw, refs => screen?.point?.(refs), v => (lost.hidden = !v));
