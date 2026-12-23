import type { ChannelView } from '../server/channels';
import { act, call, state } from './api';
import { h, icon, sheet, toast } from './dom';

interface Choice { channel: string; model: string; reasoning?: string; vision?: boolean }
interface Role { id: string; name: string; duty: string; fallback: string; now?: Choice }
interface Team { roles: Role[]; channels: ChannelView[]; efforts: string[]; sameVendor: boolean }
interface Preset { id: string; name: string; kind: ChannelView['kind']; baseUrl: string; model: string }

const PLAIN: Record<string, string> = {
	designer: '拿主意、画图、连线都是它。用你手上最强的模型。',
	reviewer: '不参与设计，只管挑错。换一家的模型看得更全。',
	reader: '专门读零件说明书。便宜、读得快的就行。',
	vision: '主设计师看不了图片时，替它看图。',
};
const EMPTY: Record<string, string> = { designer: '还没选，灵鹊没法干活', reviewer: '不配也行，就是没人复查', reader: '不配就由主设计师自己读', vision: '不配就由主设计师自己看' };
const EFFORT: Record<string, string> = { minimal: '几乎不想', low: '想一下', medium: '适中', high: '多想想', xhigh: '想透' };
const KIND: Array<[ChannelView['kind'], string]> = [['openai', 'OpenAI 兼容（多数国内厂商、中转站）'], ['responses', 'OpenAI Responses'], ['anthropic', 'Anthropic']];
const why = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function aiPage(): { node: HTMLElement; update: () => void } {
	const shops = h('div', { class: 'shops' });
	const crew = h('div', { class: 'crew' });

	async function test(c: { id?: string }, model: string, said: HTMLElement): Promise<void> {
		said.className = 'said';
		said.textContent = `正在跟 ${model} 说句话…`;
		const out = await call<{ ok: boolean; latency: number; error?: string }>('channelTest', { ...c, model }).catch(e => ({ ok: false, latency: 0, error: why(e) }));
		said.className = `said ${out.ok ? 'good' : 'bad'}`;
		said.textContent = out.ok ? `${model} 通了，${(out.latency / 1000).toFixed(1)} 秒回话` : `没通：${out.error}`;
	}

	function shop(c: ChannelView): HTMLElement {
		const said = h('p', { 'class': 'said', 'aria-live': 'polite' });
		const jobs = (m: string) => c.usedBy.filter(u => u.model === m).map(u => u.name).join('、');
		const list = [...c.enabled].sort((a, b) => Number(!!jobs(b)) - Number(!!jobs(a)));
		return h('section', { class: 'shop' }, h('header', {}, h('div', {}, h('h3', {}, c.name), h('small', {}, `${c.host}${c.key ? `，密钥 ${c.key}` : ''}`)), h('div', { class: 'line' }, h('button', { class: 'soft', disabled: !list.length, onclick: () => test({ id: c.id }, list[0]!, said) }, '测一下'), h('button', { class: 'soft', onclick: () => void edit(c) }, '修改'))), h('div', { class: 'chips' }, list.slice(0, 8).map(m => h('span', { class: jobs(m) ? 'on' : '' }, m, jobs(m) && h('em', {}, jobs(m)))), list.length > 8 && h('span', {}, `还有 ${list.length - 8} 个`), !list.length && h('span', {}, '还没勾模型')), said);
	}

	/** 加一家或改一家，同一张表 */
	async function edit(c?: ChannelView): Promise<void> {
		const body = h('div', {});
		const presets = c ? [] : await call<Preset[]>('presets').catch(() => []);
		const { close, box } = sheet(c ? `修改 ${c.name}` : '接入一家 AI', body);
		let preset = presets[0];
		const picked = new Set(c?.enabled);
		let all = [...new Set([...c?.enabled ?? [], ...c?.models ?? []])];
		const name = h('input', { type: 'text', maxlength: 60, value: c?.name ?? '' });
		const key = h('input', { type: 'password', autocomplete: 'off', placeholder: c?.key ? `现在是 ${c.key}，留空不变` : '把密钥贴在这里' });
		const url = h('input', { type: 'text', value: c?.baseUrl ?? '', placeholder: 'https://…/v1', spellcheck: 'false' });
		const kind = h('select', {}, KIND.map(([v, t]) => h('option', { value: v, selected: v === c?.kind }, t)));
		const proxy = h('input', { type: 'text', value: c?.proxy ?? '', placeholder: '跟随全局；填 off 直连，或 127.0.0.1:7890', spellcheck: 'false' });
		const find = h('input', { 'type': 'search', 'placeholder': '搜模型，或直接写名字加上', 'aria-label': '搜模型' });
		const rows = h('div', { class: 'models' });
		const count = h('small', {});
		const said = h('p', { 'class': 'said', 'aria-live': 'polite' });
		const data = () => ({ id: c?.id, preset: preset?.id, name: name.value, kind: kind.value, baseUrl: url.value, apiKey: key.value, proxy: proxy.value, enabled: [...picked], models: all });
		const drawModels = () => {
			const q = find.value.trim();
			const seen = all.filter(m => m.toLowerCase().includes(q.toLowerCase())).slice(0, 300);
			count.textContent = picked.size ? `勾了 ${picked.size} 个` : '';
			rows.replaceChildren(...seen.map((m) => {
				const box = h('input', { type: 'checkbox', checked: picked.has(m), onchange: () => {
					box.checked ? picked.add(m) : picked.delete(m);
					count.textContent = picked.size ? `勾了 ${picked.size} 个` : '';
				} });
				const job = c?.usedBy.filter(u => u.model === m).map(u => u.name).join('、');
				return h('label', {}, box, h('span', {}, m), job && h('small', {}, `${job}在用`));
			}), ...q && !all.includes(q)
				? [h('button', { type: 'button', class: 'link', onclick: () => {
						all = [q, ...all];
						picked.add(q);
						find.value = '';
						drawModels();
					} }, `加上「${q}」`)]
				: [], ...!seen.length && !q ? [h('p', { class: 'soft' }, c ? '点「重新读取」看看这一家有哪些模型。' : '填好密钥，就能看到这一家有哪些模型。')] : []);
		};
		find.addEventListener('input', drawModels);
		find.addEventListener('keydown', e => e.key === 'Enter' && e.preventDefault());
		const pull = async () => {
			said.className = 'said';
			said.textContent = '正在问这一家有哪些模型…';
			try {
				const { models } = await call<{ models: Array<string | { id: string }> }>('channelModels', data());
				const ids = models.map(m => (typeof m === 'string' ? m : m.id));
				all = [...new Set([...picked, ...ids])];
				if (!picked.size && preset?.model && ids.includes(preset.model))
					picked.add(preset.model);
				said.textContent = `一共 ${ids.length} 个，勾上要用的。`;
			}
			catch (error) {
				said.className = 'said bad';
				said.textContent = `没读到：${why(error)}。也可以直接写模型名字加上。`;
			}
			drawModels();
		};
		key.addEventListener('change', () => key.value.trim() && url.value.trim() && void pull());
		const more = h('details', { open: !!c }, h('summary', {}, '地址、接口和代理'), h('div', { class: 'form' }, h('label', {}, '地址', url), h('label', {}, '接口', kind), h('label', {}, '代理', proxy)));
		const tiles = h('div', { class: 'pills' });
		const choose = (p: Preset) => {
			preset = p;
			[...tiles.children].forEach((b, i) => b.setAttribute('aria-pressed', String(presets[i] === p)));
			name.value = p.name;
			url.value = p.baseUrl;
			kind.value = p.kind;
			more.open = p.id === 'custom';
			picked.clear();
			all = [];
			drawModels();
		};
		tiles.append(...presets.map(p => h('button', { 'type': 'button', 'aria-pressed': 'false', 'onclick': () => choose(p) }, p.name || '别的')));
		if (preset)
			choose(preset);
		const save = h('button', { class: 'main' }, c ? '保存' : '接上');
		const drop = c && h('button', { type: 'button', class: 'link bad', onclick: async () => {
			if (!drop!.dataset.sure) {
				drop!.dataset.sure = '1';
				drop!.textContent = c.usedBy.length ? `${c.usedBy.map(u => u.name).join('、')}会空出来，再点一次删除` : '再点一次删除';
				return;
			}
			if (await act('channelDrop', { id: c.id })) {
				close();
				toast(`${c.name}删掉了`);
				void load();
			}
		} }, '删除这一家');
		const form = h('form', { class: 'editor', onsubmit: async (e: Event) => {
			e.preventDefault();
			save.disabled = true;
			try {
				await call('channelSave', data());
				close();
				toast(c ? '改好了，下一句话开始用' : `${name.value}接上了`);
				void load();
			}
			catch (error) {
				said.className = 'said bad';
				said.textContent = why(error);
			}
			save.disabled = false;
		} }, h('div', { class: 'form' }, presets.length > 0 && tiles, h('label', {}, '名字', name), h('label', {}, '密钥', key), more), h('div', { class: 'choose' }, h('div', { class: 'line' }, h('h3', {}, '用哪些模型'), count, h('button', { type: 'button', class: 'link', onclick: () => void pull() }, '重新读取')), find, rows), said, h('footer', {}, drop, h('button', { type: 'button', class: 'soft', onclick: () => {
			const model = [...picked][0];
			if (model)
				return void test(data(), model, said);
			said.className = 'said bad';
			said.textContent = '先勾一个模型再测。';
		} }, '测一下'), save));
		body.replaceChildren(form);
		box.classList.add('wide');
		drawModels();
		if (c)
			void pull();
		else
			key.focus();
	}

	function role(r: Role, team: Team): HTMLElement {
		const { now } = r;
		const value = (c: string, m: string) => JSON.stringify([c, m]);
		const model = h('select', { 'aria-label': `${r.name}用哪个模型` }, h('option', { value: '' }, r.id === 'designer' ? '选一个模型' : '不配'), team.channels.map(c => h('optgroup', { label: c.name }, c.enabled.map(m => h('option', { value: value(c.id, m), selected: now?.channel === c.id && now.model === m }, m)))));
		const effort = h('select', { 'aria-label': `${r.name}想多久` }, h('option', { value: '' }, '默认'), team.efforts.map(e => h('option', { value: e, selected: e === now?.reasoning }, EFFORT[e] ?? e)));
		const sees = h('input', { type: 'checkbox', checked: now?.vision !== false });
		const save = async () => {
			const [channel, name] = model.value ? JSON.parse(model.value) as [string, string] : ['', ''];
			if (!name && r.id === 'designer')
				return void load();
			const effortful = team.channels.find(c => c.id === channel)?.kind !== 'anthropic';
			if (await act('role', { id: r.id, channel, model: name, effort: effortful ? effort.value : '', vision: sees.checked }))
				toast(name ? `${r.name}换成 ${name}，下一句话开始用` : `${r.name}空出来了`);
			void load();
		};
		for (const x of [model, effort, sees])
			x.addEventListener('change', () => void save());
		const thinks = now && team.channels.find(c => c.id === now.channel)?.kind !== 'anthropic';
		return h('section', { class: now ? 'on' : '' }, h('h3', {}, r.name), h('p', {}, PLAIN[r.id] ?? r.duty), model, now ? h('div', { class: 'line' }, thinks && h('label', { class: 'mini' }, '想多久', effort), r.id === 'designer' && h('label', { class: 'switch' }, sees, '看得了图片')) : h('small', {}, EMPTY[r.id] ?? r.fallback), r.id === 'reviewer' && team.sameVendor && h('small', { class: 'warn' }, '和主设计师是同一家，容易一起看漏，能换一家更好。'));
	}

	async function load(): Promise<void> {
		const team = await call<Team>('team').catch(() => undefined);
		if (!team) {
			shops.replaceChildren(h('p', { class: 'bad' }, '配置文件读不出来。到「设置」里点「更多设置」看看。'));
			return;
		}
		shops.replaceChildren(...team.channels.length ? team.channels.map(shop) : [h('div', { class: 'none' }, h('p', {}, '还没接 AI。去一家的网站注册，新建一个 API Key，贴过来就能用。费用由那一家收，密钥只存在这台电脑上。'), h('button', { class: 'main', onclick: () => void edit() }, '接入一家 AI'))]);
		crew.replaceChildren(...team.channels.length ? team.roles.map(r => role(r, team)) : [h('p', { class: 'soft' }, '先接上一家，再给它们分工。')]);
	}
	void load();
	let ai = state.env.aiName;
	return { node: h('main', { class: 'page' }, h('div', { class: 'column' }, h('header', {}, h('h1', {}, 'AI'), h('button', { class: 'soft', onclick: () => void edit() }, icon('plus'), '接入一家')), shops, h('h2', {}, '谁干什么'), h('p', { class: 'lead' }, '四个角色可以各用各的模型，只配主设计师也能干活。命令行里的灵鹊用的是同一份设置。'), crew)), update: () => {
		if (ai !== state.env.aiName) {
			ai = state.env.aiName;
			void load();
		}
	} };
}
