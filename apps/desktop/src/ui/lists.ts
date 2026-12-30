// 作品、积木库、检查板子
import type { Brick, BrickCategory } from '@jlc-magpie/bricks';
import type { BrickShelf, CommunityShelf, WorkSummary } from '../shared/types';
import { builtinLibrary } from '@jlc-magpie/bricks';
import { act, call, state } from './api';
import { ago, h, icon, live, sheet, toast } from './dom';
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
let community: CommunityShelf | undefined;

export function bricksPage(): Page {
	const find = h('input', { 'type': 'search', 'aria-label': '搜积木', 'placeholder': '搜索', 'maxlength': 60 });
	const list = h('div', { class: 'source' });
	const detail = h('div', { class: 'detail' });
	const short = (name: string) => name.replace(/（[^）]*）/, '');
	const look = (key: string) => {
		looking = key;
		update();
	};
	const row = (key: string, name: string) => h('button', { 'aria-current': key === looking ? 'true' : undefined, 'onclick': () => look(key), 'title': name }, short(name));
	const refresh = () => call<BrickShelf>('brickShelf').then((s) => {
		shelf = s;
		update();
	}, () => {});
	/** 做完一件事刷新一遍 */
	const run = async (action: string, data: unknown, done: string): Promise<boolean> => {
		if (!await act(action, data))
			return false;
		toast(done);
		await refresh();
		return true;
	};
	const drawList = live(list, () => [find.value, looking, shelf, community], () => {
		const words = find.value.trim().toLowerCase();
		const fits = (...texts: string[]) => !words || texts.join(' ').toLowerCase().includes(words);
		const own = shelf.mine.filter(m => fits(m.brick.id, m.brick.name.zh, m.brick.summary.zh));
		const others = (community?.bricks ?? []).filter(b => !shelf.mine.some(m => m.brick.id === b.id) && fits(b.id, b.name.zh, b.summary.zh, ...b.tags ?? []));
		const found = library.find({ text: find.value });
		const quiet = !community ? '正在看…' : community.trouble ? '现在连不上' : !community.bricks ? '准备中' : '等你来放第一块';
		return [
			h('h2', {}, '我的'),
			...own.map(m => row(`mine ${m.brick.id}`, m.brick.name.zh)),
			h('button', { 'class': 'add', 'aria-current': looking === 'make' ? 'true' : undefined, 'onclick': () => look('make') }, icon('plus'), '新建积木'),
			...others.length || !words ? [h('h2', {}, '社区'), ...others.map(b => row(`shared ${b.id}`, b.name.zh)), !others.length && h('button', { 'class': 'quiet', 'aria-current': looking === 'community' ? 'true' : undefined, 'onclick': () => look('community') }, quiet)] : [],
			...KINDS.flatMap(([kind, name]) => {
				const some = found.filter(b => b.category === kind);
				return some.length ? [h('h2', {}, name), ...some.map(b => row(b.id, b.name.zh))] : [];
			}),
		];
	});
	const parts = (b: Brick) => [h('h2', {}, '用到的零件'), h('table', {}, b.parts.map(p => h('tr', {}, h('td', {}, p.role.zh), h('td', {}, p.value ?? ''), h('td', {}, p.lcsc))))];
	const notes = (b: Brick) => b.notes?.length ? [h('h2', {}, '用的时候注意'), h('ul', { class: 'how' }, b.notes.map(n => h('li', {}, n.zh)))] : [];

	/** 新建：说一句、从板子里存、导入文件 */
	const makeDetail = (): Array<Node | false> => {
		const said = h('textarea', { 'rows': 3, 'maxlength': 2000, 'aria-label': '想做一块什么积木', 'placeholder': '比如：DRV8833 双路电机驱动，5V 供电，每路 1A' });
		const boards = state.works.filter(w => w.project && !w.gift);
		const from = h('select', { 'aria-label': '哪块板子' }, boards.map(w => h('option', { value: w.id }, w.name)));
		const which = h('input', { 'type': 'text', 'maxlength': 300, 'aria-label': '哪一段电路', 'placeholder': '哪一段？比如：电机驱动那一块' });
		const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async () => {
			const chosen = file.files?.[0];
			file.value = '';
			if (!chosen)
				return;
			try {
				const { id } = await call<{ id: string }>('brickImport', { json: await chosen.text() });
				toast('导入了');
				looking = `mine ${id}`;
				await refresh();
			}
			catch (error) {
				toast(error instanceof Error ? error.message : String(error), true);
			}
		} });
		const send = (input: HTMLInputElement | HTMLTextAreaElement, data: () => unknown) => (e: Event) => {
			e.preventDefault();
			input.value.trim() ? void act('brickMake', data()) : input.focus();
		};
		return [
			h('h1', {}, '新建积木'),
			h('p', { class: 'lead' }, '难画的电路，啃一次就够。引脚、阻值、手册里的坑提前对好，存成积木，以后灵鹊直接拿来拼：不用从头画，老错误也不会再犯。'),
			h('h2', {}, '说一句，让灵鹊做'),
			h('form', { class: 'stack', onsubmit: send(said, () => ({ text: said.value })) }, said, h('button', { class: 'main' }, '开始做')),
			h('p', { class: 'soft' }, state.env.ai ? '它会找零件、查手册、对引脚，做好放进「我的」。' : '这一步要先在左下角「AI」里接上自己的模型。'),
			h('h2', {}, '从画好的板子里存一段'),
			boards.length > 0 && h('form', { class: 'line', onsubmit: send(which, () => ({ text: which.value, from: from.value })) }, from, which, h('button', { class: 'soft' }, '存成积木')),
			h('p', { class: 'soft' }, boards.length ? '你自己用嘉立创EDA 画的工程，先到「检查板子」里打开一次，这里就有了。' : '还没有画好的板子。自己用嘉立创EDA 画的工程，到「检查板子」里打开一次就能选。'),
			h('h2', {}, '导入别人发来的'),
			h('div', { class: 'line' }, file, h('button', { class: 'soft', onclick: () => file.click() }, '选积木文件')),
		];
	};

	const publish = async (id: string) => {
		let out: { sent: true } | { json: string };
		try {
			out = await call('brickPublish', { id, consent: true });
		}
		catch (error) {
			return toast(error instanceof Error ? error.message : String(error), true);
		}
		if ('sent' in out)
			return toast('交上去了，维护的人看过就上架');
		const { json } = out;
		const text = h('textarea', { rows: 8, readonly: true, spellcheck: 'false', class: 'code' });
		text.value = json;
		sheet('发布到社区', h('ol', { class: 'how' }, h('li', {}, '点下面的按钮，电路会复制好，GitHub 也会打开。没有账号先注册一个，免费。'), h('li', {}, '页面要是让你 Fork，点绿色按钮。'), h('li', {}, '在大框里粘贴，点 Commit changes，再点 Propose changes。'), h('li', {}, '最后点 Create pull request，就交上去了。查过没问题会上架。')), text, h('div', { class: 'line' }, h('button', { class: 'main', onclick: async () => {
			const copied = await navigator.clipboard.writeText(json).then(() => true, () => false);
			if (!copied)
				text.select();
			toast(copied ? '电路复制好了，去 GitHub 粘贴' : '没复制上，按 Ctrl+C 复制框里的字', !copied);
			void act('brickPage', { id });
		} }, '复制并打开 GitHub')));
	};

	const change = (b: Brick) => {
		const name = h('input', { 'type': 'text', 'maxlength': 40, 'value': b.name.zh, 'aria-label': '名字' });
		const summary = h('input', { 'type': 'text', 'maxlength': 160, 'value': b.summary.zh, 'aria-label': '一句话说明' });
		const tips = h('textarea', { 'rows': 4, 'aria-label': '用的时候注意', 'placeholder': '一行一条，最多 6 条' });
		tips.value = (b.notes ?? []).map(n => n.zh).join('\n');
		const box = sheet('改一改', h('form', { class: 'stack', onsubmit: async (e: Event) => {
			e.preventDefault();
			if (await run('brickEdit', { id: b.id, name: name.value, summary: summary.value, notes: tips.value.split('\n') }, '存好了'))
				box.close();
		} }, h('label', {}, '名字', name), h('label', {}, '一句话说明', summary), h('label', {}, '用的时候注意', tips), h('div', { class: 'line' }, h('button', { class: 'main' }, '存'))));
	};
	const drop = (b: Brick) => {
		const box = sheet('去掉这块积木？', h('p', { class: 'soft' }, '灵鹊以后不会再用它，已经画好的板子不受影响。文件会挪到积木文件夹的 removed 里。'), h('div', { class: 'line' }, h('button', { class: 'main', onclick: async () => {
			box.close();
			if (await run('brickRemove', { id: b.id }, '去掉了'))
				look('make');
		} }, '去掉'), h('button', { class: 'soft', onclick: () => box.close() }, '留着')));
	};

	const ownDetail = (id: string): Array<Node | false> => {
		const m = shelf.mine.find(x => x.brick.id === id)!;
		const b = m.brick;
		const share = h('button', { class: 'main', disabled: true, onclick: () => void publish(id) }, '发布到社区');
		const agree = h('input', { type: 'checkbox', onchange: () => {
			share.disabled = !agree.checked;
		} });
		const ready = b.status !== 'draft';
		const closed = !!community && !community.trouble && !community.bricks;
		return [
			h('h1', {}, b.name.zh),
			h('p', { class: 'lead' }, b.summary.zh),
			h('p', {}, STATUS[b.status]),
			m.standing.next.length ? h('p', { class: 'soft' }, `再往上一级还差：${m.standing.next.join('；')}`) : false,
			h('div', { class: 'line' }, h('button', { class: 'soft', onclick: () => change(b) }, '改一改'), h('button', { class: 'soft', onclick: () => act('brickFolder') }, '打开文件夹'), h('button', { class: 'soft', onclick: () => drop(b) }, '去掉')),
			...parts(b),
			...b.sources?.length ? [h('h2', {}, '手册上怎么说'), h('table', {}, b.sources.map(s => h('tr', {}, h('td', {}, s.port), h('td', {}, s.quote), h('td', {}, `第 ${s.page} 页`))))] : [],
			...notes(b),
			h('h2', {}, '给别人用'),
			...!ready
				? [h('p', { class: 'soft' }, '查完才能发布，免得别人照着做出坏板子。'), h('div', { class: 'line' }, h('button', { class: 'soft', onclick: () => act('brickCheck', { id, name: b.name.zh }) }, '让灵鹊查完'))]
				: closed
					? [h('p', { class: 'soft' }, '积木社区还在准备，开张以后在这里发布。想先给朋友用，点「打开文件夹」，把文件发过去，对方导入就行。')]
					: [h('label', { class: 'switch' }, agree, '同意公开这块电路，谁都能用、能改（CC BY-SA 4.0）。'), h('p', { class: 'soft' }, community?.url ? '不会带上你的名字。' : '用你的 GitHub 账号发布，账号名别人看得到。积木里不带你的名字。'), h('div', { class: 'line' }, share)],
		];
	};
	const communityDetail = (): Array<Node | false> => [
		h('h1', {}, '积木社区'),
		h('p', { class: 'lead' }, '大家把做好的电路放到这里，点一下就能装上用。'),
		h('p', {}, !community ? '正在看社区里有什么…' : community.trouble ? `现在连不上：${community.trouble}` : community.bricks ? '还没有人放积木，等你来放第一块。' : '社区还在准备，开张以后这里会自动出现大家的积木。'),
		h('h2', {}, '怎么发布'),
		h('ol', { class: 'how' }, h('li', {}, '新建一块积木，或者从画好的板子里存一段。'), h('li', {}, '用它画一块板，检查都过了。'), h('li', {}, '在「我的」里选中它，点「发布到社区」。')),
		h('div', { class: 'line' }, h('button', { class: 'main', onclick: () => look('make') }, '新建积木'), !!community?.bricks && !community.url && h('button', { class: 'soft', onclick: () => act('site', { name: 'community' }) }, '看社区说明')),
	];
	const sharedDetail = (id: string): Array<Node | false> => {
		const b = community!.bricks!.find(x => x.id === id)!;
		const why = h('input', { 'type': 'text', 'aria-label': '哪里不行', 'placeholder': '焊好了但不行？写一句哪里不行', 'maxlength': 300 });
		return [
			h('h1', {}, b.name.zh),
			h('p', { class: 'lead' }, b.summary.zh),
			h('p', { class: b.withdrawn ? 'bad' : '' }, b.withdrawn ? '有人做出来不能用，已经撤下。' : `${STATUS[b.level]}${b.builds ? `，${b.builds} 个人做成了` : ''}`),
			h('div', { class: 'line' }, h('button', { class: 'main', disabled: !!b.withdrawn, onclick: () => run('brickInstall', { id }, '装好了，做东西时灵鹊会用上它') }, '装上')),
			h('h2', {}, '你做过它吗'),
			!!community?.url && h('p', { class: 'soft' }, '做成了：打开那个作品，跟灵鹊说「我焊好了，帮我告诉社区」，它会给你一段自检程序。'),
			h('form', { class: 'line', onsubmit: (e: Event) => {
				e.preventDefault();
				why.value.trim() ? void run('brickFailed', { id, note: why.value }, community?.url ? '记下了，别人会看到这个提醒' : 'GitHub 打开了，点提交就行') : why.focus();
			} }, why, h('button', { class: 'soft' }, '没做成')),
		];
	};
	const drawDetail = live(detail, () => [looking, shelf, community, looking === 'make' && [state.env.ai, state.works.map(w => w.id)]], () => {
		const [where, id] = looking.split(' ') as [string, string?];
		if (where === 'make')
			return makeDetail();
		if (where === 'community')
			return communityDetail();
		if (where === 'mine' && shelf.mine.some(m => m.brick.id === id))
			return ownDetail(id!);
		if (where === 'shared' && community?.bricks?.some(b => b.id === id))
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
	void refresh();
	void call<CommunityShelf>('communityShelf').then((c) => {
		community = c;
		update();
	}, () => {});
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
