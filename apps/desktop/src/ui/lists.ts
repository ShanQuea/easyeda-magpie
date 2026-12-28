// 作品、积木库、检查板子
import type { Brick, BrickCategory } from '@jlc-magpie/bricks';
import type { BrickShelf, WorkSummary } from '../shared/types';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { act, call, state } from './api';
import { ago, h, icon, live, toast } from './dom';
import { lamp } from './lamp';
import { coverUrl, paper, sheetUrl } from './paper';
import { photoOf } from './shelf';

interface Page { node: HTMLElement; update: () => void }
const STEP = { look: '选样子', play: '试玩', draw: '画板', check: '检查', order: '可以下单' };

function cover(w: WorkSummary): HTMLElement {
	if (!w.cover) {
		const photo = w.gift && photoOf(w.gift);
		return h('span', { class: `pic${w.gift ? ' lamp' : ''}` }, photo ? h('img', { class: 'full', src: photo, alt: '' }) : w.gift ? lamp(w.gift, 260, 180) : icon('bricks'));
	}
	const img = h('img', { alt: '' });
	const box = h('span', { class: 'pic' }, img);
	void coverUrl(w.id, w.cover).then((c) => {
		img.src = c.url;
		box.classList.add(c.photo ? 'night' : 'sheetlike');
	}, () => box.replaceChildren(icon('bricks')));
	return box;
}

export function workTile(w: WorkSummary, hide = false): HTMLElement {
	return h('div', { class: 'tile' }, h('button', { onclick: () => act('open', { id: w.id }) }, cover(w), h('b', {}, w.name), h('small', {}, `${w.real ? '真板子' : STEP[w.step]}，${ago(w.updated)}`)), hide && h('button', { 'class': 'ghost', 'title': '从列表里拿掉（文件还在）', 'aria-label': `从列表里拿掉 ${w.name}`, 'onclick': () => act('hide', { id: w.id }) }, icon('cross')));
}

export function worksPage(create: () => void): Page {
	const find = h('input', { 'type': 'search', 'aria-label': '搜作品', 'placeholder': '搜索', 'maxlength': 60 });
	const grid = h('div', { class: 'gallery' });
	const draw = live(grid, () => [find.value, state.works], () => {
		const found = state.works.filter(w => w.name.toLowerCase().includes(find.value.trim().toLowerCase()));
		return found.length ? found.map(w => workTile(w, true)) : [h('p', { class: 'soft' }, state.works.length ? '没有这个名字的作品。' : '还没有作品。', !state.works.length && h('button', { class: 'link', onclick: create }, '新建一个'))];
	});
	find.addEventListener('input', draw);
	return { node: h('main', { class: 'page' }, h('div', { class: 'column' }, h('header', {}, h('h1', {}, '作品'), find), grid)), update: draw };
}

const KINDS: Array<[BrickCategory, string]> = [['power', '供电'], ['mcu', '主控'], ['light', '灯光'], ['display', '显示'], ['sensor', '传感器'], ['input', '按键旋钮'], ['sound', '声音'], ['motor', '震动'], ['interface', '接口转换'], ['connector', '接插件']];
const STATUS = { 'official': '官方做过实板', 'board-verified': '至少两个人做出来过', 'community': '自动检查都过了，还没人报告做成实板', 'draft': '还没查完' };
const library = builtinLibrary();
let looking = library.all().find(b => b.category === 'power')!.id;
let shelf: BrickShelf = { mine: [] };

