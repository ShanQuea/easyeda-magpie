import type { ChatItem, GiftChoice, Problem, Step, ViewPart, WorkState } from '../shared/types';
import type { Flat } from './flat';
import type { Paper } from './paper';
import { GIFT_TEMPLATES } from '@jlc-magpie/bricks';
import { STEPS } from '../shared/types';
import { act, call, state } from './api';
import { burnSheet } from './burn';
import { ago, h, icon, live, sheet, toast } from './dom';
import { needBar } from './extensions';
import { flat } from './flat';
import { MASKS } from './lamp';
import { cheer } from './motion';
import { ledOf } from './nav';
import { EFFECTS } from './new-page';
import { paper, sheetUrl } from './paper';
import { sendPicture } from './picture';
import { workCard } from './work-card';

const STEP: Record<Step, string> = { look: '选样子', play: '试玩', draw: '画板', check: '检查', order: '下单文件' };
const SHAPES: Array<[string, string]> = [['heart', '爱心'], ['cat', '猫猫'], ['star', '星星'], ['cloud', '云朵'], ['circle', '圆形'], ['rounded-rect', '方牌'], ['drop', '水滴'], ['ellipse', '椭圆']];
const COLORS: Array<[string, [number, number, number]]> = [['红', [255, 30, 60]], ['粉', [255, 70, 130]], ['橙', [255, 120, 20]], ['黄', [255, 200, 90]], ['绿', [40, 220, 160]], ['蓝', [60, 150, 255]], ['紫', [120, 60, 255]]];
const LEVEL = { stop: '必须改', care: '最好看看', tip: '小提醒' };
type Did = Extract<ChatItem, { kind: 'step' }>;
type View = 'play' | 'sheet' | 'flat' | 'parts' | 'compare' | 'code' | 'card';

