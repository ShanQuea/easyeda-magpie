import type { OwnPart } from '@jlc-magpie/agent';
import type { PastedPart } from '../shared/parts';
import { pastedParts } from '../shared/parts';
import { call } from './api';
import { h, icon, live, toast } from './dom';

interface Mine { items: OwnPart[]; notes?: string }
interface Found { lcsc: string; mpn?: string; manufacturer?: string; package?: string; stock?: number }

const say = (error: unknown) => toast(error instanceof Error ? error.message : String(error), true);

export function partsPage(): { node: HTMLElement; update: () => void } {
	let mine: Mine = { items: [] };
	let loaded = false;
	let found: Found[] | undefined;
	let busy = false;
	/** 清单变了就加一，重画列表 */
	let version = 0;
	let saving = Promise.resolve();
	const has = (lcsc: string) => mine.items.some(p => p.lcsc === lcsc);
	/** 一次存一份，后改的不会被先发的盖掉 */
	const save = () => {
		saving = saving.then(() => call('partsSave', mine)).then(() => {}, say);
		return saving;
	};
	const named = (p: Found): OwnPart => ({ lcsc: p.lcsc, ...p.mpn && { mpn: p.mpn }, ...p.package && { package: p.package } });

	const words = h('input', { 'type': 'search', 'aria-label': '型号或立创编号', 'placeholder': '型号或立创编号，也能粘贴一整张清单', 'maxlength': 80 });
	const go = h('button', { class: 'main' }, '查一下');
	const results = h('div', {});
	const list = h('div', {});
	const notes = h('textarea', { 'aria-label': '选型偏好', 'rows': 3, 'maxlength': 4000, 'placeholder': '比如：电阻电容用 0603；稳压优先 AMS1117', 'onchange': () => {
		mine.notes = notes.value.trim() || undefined;
		void save();
	} });

	async function lookUp(data: { keyword: string } | { codes: string[] }): Promise<Found[]> {
		busy = true;
		update();
		try {
			return (await call<{ parts: Found[] }>('partsFind', data)).parts;
		}
		finally {
			busy = false;
			update();
		}
	}

	async function addAll(pasted: PastedPart[]): Promise<void> {
		const fresh = pasted.filter(p => !has(p.lcsc));
		const known = new Map((fresh.length ? await lookUp({ codes: fresh.map(p => p.lcsc) }).catch(() => []) : []).map(p => [p.lcsc, p]));
		for (const p of pasted) {
			const old = mine.items.find(x => x.lcsc === p.lcsc);
			if (old)
				Object.assign(old, p);
			else
				mine.items.push({ ...named(known.get(p.lcsc) ?? p), ...p });
		}
		found = undefined;
		words.value = '';
		version++;
		update();
		await save();
		const blank = fresh.filter(p => !known.has(p.lcsc)).length;
		toast(`记下 ${pasted.length} 种${blank ? `，其中 ${blank} 种没查到型号` : ''}`);
	}

	async function search(): Promise<void> {
		const text = words.value.trim();
		if (!text || busy)
			return;
		const pasted = pastedParts(text);
		if (pasted.length > 1 || pasted[0]?.qty !== undefined)
			return addAll(pasted);
		found = await lookUp({ keyword: text });
	}

	words.addEventListener('paste', (e) => {
		const pasted = pastedParts(e.clipboardData?.getData('text') ?? '');
		if (pasted.length > 1 && !busy) {
			e.preventDefault();
			void addAll(pasted).catch(say);
		}
	});

	const drawResults = live(results, () => [found, busy, mine.items.map(p => p.lcsc)], () => {
		if (busy)
			return [h('p', { class: 'soft' }, '正在查…')];
		if (!found)
			return [];
		if (!found.length)
			return [h('p', { class: 'soft' }, '没查到，换个型号或编号试试。')];
		return [h('table', { class: 'parts' }, ...found.map(p => h('tr', {}, h('td', {}, h('b', {}, p.mpn ?? p.lcsc), h('small', {}, [p.lcsc, p.manufacturer].filter(Boolean).join('，'))), h('td', {}, p.package ?? ''), h('td', {}, p.stock === undefined ? '' : p.stock > 0 ? `库存 ${p.stock}` : '缺货'), h('td', {}, has(p.lcsc)
			? '已登记'
			: h('button', { class: 'soft', onclick: () => {
					mine.items.push(named(p));
					version++;
					update();
					void save();
				} }, '加上')))))];
	});
	const drawList = live(list, () => [loaded, version], () => {
		if (!loaded)
			return [];
		if (!mine.items.length)
			return [h('p', { class: 'soft' }, '还没有登记。')];
		return [h('table', { class: 'parts' }, ...mine.items.map((p) => {
			const name = p.mpn ?? p.lcsc;
			const qty = h('input', { 'type': 'number', 'min': 0, 'step': 1, 'value': p.qty, 'placeholder': '数量', 'aria-label': `${name} 的数量`, 'onchange': () => {
				if (!qty.checkValidity())
					return void qty.reportValidity();
				p.qty = qty.value === '' ? undefined : Number(qty.value);
				void save();
			} });
			const note = h('input', { 'type': 'text', 'maxlength': 200, 'value': p.note, 'placeholder': '备注', 'aria-label': `${name} 的备注`, 'onchange': () => {
				p.note = note.value.trim() || undefined;
				void save();
			} });
			return h('tr', {}, h('td', {}, h('b', {}, name), h('small', {}, [p.mpn && p.lcsc, p.package].filter(Boolean).join('，'))), h('td', {}, qty), h('td', { class: 'wide' }, note), h('td', {}, h('button', { 'class': 'ghost', 'title': '去掉', 'aria-label': `去掉 ${name}`, 'onclick': () => {
				mine.items = mine.items.filter(x => x !== p);
				version++;
				update();
				void save();
			} }, icon('cross'))));
		}))];
	});
	function update(): void {
		go.disabled = busy;
		drawResults();
		drawList();
	}
	void call<Mine>('parts').then((p) => {
		mine = p;
		notes.value = p.notes ?? '';
		loaded = true;
		update();
	}, say);
	return { node: h('main', { class: 'page' }, h('div', { class: 'column' }, h('h1', {}, '我的料'), h('p', { class: 'soft' }, '手上有的料记在这儿，灵鹊选型时先用你有的。'), h('form', { class: 'line', onsubmit: (e: Event) => {
		e.preventDefault();
		void search().catch(say).finally(update);
	} }, words, go), results, h('h2', {}, '已登记'), list, h('h2', {}, '选型偏好'), notes)), update };
}