export function bricksPage(): Page {
	const find = h('input', { 'type': 'search', 'aria-label': '搜积木', 'placeholder': '搜索', 'maxlength': 60 });
	const list = h('div', { class: 'source' });
	const detail = h('div', { class: 'detail' });
	const short = (name: string) => name.replace(/（[^）]*）/, '');
	const row = (key: string, name: string) => h('button', { 'aria-current': key === looking ? 'true' : undefined, 'onclick': () => {
		looking = key;
		update();
	}, 'title': name }, short(name));
	const refresh = () => void call<BrickShelf>('brickShelf').then((s) => {
		shelf = s;
		update();
	}, () => {});
	/** 做完一件事刷新一遍 */
	const run = async (action: string, data: unknown, done: string) => {
		if (!await act(action, data))
			return;
		toast(done);
		refresh();
	};
	const drawList = live(list, () => [find.value, looking, shelf], () => {
		const words = find.value.trim().toLowerCase();
		const fits = (...texts: string[]) => !words || texts.join(' ').toLowerCase().includes(words);
		const own = shelf.mine.filter(m => fits(m.brick.id, m.brick.name.zh, m.brick.summary.zh));
		const others = (shelf.community ?? []).filter(b => !shelf.mine.some(m => m.brick.id === b.id) && fits(b.id, b.name.zh, b.summary.zh, ...b.tags ?? []));
		const found = library.find({ text: find.value });
		return [
			...own.length ? [h('h2', {}, '我的'), ...own.map(m => row(`mine ${m.brick.id}`, m.brick.name.zh))] : [],
			...others.length ? [h('h2', {}, '社区'), ...others.map(b => row(`shared ${b.id}`, b.name.zh))] : [],
			...KINDS.flatMap(([kind, name]) => {
				const some = found.filter(b => b.category === kind);
				return some.length ? [h('h2', {}, name), ...some.map(b => row(b.id, b.name.zh))] : [];
			}),
			!own.length && !others.length && !found.length && h('p', { class: 'soft' }, '没有对得上的积木。'),
			!!shelf.trouble && h('p', { class: 'soft' }, `社区连不上：${shelf.trouble}`),
		];
	});
	const parts = (b: Brick) => [h('h2', {}, '用到的零件'), h('table', {}, b.parts.map(p => h('tr', {}, h('td', {}, p.role.zh), h('td', {}, p.value ?? ''), h('td', {}, p.lcsc))))];
	const notes = (b: Brick) => b.notes?.length ? [h('h2', {}, '用的时候注意'), h('ul', { class: 'how' }, b.notes.map(n => h('li', {}, n.zh)))] : [];
	const ownDetail = (id: string): Array<Node | false> => {
		const m = shelf.mine.find(x => x.brick.id === id)!;
		const b = m.brick;
		const share = h('button', { class: 'soft', disabled: true, onclick: () => run('brickShare', { id, consent: true }, '交上去了，维护的人看过就上架') }, '分享到社区');
		const agree = h('input', { type: 'checkbox', onchange: () => {
			share.disabled = !agree.checked;
		} });
		return [
			h('h1', {}, b.name.zh),
			h('p', { class: 'lead' }, b.summary.zh),
			h('p', {}, STATUS[b.status]),
			m.standing.next.length ? h('p', { class: 'soft' }, `再往上一级还差：${m.standing.next.join('；')}`) : false,
			...parts(b),
			...b.sources?.length ? [h('h2', {}, '手册上怎么说'), h('table', {}, b.sources.map(s => h('tr', {}, h('td', {}, s.port), h('td', {}, s.quote), h('td', {}, `第 ${s.page} 页`))))] : [],
			...notes(b),
			...shelf.url && b.status !== 'draft' ? [h('h2', {}, '给别人用'), h('label', { class: 'switch' }, agree, '同意公开这块电路，谁都能用、能改（CC BY-SA 4.0）。不会带上你的名字。'), h('div', { class: 'line' }, share)] : [],
		];
	};
	const sharedDetail = (id: string): Array<Node | false> => {
		const b = shelf.community!.find(x => x.id === id)!;
		const why = h('input', { 'type': 'text', 'aria-label': '哪里不行', 'placeholder': '焊好了但不行？写一句哪里不行', 'maxlength': 300 });
		return [
			h('h1', {}, b.name.zh),
			h('p', { class: 'lead' }, b.summary.zh),
			h('p', { class: b.withdrawn ? 'bad' : '' }, b.withdrawn ? '有人做出来不能用，已经撤下。' : `${STATUS[b.level]}${b.builds ? `，${b.builds} 个人做成了` : ''}`),
			h('div', { class: 'line' }, h('button', { class: 'main', disabled: !!b.withdrawn, onclick: () => run('brickInstall', { id }, '装好了，做东西时灵鹊会用上它') }, '装上')),
			h('h2', {}, '你做过它吗'),
			h('p', { class: 'soft' }, '做成了：打开那个作品，跟灵鹊说「我焊好了，帮我告诉社区」，它会给你一段自检程序。'),
			h('form', { class: 'line', onsubmit: (e: Event) => {
				e.preventDefault();
				why.value.trim() ? void run('brickFailed', { id, note: why.value }, '记下了，别人会看到这个提醒') : why.focus();
			} }, why, h('button', { class: 'soft' }, '没做成')),
		];
	};
	const drawDetail = live(detail, () => [looking, shelf], () => {
		const [where, id] = looking.split(' ') as [string, string?];
		if (where === 'mine' && shelf.mine.some(m => m.brick.id === id))
			return ownDetail(id!);
		if (where === 'shared' && shelf.community?.some(b => b.id === id))
			return sharedDetail(id!);
		const b = library.get(looking) ?? library.all()[0]!;
		return [
			h('h1', {}, b.name.zh),
			h('p', { class: 'lead' }, b.summary.zh),
			paper(sheetUrl(b.id, 'brickSheet', { id: b.id }), `${b.name.zh}的原理图`).node,
			...parts(b),
			...notes(b),
			h('p', { class: 'soft' }, `${STATUS[b.status]}。做东西时灵鹊会自己来这里挑，不用你选。`),
		];
	});
	function update(): void {
		drawList();
		drawDetail();
	}
	find.addEventListener('input', update);
	refresh();
	return { node: h('main', { class: 'page split' }, h('aside', {}, find, list), detail), update };
}

export function reviewPage(): Page {
	const path = h('input', { 'type': 'text', 'aria-label': '工程路径', 'placeholder': '粘贴 .eprj3 工程文件的完整路径' });
	const rows = h('div', { class: 'files-list' }, h('p', { class: 'soft' }, '正在找这台电脑上的嘉立创工程…'));
	const open = (p: string) => act('openProject', { path: p });
	void call<Array<{ path: string; name: string; modified: number }>>('projects').catch(() => []).then((list) => {
		rows.replaceChildren(...list.length ? list.map(p => h('button', { title: p.path, onclick: () => open(p.path) }, icon('file'), h('span', {}, h('b', {}, p.name), h('small', {}, p.path)), h('small', {}, ago(p.modified)))) : [h('p', { class: 'soft' }, '没找到工程，把路径粘贴到上面。')]);
	});
	return { node: h('main', { class: 'page' }, h('div', { class: 'column' }, h('h1', {}, '检查板子'), h('p', { class: 'lead' }, '打开你自己画的工程，灵鹊会找出要改的地方。改之前都会先问你。'), h('form', { class: 'line', onsubmit: (e: Event) => {
		e.preventDefault();
		const p = path.value.trim().replace(/^"|"$/g, '');
		p ? void open(p) : path.focus();
	} }, path, h('button', { class: 'main' }, '打开')), h('h2', {}, '这台电脑上的工程'), rows)), update: () => {} };
}