export function studio(id: string): { node: HTMLElement; update: () => void; point: (refs: string[]) => void } {
	const work = (): WorkState => state.work!;
	let tab: 'step' | 'chat' = 'step';
	let view: View = 'play';
	let page = 0;
	let follow = true;
	let sheetShown = '';
	let focused = '';
	let checked = state.work!.check?.at;
	let played = state.work!.play?.url;
	let cheered: string | undefined = state.chat.busy || state.work!.working ? '' : state.work!.card?.milestone;
	let sheetPaper: Paper | undefined;
	let tour = -1;
	let night = false;
	const darkUi = () => document.documentElement.dataset.theme === 'dark';
	const embed = () => (darkUi() ? '#embed-dark' : '#embed');
	let spin = false;
	let layers = { front: true, back: false, inner: false, names: true };
	let picked: ViewPart | undefined;
	let lit: { refs: string[]; at?: Array<[number, number]> } = { refs: [] };
	let map: Flat | undefined;

	const name = h('input', { 'class': 'title', 'aria-label': '作品名字', 'maxlength': 40, 'onchange': () => act('rename', { name: name.value }) });
	const rail = h('nav', { 'class': 'rail', 'aria-label': '做到哪一步了' });
	const drawRail = live(rail, () => [work().step, work().reached, work().working], () => STEPS.map((step, i) => {
		const now = STEPS.indexOf(work().step);
		const far = STEPS.indexOf(work().reached);
		return h('button', { 'class': `stop${i === now ? ' now' : ''}${i < now ? ' past' : ''}`, 'disabled': i > far, 'aria-current': i === now ? 'step' : undefined, 'onclick': () => {
			tab = 'step';
			void act('go', { step });
		} }, h('i', {}, i < now ? icon('check') : String(i + 1)), STEP[step]);
	}));
	const tools = h('div', { class: 'tools' });
	let drawBurn: (() => void) | undefined;
	const drawTools = live(tools, () => [work().canUndo, !!work().project, !!work().play], () => [
		h('button', { 'class': 'ghost', 'title': '撤销', 'aria-label': '撤销', 'disabled': !work().canUndo, 'onclick': () => act('undo') }, icon('undo')),
		work().project && h('button', { 'class': 'ghost', 'title': '打开作品文件夹', 'aria-label': '打开作品文件夹', 'onclick': () => act('folder') }, icon('folder')),
		h('button', { class: 'soft', disabled: !work().play, onclick: share }, icon('phone'), '手机玩'),
		h('button', { class: 'soft', disabled: !work().play, title: '把程序写进焊好的真板子', onclick: () => (drawBurn = burnSheet()) }, icon('burn'), '烧进板子'),
	]);

	async function share(): Promise<void> {
		if (!await act('share'))
			return;
		// 状态从事件流来，稍等它到
		for (let i = 0; i < 20 && !state.work?.share; i++)
			await new Promise(r => setTimeout(r, 50));
		const s = state.work?.share;
		if (!s)
			return;
		const qr = h('img', { class: 'qr', alt: '二维码', src: `data:image/svg+xml;utf8,${encodeURIComponent(s.qr)}` });
		sheet('手机扫码玩', qr, h('p', {}, '手机连上和电脑同一个 WiFi，扫一下就能玩。'), h('p', { class: 'soft' }, `到 ${new Date(s.until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 前有效，关掉灵鹊就打不开了。打不开的话，在 Windows 弹出的防火墙窗口里点「允许」。`));
	}

	const next = (label: string, step: Step, run?: () => void) => h('button', { class: 'main wide', onclick: () => {
		tab = 'step';
		if (run)
			run();
		else
			void act('go', { step });
	} }, label);
	const change = (patch: Partial<GiftChoice>) => act('change', { change: patch });
	const pills = <T>(label: string, list: Array<[T, string]>, now: T, on: (v: T) => void) => h('fieldset', {}, h('legend', {}, label), h('div', { class: 'pills' }, list.map(([v, text]) => h('button', { 'type': 'button', 'aria-pressed': String(v === now), 'onclick': () => on(v) }, text))));

	function look(): HTMLElement[] {
		const g = work().gift;
		if (!g)
			return [h('p', { class: 'soft' }, '在下面跟灵鹊说说你想做的东西。')];
		const file = h('input', { type: 'file', accept: 'image/png,image/jpeg', hidden: true, onchange: () => {
			const f = file.files?.[0];
			file.value = '';
			if (f)
				void sendPicture(f);
		} });
		const words = h('input', { type: 'text', value: g.text, maxlength: 16, onchange: () => change({ text: words.value }) });
		const slider = (label: string, value: number, min: number, max: number, unit: string, on: (v: number) => void) => {
			const out = h('output', {}, `${value}${unit}`);
			const input = h('input', { type: 'range', min, max, value, oninput: () => (out.textContent = `${input.value}${unit}`), onchange: () => on(Number(input.value)) });
			return h('label', { class: 'slide' }, h('span', {}, label), input, out);
		};
		return [
			h('div', { class: 'looks' }, GIFT_TEMPLATES.map(t => h('button', { 'title': t.name.zh, 'aria-label': t.name.zh, 'aria-pressed': String(t.id === g.template), 'onclick': () => change({ template: t.id, text: g.text === (GIFT_TEMPLATES.find(x => x.id === g.template)?.text.zh) ? t.text.zh : g.text, effect: t.effect, color: t.color, shape: t.shape, width: t.width, height: t.height, leds: t.leds, sound: !!t.sound, mask: t.mask }) }, h('img', { src: `/shelf/${t.id}.webp`, alt: '' })))),
			h('label', { class: 'words' }, h('span', {}, '写什么字'), words),
			pills('形状', [...SHAPES, ['image', '我的图片']] as Array<[string, string]>, g.shape, v => (v === 'image' ? file.click() : change({ shape: v, height: undefined }))),
			file,
			pills('灯光', EFFECTS, g.effect, v => change({ effect: v })),
			h('fieldset', {}, h('legend', {}, g.effect === 'rainbow' || g.effect === 'candle' ? '灯的颜色（选一个就换成呼吸灯）' : '灯的颜色'), h('div', { class: 'dots' }, COLORS.map(([label, rgb]) => h('button', { 'style': `--c: rgb(${rgb.join(' ')})`, 'title': label, 'aria-label': label, 'aria-pressed': String(rgb.join() === g.color.join() && g.effect !== 'rainbow' && g.effect !== 'candle'), 'onclick': () => change({ color: rgb }) })))),
			h('fieldset', {}, h('legend', {}, '板子颜色'), h('div', { class: 'dots boards' }, Object.entries(MASKS).map(([id, [label, top]]) => h('button', { 'style': `--c: ${top}`, 'title': label, 'aria-label': `${label}色的板子`, 'aria-pressed': String(id === (g.mask ?? 'green')), 'onclick': () => change({ mask: id }) })))),
			slider('多大', g.width, 50, 120, ' 毫米', v => change({ width: v, ...g.height && { height: Math.round(v * g.height / g.width) } })),
			slider('几颗灯', g.leds, 4, 16, ' 颗', v => change({ leds: v })),
			h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: g.sound, onchange: (e: Event) => change({ sound: (e.target as HTMLInputElement).checked }) }), '按住按键唱生日歌'),
			next('就它了，试玩一下', 'play'),
		];
	}

	function playStep(): HTMLElement[] {
		const g = work().gift;
		const real = !!work().play?.real;
		return [
			h('h2', {}, g ? '点一下板子上的按键' : '上手试试'),
			!g ? h('ul', { class: 'how' }, h('li', {}, '按键能点，旋钮和滑块能拖'), h('li', {}, '拖着板子转，看背面')) : h('ul', { class: 'how' }, h('li', {}, '短按：换一种灯光'), g.sound && h('li', {}, '按住不放：唱生日歌（先开声音）'), h('li', {}, '点右上角的灯：关灯看看晚上的样子'), h('li', {}, '手机扫码：拿给别人玩')),
			h('p', { class: 'soft' }, real ? '这是真板子的样子，程序也是真的在跑。' : work().play?.sample ? '这是灵鹊以前画过的同款，程序是真的在跑。改了样子会先变成示意图，画完再换成你自己那块。' : '灯和按键是真的程序在跑。板子现在是示意图，画完真板子会换成嘉立创导出的 3D。'),
			...real && !work().stale ? [next('去检查', 'check')] : [buildButton()],
		];
	}

	function buildButton(): HTMLElement {
		const missing = state.env.eda === 'missing';
		return h('div', {}, h('button', { class: 'main wide', disabled: missing || !!work().working, onclick: () => {
			tab = 'step';
			void act('build');
		} }, work().stale ? '按新样子重画一块' : '画成真板子'), h('p', { class: 'soft' }, missing ? '要先装嘉立创EDA 专业版（免费），装好回首页点「再找一次」。' : '全自动，不用你管。电脑慢的话要十来分钟，期间可以接着玩。'));
	}

	function drawStep(): HTMLElement[] {
		const w = work();
		const list = w.stages ?? [];
		const done = list.filter(s => s.state === 'done').length;
		if (w.working && list.length) {
			return [
				h('h2', {}, '正在画你的板子'),
				h('div', { 'class': 'bar', 'role': 'progressbar', 'aria-valuenow': done, 'aria-valuemax': list.length }, h('i', { style: `width: ${100 * done / list.length}%` })),
				h('ol', { class: 'stages' }, list.map(s => h('li', { class: s.state }, h('i', {}, s.state === 'done' ? icon('check') : ''), h('span', {}, s.title), s.seconds !== undefined && h('small', {}, s.seconds < 60 ? `${s.seconds} 秒` : `${Math.round(s.seconds / 60)} 分钟`)))),
				h('button', { class: 'soft wide', onclick: () => act('stop') }, '停下'),
			];
		}
		if (!w.board)
			return [h('h2', {}, w.failed ? '没画完' : '还没画'), h('p', { class: 'soft' }, w.failed ? '上面写了原因。再试一次会从头画一块新的，之前那块留在作品文件夹里。' : '画好以后，这里会显示每个零件。'), ...w.gift ? [buildButton()] : []];
		return [
			h('h2', {}, '真板子画好了'),
			h('p', {}, `${w.board.size[0].toFixed(0)} × ${w.board.size[1].toFixed(0)} 毫米，${w.board.parts.length} 个零件，${w.board.tracks.length} 段线。`),
			h('button', { class: 'soft wide', onclick: startTour }, '带我认识这块板子'),
			w.stale && buildButton(),
			next(w.check ? '看检查结果' : '去检查', 'check', () => act(w.check ? 'go' : 'check', { step: 'check' })),
			h('button', { class: 'soft wide', onclick: async () => {
				if (await act('editor'))
					toast('正在打开嘉立创EDA…');
			} }, '在嘉立创EDA 里打开'),
			h('button', { class: 'link', onclick: versions }, '回到之前的样子'),
		].filter(x => !!x);
	}

	async function versions(): Promise<void> {
		const list = await call<Array<{ n: number; at: number; label: string }>>('versions').catch(() => []);
		const box = sheet('回到之前的样子', list.length
			? h('div', { class: 'list' }, list.map(v => h('button', { onclick: async () => {
					box.close();
					await act('restore', { n: v.n });
				} }, h('b', {}, `「${v.label}」之前`), h('small', {}, ago(v.at)))))
			: h('p', { class: 'soft' }, '还没有可以回去的版本。每次灵鹊动手改板子之前会自动留一份。'));
	}

	function problem(p: Problem): HTMLElement {
		return h('li', { class: p.level }, h('button', { onclick: () => {
			view = 'flat';
			lit = { refs: p.refs, at: p.at };
			update();
		} }, h('em', {}, p.stock ? '你来定' : LEVEL[p.level]), h('span', {}, p.title), p.refs.length ? h('small', {}, `点一下，在板子上指给你看`) : false), p.detail && p.detail !== p.title && h('details', {}, h('summary', {}, '详细'), h('pre', {}, p.detail)), p.stock && h('div', { class: 'line' }, h('button', { class: 'soft', onclick: () => act('keepParts', { codes: p.stock }) }, '继续用这个型号'), state.env.ai && h('button', { class: 'soft', onclick: () => say(`这些零件没货，帮我换成参数一样、有货的：${p.stock!.join('、')}`) }, '换一颗有货的')), !p.stock && p.level !== 'tip' && state.env.ai && h('button', { class: 'link', onclick: () => say(`帮我修一下这个问题，并用大白话告诉我改了什么：${p.detail ?? p.title}${p.refs.length ? `（${p.refs.join('、')}）` : ''}`) }, '让灵鹊修'));
	}

	function checkStep(): HTMLElement[] {
		const c = work().check;
		if (work().working)
			return [h('h2', {}, `正在${work().working!.what}…`), h('p', { class: 'soft' }, '要请嘉立创把整块板子重新算一遍，等一两分钟。'), h('button', { class: 'soft wide', onclick: () => act('stop') }, '停下')];
		const again = h('button', { class: c ? 'soft wide' : 'main wide', disabled: !work().project, onclick: () => act('check') }, c ? '再查一遍' : '开始检查');
		if (!c)
			return [h('h2', {}, '下单前查一遍'), h('p', { class: 'soft' }, '看线通不通、电够不够、零件买不买得到、工厂做不做得出来。'), again];
		const must = c.problems.filter(p => p.level === 'stop');
		const rest = c.problems.filter(p => p.level !== 'stop');
		return [
			h('h2', { class: must.length ? 'bad' : 'good' }, must.length ? (must.every(p => p.stock) ? '有零件没货，你来定' : `有 ${must.length} 处要改`) : '没有必须改的地方'),
			h('ul', { class: 'ticks' }, c.items.map(i => h('li', { class: i.ok ? 'ok' : i.note ? 'unknown' : 'no' }, icon(i.ok ? 'check' : i.note ? 'next' : 'cross'), i.name, i.note && h('small', {}, i.note)))),
			must.length > 0 && h('ul', { class: 'problems' }, must.map(problem)),
			rest.length > 0 && h('details', { class: 'more' }, h('summary', {}, `另外 ${rest.length} 条，不影响做出来`), h('ul', { class: 'problems' }, rest.map(problem))),
			h('p', { class: 'soft' }, `${ago(c.at)}查的。这是电脑算出来的结果，第一次做建议先打几块试试。`),
			again,
			must.length ? undefined : next('准备下单文件', 'order', () => act('order')),
		].filter(x => !!x);
	}

	function orderStep(): HTMLElement[] {
		const o = work().order;
		if (work().working)
			return [h('h2', {}, `正在${work().working!.what}…`), h('p', { class: 'soft' }, '嘉立创正在导出，一两分钟。')];
		if (!o)
			return [h('h2', {}, '下单文件'), h('p', { class: 'soft' }, '把工厂要的文件一次准备好，放到作品文件夹里。'), h('button', { class: 'main wide', onclick: () => act('order') }, '准备文件')];
		return [
			h('h2', { class: 'good' }, '文件都好了'),
			h('ul', { class: 'files' }, o.files.map(f => h('li', {}, h('b', {}, f.name), h('small', {}, f.what)))),
			h('button', { class: 'main wide', onclick: () => act('folder') }, '打开文件夹'),
			h('h3', {}, '接下来你自己来'),
			h('ol', { class: 'how' }, h('li', {}, '打开嘉立创下单页，上传 .zip'), work().gift && h('li', {}, `「阻焊颜色」选${MASKS[work().gift!.mask ?? 'green']![0]}色，字符选${work().gift!.mask === 'white' ? '黑' : '白'}色`), h('li', {}, '不会焊就选「SMT 贴片」，再传另外两张表'), h('li', {}, '核对页面上的预览图和右边是不是一样'), h('li', {}, '价格看下单页，付不付款你决定')),
			h('button', { class: 'soft wide', onclick: () => act('site', { name: 'order' }) }, '打开嘉立创下单页'),
		];
	}

	const step = h('div', { class: 'step' });
	const drawStepPane = live(step, () => {
		const w = work();
		return [w.step, w.gift, w.working, w.failed, w.stages, w.check, w.order, w.stale, w.play?.real, !!w.board, w.board?.parts.length, state.env.eda, state.env.ai];
	}, () => {
		const w = work();
		const fail = w.failed && h('div', { class: 'fail', role: 'alert' }, h('b', {}, w.failed.title), h('details', {}, h('summary', {}, '详细'), h('pre', {}, w.failed.detail)), state.env.ai && w.project && h('button', { class: 'link', onclick: () => say(`刚才这一步没成功，帮我看看怎么办：${w.failed!.detail.slice(0, 600)}`) }, '让灵鹊看看'));
		return [fail, ...{ look, play: playStep, draw: drawStep, check: checkStep, order: orderStep }[w.step]()];
	});

	const log = h('div', { 'class': 'log', 'aria-live': 'polite' });
	let told = -1;
	let typing = false;
	const drawLog = live(log, () => state.chat, () => {
		const { items, stream, doing, plan, prompt } = state.chat;
		const list = runs(items);
		const from = told < 0 ? list.length : told + (typing && !stream ? 1 : 0);
		told = list.length;
		typing = !!stream;
		requestAnimationFrame(() => (log.scrollTop = log.scrollHeight));
		return [
			!items.length && h('div', { class: 'hello' }, h('p', {}, '想改什么直接说，比如：'), (work().gift ? ['字换成「生日快乐」', '换成蓝色，像呼吸一样', '画成真板子'] : ['帮我看看这块板子有没有问题', '讲讲这块板子怎么工作的']).map(t => h('button', { onclick: () => say(t) }, t))),
			...list.map((run, i) => {
				const node = run[0]!.kind === 'step' ? did(run as Did[]) : h('div', { class: `msg ${run[0]!.kind}` }, ...prose(run[0]!.text));
				node.classList.toggle('fresh', i >= from);
				return node;
			}),
			stream && h('div', { class: 'msg assistant' }, ...prose(stream)),
			plan && state.chat.busy && h('ul', { class: 'ticks plan' }, plan.map(p => h('li', { class: p.status === 'done' ? 'ok' : p.status === 'active' ? 'now' : '' }, icon(p.status === 'done' ? 'check' : 'next'), p.title))),
			doing && !prompt && h('p', { class: 'doing' }, `${doing}…`),
			prompt && ask(prompt),
		];
	});
	function runs(items: ChatItem[]): ChatItem[][] {
		const out: ChatItem[][] = [];
		for (const i of items) {
			if (i.kind === 'step' && out.at(-1)?.[0]!.kind === 'step')
				out.at(-1)!.push(i);
			else
				out.push([i]);
		}
		return out;
	}
	/** 连着干的几步收成一条，点开看每一步 */
	function did(run: Did[]): HTMLElement {
		const one = (i: Did) => h('li', { class: i.ok ? '' : 'no' }, h('b', {}, i.text), i.detail && h('pre', {}, i.detail));
		const names = [...new Set(run.map(i => i.text))];
		return h('details', { class: 'did' }, h('summary', {}, icon('check'), h('span', {}, names.slice(0, 3).join('、') + (names.length > 3 ? `等 ${run.length} 步` : ''))), h('ul', {}, run.map(one)));
	}
	function ask(p: NonNullable<typeof state.chat.prompt>): HTMLElement {
		const answer = (value?: string) => act('answer', { id: p.id, value });
		if (p.kind === 'confirm')
			return h('div', { class: 'askbox' }, h('b', {}, p.title), h('ul', {}, p.lines.slice(0, 8).map(l => h('li', {}, l)), p.lines.length > 8 && h('li', {}, `还有 ${p.lines.length - 8} 项`)), h('div', { class: 'line' }, h('button', { class: 'main', onclick: () => answer('yes') }, p.yes ?? '可以'), !p.sensitive && h('button', { class: 'soft', onclick: () => answer('always') }, '这类都可以'), h('button', { class: 'soft', onclick: () => answer() }, p.no ?? '不要')));
		if (p.kind === 'choose')
			return h('div', { class: 'askbox' }, h('b', {}, p.title), p.options.map(o => h('button', { class: 'opt', onclick: () => answer(o.value) }, h('b', {}, o.label), o.hint && h('small', {}, o.hint))));
		const input = h('input', { type: 'text' });
		requestAnimationFrame(() => input.focus());
		return h('form', { class: 'askbox', onsubmit: (e: Event) => {
			e.preventDefault();
			void answer(input.value);
		} }, h('b', {}, p.title), h('div', { class: 'line' }, input, h('button', { class: 'main' }, '好')));
	}
	const box = h('textarea', { 'rows': 1, 'aria-label': '跟灵鹊说', 'placeholder': '想改什么，跟灵鹊说', 'oninput': () => {
		box.style.height = 'auto';
		box.style.height = `${Math.min(140, box.scrollHeight)}px`;
	}, 'onkeydown': (e: KeyboardEvent) => {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			send();
		}
	} });
	const sendButton = h('button', { 'class': 'main round', 'aria-label': '发送', 'onclick': () => (state.chat.busy && !box.value.trim() ? act('stop') : send()) });
	const drawSend = live(sendButton, () => state.chat.busy, () => [icon(state.chat.busy ? 'stop' : 'send')]);
	function send(): void {
		const text = box.value.trim();
		if (!text)
			return;
		box.value = '';
		box.style.height = 'auto';
		void say(text);
	}
	async function say(text: string): Promise<void> {
		tab = 'chat';
		update();
		await act('say', { text });
	}
	const autoBox = h('input', { type: 'checkbox', onchange: () => act('auto', { auto: autoBox.checked }) });

	const tabStep = h('button', { role: 'tab', onclick: () => {
		tab = 'step';
		update();
	} });
	const tabChat = h('button', { role: 'tab', onclick: () => {
		tab = 'chat';
		update();
	} }, '对话');
	const chat = h('div', { class: 'chat' }, log, h('label', { class: 'switch small' }, autoBox, '改板子前不用问我'));
	const left = h('aside', { class: 'side' }, h('div', { class: 'tabs', role: 'tablist' }, tabStep, tabChat), step, chat, h('div', { class: 'dock' }, box, sendButton));

	const frame = h('iframe', { title: '试玩', allow: 'autoplay; fullscreen', sandbox: 'allow-scripts allow-modals' });
	const frame2 = h('iframe', { title: '之前的样子', sandbox: 'allow-scripts' });
	const tell = (command: string, value?: unknown, to = frame) => to.contentWindow?.postMessage({ magpie: true, command, value }, '*');
	const need = needBar();
	const playBox = h('div', { class: 'pane play' }, frame, need.node);
	const sheetBox = h('div', { class: 'pane sheets' });
	const flatBox = h('div', { class: 'pane' });
	const partsBox = h('div', { class: 'pane parts' });
	const compareBox = h('div', { class: 'pane compare' });
	const codeBox = h('div', { class: 'pane code' });
	const cardBox = h('div', { class: 'pane workcard' });
	const liveBar = h('div', { 'class': 'livebar', 'aria-live': 'polite' });
	const card = h('div', { class: 'card', hidden: true });
	const empty = h('p', { class: 'empty' }, '灵鹊挑好积木后，这里会显示原理图和板子。');
	const badge = h('span', { class: 'badge' });
	const views = h('div', { class: 'views', role: 'tablist' });
	const controls = h('div', { class: 'controls' });
	const stage = h('section', { class: 'stage' }, h('div', { class: 'stagebar' }, views, controls), h('div', { class: 'canvas' }, playBox, sheetBox, flatBox, partsBox, compareBox, codeBox, cardBox, empty, card, badge, liveBar));

	const hasSheet = () => !!work().sheets?.length || !!work().picks?.length;
	/** 零件真摆到板子上了才有平面图可看 */
	const placed = () => !!work().board?.size[0] && work().board!.parts.some(p => p.box);
	const drawViews = live(views, () => [view, !!work().board?.parts.length, placed(), !!work().before, !!(work().firmware ?? work().draft), hasSheet(), !!work().play, !!work().gift, !!work().card], () => ([['play', '试玩', !!work().play || !!work().gift], ['sheet', '原理图', hasSheet()], ['flat', '平面图', placed()], ['parts', '零件', !!work().board?.parts.length], ['compare', '前后对比', !!work().before && !!work().play?.real], ['code', '程序', !!(work().firmware ?? work().draft)], ['card', '作品卡', !!work().card]] as Array<[View, string, boolean]>).filter(v => v[2]).map(([v, label]) => h('button', { 'role': 'tab', 'aria-selected': String(v === view), 'onclick': () => {
		view = v;
		follow = v === work().live?.where;
		update();
	} }, label)));
	const toggle = (label: string, on: boolean, run: () => void, ic?: string) => h('button', { 'aria-pressed': String(on), 'title': label, 'aria-label': ic ? label : undefined, 'onclick': () => {
		run();
		update();
	} }, ic ? icon(ic) : label);
	const drawControls = live(controls, () => [view, night, spin, layers, work().board?.tracks.length, work().play?.real, work().play?.sample, page, work().sheets], () => {
		if (view === 'sheet' && work().sheets?.length) {
			// 页一多就排不下：正在看的那页滚到眼前
			requestAnimationFrame(() => controls.querySelector('[aria-pressed=true]')?.scrollIntoView({ inline: 'center', block: 'nearest' }));
			return [...work().sheets!.length > 1 ? work().sheets!.map((s, i) => toggle(s.name.replace(/^\d+\.\s*/, ''), i === page, () => (page = i))) : [], h('button', { 'aria-label': '缩小', 'title': '缩小', 'onclick': () => sheetPaper?.zoom(1 / 1.4) }, icon('minus')), h('button', { 'aria-label': '放大', 'title': '放大', 'onclick': () => sheetPaper?.zoom(1.4) }, icon('plus'))];
		}
		if (view === 'play') {
			return [
				...work().play?.real || work().play?.sample
					? [['正面', 'top'], ['斜着', 'home'], ['背面', 'back']].map(([t, v]) => h('button', { onclick: () => {
							spin = false;
							tell('spin', false);
							tell('view', v);
							update();
						} }, t!)).concat(toggle('自己转', spin, () => tell('spin', spin = !spin), 'spin'))
					: [],
				toggle('关灯看看', night, () => tell('night', night = !night), 'lamp'),
				toggle('拍一张', false, () => tell('photo'), 'camera'),
				toggle('全屏', false, () => (document.fullscreenElement ? void document.exitFullscreen() : void stage.requestFullscreen()), 'full'),
			];
		}
		if (view === 'flat') {
			const layer = (label: string, key: keyof typeof layers) => toggle(label, layers[key], () => {
				layers = { ...layers, [key]: !layers[key] };
				map?.layers(layers);
			});
			return [layer('正面的线', 'front'), layer('背面的线', 'back'), ...work().board?.tracks.some(t => t[5] === 2) ? [layer('中间的线', 'inner')] : [], layer('编号', 'names'), h('button', { onclick: startTour }, '带我认识')];
		}
		return [];
	});

	let shown = '';
	const drawPlay = () => {
		const p = work().play;
		if (p && p.url !== shown) {
			shown = p.url;
			frame.src = `${p.url}${embed()}`;
		}
		badge.textContent = p ? (p.real ? '嘉立创导出的 3D' : p.sample ? '样品：灵鹊画过的同款真板子' : '示意图') : '正在准备…';
		badge.className = `badge${p?.real ? ' real' : ''}`;
		badge.hidden = view !== 'play' || (!p && !work().gift);
		frame.hidden = !p;
		need.update();
	};
	const drawPicks = live(sheetBox, () => [view === 'sheet', page, !!work().sheets?.length, work().sheets?.length ? 0 : work().picks], () => {
		sheetPaper = undefined;
		if (view !== 'sheet')
			return [];
		const { sheets, picks } = work();
		if (sheets?.length) {
			page = Math.min(page, sheets.length - 1);
			const s = sheets[page]!;
			sheetShown = `${id}/${page}/${s.at}`;
			sheetPaper = paper(sheetUrl(sheetShown, 'sheet', { index: page }), `${s.name} 原理图`);
			return [sheetPaper.node];
		}
		// 还没画：先看灵鹊挑了哪几块积木
		return [h('div', { class: 'picks' }, (picks ?? []).map(p => h('figure', {}, paper(sheetUrl(p.brick, 'brickSheet', { id: p.brick }), p.name).node, h('figcaption', {}, p.name, !!p.count && ` ×${p.count}`))))];
	});
	const drawSheet = () => {
		const { sheets, live: now } = work();
		if (view === 'sheet' && now?.focus && follow && now.focus.page < (sheets?.length ?? 0))
			page = now.focus.page;
		drawPicks();
		const s = sheets?.[page];
		if (!sheetPaper || !s)
			return;
		const key = `${id}/${page}/${s.at}`;
		if (key !== sheetShown) {
			sheetShown = key;
			sheetPaper.load(sheetUrl(key, 'sheet', { index: page }));
		}
		const spot = now?.focus && follow && now.focus.page === page ? JSON.stringify(now.focus) : '';
		if (spot === focused)
			return;
		focused = spot;
		if (spot) {
			const paperNow = sheetPaper;
			void sheetUrl(key, 'sheet', { index: page }).then(() => requestAnimationFrame(() => paperNow.focus(now!.focus!.box)));
		}
		else if (!now) {
			sheetPaper.fit();
		}
	};
	const drawLive = live(liveBar, () => [work().live, work().live && view === work().live!.where, state.chat.busy], () => {
		const l = work().live;
		if (!l)
			return [];
		const away = view !== l.where;
		return [
			h('i', { class: 'pulse' }),
			h('div', {}, h('b', {}, l.where === 'code' || !l.total ? l.title : `第 ${Math.min(l.done + 1, l.total)} 块，共 ${l.total} 块：${l.title}`), l.why && h('span', {}, l.why)),
			away && h('button', { class: 'soft', onclick: () => {
				follow = true;
				view = l.where;
				update();
			} }, '跟着看'),
			l.where === 'sheet' && l.total > 1 && h('div', { class: 'bar' }, h('i', { style: `width: ${100 * l.done / l.total}%` })),
		];
	});
	const drawFlat = live(flatBox, () => work().board && [work().board!.size, work().board!.parts, work().board!.words, work().board!.tracks.length, Math.round(work().board!.tracks.reduce((n, t) => n + t[0] * 3 + t[3] + t[4], 0))], () => {
		const b = work().board;
		if (!b)
			return [];
		map = flat(b, (p) => {
			picked = p;
			lit = { refs: p ? [p.ref] : [] };
			tour = -1;
			update();
		}, !!work().live);
		map.layers(layers);
		return [map.node];
	});
	const drawParts = live(partsBox, () => [work().board?.parts, picked?.ref], () => {
		const groups = Map.groupBy(work().board?.parts ?? [], p => p.group);
		return [...groups].map(([g, list]) => h('section', {}, h('h3', {}, g), h('div', { class: 'tiles' }, [...Map.groupBy(list, p => `${p.name}|${p.value ?? ''}|${p.what}`).values()].map(same => h('button', { 'aria-pressed': String(same.some(p => p.ref === picked?.ref)), 'onclick': () => {
			picked = same[0];
			lit = { refs: same.map(p => p.ref) };
			view = 'flat';
			update();
		} }, h('b', {}, same[0]!.name, same.length > 1 && h('i', {}, `×${same.length}`)), h('span', {}, same[0]!.what), h('small', {}, [same[0]!.value, same.map(p => p.ref).slice(0, 4).join(' ') + (same.length > 4 ? '…' : '')].filter(Boolean).join(' · ')))))));
	});
	const drawCompare = live(compareBox, () => [view === 'compare', work().before?.url, work().play?.url], () => {
		if (view !== 'compare' || !work().before)
			return [];
		frame2.src = `${work().before!.url}${embed()}`;
		const after = h('iframe', { title: '真板子', sandbox: 'allow-scripts', src: `${work().play!.url}${embed()}` });
		return [h('figure', {}, frame2, h('figcaption', {}, '一开始的示意图')), h('figure', {}, after, h('figcaption', {}, '画出来的真板子'))];
	});
	const drawCard2 = live(cardBox, () => [view === 'card', work().card, work().name, work().sheets?.[0]?.at, !!work().board?.photo, !!work().play, state.chat.busy], () => (view === 'card' && work().card ? workCard(work(), { say: t => void say(t), share: () => void share() }) : []));
	const doneCode = () => [h('p', {}, '这就是板子上跑的程序，已经写好了，不用改。', h('button', { class: 'soft', onclick: async () => {
		await navigator.clipboard.writeText(work().firmware ?? '');
		toast('复制好了');
	} }, '复制')), h('pre', {}, work().firmware ?? '')];
	const drawDraft = live(codeBox, () => [work().draft, work().firmware], () => {
		const { draft } = work();
		if (draft)
			requestAnimationFrame(() => (codeBox.scrollTop = codeBox.scrollHeight));
		return draft ? [h('pre', { class: 'writing' }, draft)] : doneCode();
	});

	// 带我认识：一组一组点亮，讲它干什么
	const area = (p: ViewPart) => (p.box![2] - p.box![0]) * (p.box![3] - p.box![1]);
	/** 一组里大件是主角，先讲它 */
	const groupsOf = () => [...Map.groupBy((work().board?.parts ?? []).filter(p => p.box), p => p.group)].map(([g, list]) => [g, list.sort((a, b) => area(b) - area(a))] as const);
	function startTour(): void {
		view = 'flat';
		tour = 0;
		picked = undefined;
		lit = { refs: groupsOf()[0]?.[1].map(p => p.ref) ?? [] };
		update();
	}
	const drawCard = live(card, () => [view, tour, picked?.ref], () => {
		const groups = groupsOf();
		const close = h('button', { 'class': 'ghost', 'aria-label': '关上', 'onclick': () => {
			tour = -1;
			picked = undefined;
			lit = { refs: [] };
			update();
		} }, icon('cross'));
		if (tour >= 0 && groups[tour]) {
			const [g, list] = groups[tour]!;
			const move = (d: number) => {
				tour += d;
				lit = { refs: groups[tour]?.[1].map(p => p.ref) ?? [] };
				if (tour >= groups.length)
					tour = -1;
				update();
			};
			const kinds = [...new Map(list.map(p => [p.name, p])).values()];
			return [close, h('small', {}, `${tour + 1} / ${groups.length}`), h('b', {}, g), h('ul', {}, kinds.slice(0, 4).map(p => h('li', {}, p.what || p.name))), h('div', { class: 'line' }, h('button', { class: 'soft', disabled: tour === 0, onclick: () => move(-1) }, '上一个'), h('button', { class: 'main', onclick: () => move(1) }, tour === groups.length - 1 ? '看完了' : '下一个'))];
		}
		if (picked) {
			return [close, h('small', {}, picked.group), h('b', {}, picked.name), h('p', {}, picked.what), h('small', {}, [picked.ref, picked.value, picked.lcsc && `立创编号 ${picked.lcsc}`].filter(Boolean).join(' · ')), work().play?.real && h('button', { class: 'link', onclick: () => {
				view = 'play';
				update();
				tell('mark', picked!.ref);
				setTimeout(() => tell('mark'), 6000);
			} }, '在 3D 里看它')];
		}
		return [];
	});

	const onMessage = (e: MessageEvent) => {
		if (!stage.isConnected) {
			window.removeEventListener('message', onMessage);
			return;
		}
		const m = e.data as { magpie?: boolean; type?: string; data?: string; state?: string; text?: string };
		if (e.source !== frame.contentWindow || !m?.magpie)
			return;
		if (m.type === 'photo' && typeof m.data === 'string' && m.data.startsWith('data:image/'))
			void savePhoto(m.data);
		if (m.type === 'status' && m.state === 'error')
			toast(`试玩出错了：${m.text}`, true);
		if (m.type === 'status' && m.state === 'running') {
			tell('night', night);
			tell('spin', spin);
		}
	};
	window.addEventListener('message', onMessage);
	async function savePhoto(data: string): Promise<void> {
		const img = new Image();
		img.src = data;
		await img.decode();
		const canvas = document.createElement('canvas');
		canvas.width = img.naturalWidth || 1200;
		canvas.height = (img.naturalHeight || 900) + 90;
		const c = canvas.getContext('2d')!;
		const dark = night || darkUi();
		c.fillStyle = dark ? '#1c1c20' : '#f0f0f2';
		c.fillRect(0, 0, canvas.width, canvas.height);
		c.drawImage(img, 0, 0);
		c.fillStyle = dark ? '#f1efe9' : '#19191b';
		c.font = '600 30px "Microsoft YaHei UI", sans-serif';
		c.fillText(work().name, 32, canvas.height - 38);
		c.fillStyle = dark ? '#a5a3a0' : '#5f5f66';
		c.font = '20px "Microsoft YaHei UI", sans-serif';
		c.textAlign = 'right';
		c.fillText('用灵鹊做的', canvas.width - 32, canvas.height - 38);
		h('a', { href: canvas.toDataURL('image/png'), download: `${work().name}.png` }).click();
		toast('照片存到「下载」里了');
	}

	const node = h('main', { class: 'studio' }, h('header', { class: 'top' }, name, rail, tools), left, stage);

	let busyBefore = false;
	let stepBefore = work().step;
	function update(): void {
		if (state.work?.id !== id)
			return;
		const light = ledOf(work().gift);
		node.style.setProperty('--lamp', light?.startsWith('conic') ? '#c9b8ff' : light ?? '#ffe3b8');
		if (document.activeElement !== name)
			name.value = work().name;
		const resting = !work().working && !state.chat.busy;
		if (resting)
			follow = true;
		else
			cheered ??= '';
		// 边画边看：灵鹊在画哪就看哪
		const now = work().live;
		if (now && follow && (now.where !== 'sheet' || hasSheet()))
			view = now.where;
		// 做到一个新地步，把作品卡亮出来
		if (resting && !now && work().card && work().card!.milestone !== cheered) {
			if (cheered !== undefined) {
				view = 'card';
				cheer(stage);
			}
			cheered = work().card!.milestone;
		}
		if (work().check && work().check!.at !== checked) {
			checked = work().check!.at;
			if (!work().check!.problems.some(p => p.level === 'stop'))
				cheer(stage);
		}
		if (work().play?.url !== played && !work().draft) {
			played = work().play?.url;
			if (view === 'code' && follow)
				view = 'play';
		}
		if (work().step !== stepBefore) {
			stepBefore = work().step;
			step.classList.add('turn');
			setTimeout(() => step.classList.remove('turn'), 700);
		}
		stage.classList.toggle('scan', work().step === 'check' && !!work().working);
		if ((view === 'flat' && !placed()) || (['parts', 'compare'].includes(view) && !work().board))
			view = 'play';
		if ((view === 'card' && !work().card) || (view === 'code' && !work().draft && !work().firmware))
			view = 'play';
		if (view === 'play' && !work().play && !work().gift && hasSheet())
			view = 'sheet';
		tabStep.textContent = STEP[work().step];
		tabStep.setAttribute('aria-selected', String(tab === 'step'));
		tabChat.setAttribute('aria-selected', String(tab === 'chat'));
		step.hidden = tab !== 'step';
		chat.hidden = tab !== 'chat';
		autoBox.checked = state.chat.auto;
		playBox.hidden = view !== 'play';
		sheetBox.hidden = view !== 'sheet';
		empty.hidden = view !== 'play' || !!work().play || !!work().gift;
		flatBox.hidden = view !== 'flat';
		partsBox.hidden = view !== 'parts';
		compareBox.hidden = view !== 'compare';
		codeBox.hidden = view !== 'code';
		cardBox.hidden = view !== 'card';
		liveBar.hidden = !now;
		card.hidden = view !== 'flat' || (tour < 0 && !picked);
		for (const draw of [drawRail, drawTools, drawStepPane, drawLog, drawSend, drawSheet, drawViews, drawControls, drawPlay, drawFlat, drawParts, drawCompare, drawDraft, drawCard, drawCard2, drawLive])
			draw();
		drawBurn?.();
		if (view === 'flat')
			map?.light(lit.refs, lit.at);
		// 长活做完，窗口不在前面就响一声提醒
		const busy = !!work().working || state.chat.busy;
		if (busyBefore && !busy && document.hidden && Notification.permission === 'granted')
			new Notification('灵鹊', { body: work().failed?.title ?? `「${work().name}」做好了，来看看` }).onclick = () => window.focus();
		busyBefore = busy;
	}
	if (!work().gift || state.env.ai)
		tab = 'chat';
	return { node, update, point: (refs) => {
		if (!work().board)
			return;
		view = 'flat';
		picked = undefined;
		tour = -1;
		lit = { refs };
		update();
	} };
}

/** 对话里只用得到段落、列表、粗体 */
function prose(text: string): HTMLElement[] {
	const inline = (t: string) => t.split(/(\*\*[^*]+\*\*|`[^`]+`)/).map(p => (p.startsWith('**') ? h('b', {}, p.slice(2, -2)) : p.startsWith('`') && p.length > 2 ? h('code', {}, p.slice(1, -1)) : p));
	const out: HTMLElement[] = [];
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		if (!line)
			continue;
		const item = /^(?:[-*•]|\d+[.、])\s+(\S.*)$/.exec(line);
		if (item) {
			let list = out.at(-1);
			if (list?.tagName !== 'UL')
				out.push(list = h('ul'));
			list.append(h('li', {}, ...inline(item[1]!)));
		}
		else {
			out.push(h('p', {}, ...inline(line.replace(/^#+\s*/, ''))));
		}
	}
	return out;
}
