import type { DatasheetDocument, DatasheetPage, PartApplicability } from './documents';

export interface DatasheetPassage {
	page: number;
	text: string;
}

export interface DatasheetSearchResult {
	passages: DatasheetPassage[];
	/** 问题里要紧、但全文都没出现过的词 */
	notFound: string[];
	coverage: number;
	/** 各段所在的页，最对得上的在前 */
	ranked: number[];
}

export interface DatasheetSearchOptions {
	maxPassages?: number;
	maxChars?: number;
	partNumber?: string;
	find?: string[];
}

const SAME: string[][] = [
	['absolute maximum', 'maximum rating', '极限参数', '极限值', '绝对最大', '最大额定'],
	['supply voltage', 'input voltage', 'operating voltage', 'supply range', 'input supply', '工作电压', '供电电压', '输入电压', '电源电压', '供电范围'],
	['output voltage', '输出电压'],
	['output current', 'load current', 'drive current', 'source current', 'sink current', '输出电流', '负载电流', '驱动电流', '驱动能力', '拉电流', '灌电流'],
	['quiescent', 'supply current', 'operating current', 'current consumption', 'power consumption', 'standby current', '静态电流', '工作电流', '功耗', '电流消耗', '待机电流'],
	['dropout', '压差', '跌落电压'],
	['current limit', 'short circuit', 'overcurrent', '限流', '短路保护', '过流'],
	['charge current', 'charging current', 'charge', 'charging', '充电电流', '充电'],
	['capacitor', 'capacitance', 'bypass', 'decoupling', '电容', '旁路', '去耦', '退耦'],
	['resistor', 'resistance', '电阻', '阻值'],
	['inductor', 'inductance', '电感'],
	['diode', 'schottky', '二极管', '肖特基'],
	['pull-up', 'pull up', 'pullup', 'pulled up', '上拉'],
	['pull-down', 'pull down', 'pulldown', '下拉'],
	['pin function', 'pin description', 'pin configuration', 'pin definition', 'pinout', 'terminal function', '引脚功能', '管脚说明', '引脚说明', '引脚定义', '管脚定义', '管脚描述', '引脚描述', '引脚排列'],
	['enable', 'shutdown', '使能', '关断'],
	['feedback', 'reference voltage', 'vref', '反馈', '基准电压', '参考电压'],
	['reset', 'power-on reset', '复位'],
	['boot', 'strapping', 'download mode', '启动模式', '下载模式', 'strapping 管脚', '启动配置'],
	['temperature', 'thermal', 'junction', 'heat', '温度', '热阻', '散热', '结温'],
	['thermistor', 'ntc', '热敏电阻'],
	['layout', 'pcb design', 'placement', '布局', '布板', '走线', 'pcb设计'],
	['antenna', 'keep-out', 'keepout', 'clearance', '天线', '净空', '禁布'],
	['land pattern', 'footprint', 'recommended pad', 'solder pad', 'package outline', 'package dimension', '焊盘', '封装尺寸', '推荐封装', '封装外形'],
	['typical application', 'application circuit', 'application schematic', 'reference design', 'reference schematic', '典型应用', '应用电路', '参考设计', '外围设计', '原理图'],
	['frequency', 'clock', '频率', '时钟'],
	['crystal', 'oscillator', '晶振', '晶体', '振荡'],
	['address', 'slave address', '从机地址', '器件地址', '地址'],
	['threshold', 'logic level', 'high-level input', 'low-level input', 'vih', 'vil', '阈值', '门限', '逻辑电平', '高电平', '低电平'],
	['timing', 'delay', 'setup time', '时序', '延时', '延迟'],
	['sequence', 'power-up', 'power up', 'power-on', '上电', '时序要求'],
	['esd', 'surge', '静电', '浪涌'],
	['battery', '电池'],
	['formula', 'equation', 'calculate', 'calculated', 'determined by', '公式', '计算'],
	['unused', 'not used', 'floating', 'left open', 'unconnected', 'no connect', '不用', '悬空', '不使用', '未使用', '不接'],
	['series', '串联', '串接'],
	['parallel', '并联'],
	['ground', 'gnd', 'vss', '接地', '地线'],
	['interrupt', '中断'],
	['wake', 'sleep', '唤醒', '睡眠', '休眠'],
	['duty', 'pwm', '占空比'],
	['gain', '增益'],
	['accuracy', 'tolerance', '精度', '误差'],
	['trickle', 'precharge', 'pre-charge', '涓流', '预充'],
	['overcharge', 'over-charge', '过充'],
	['overdischarge', 'over-discharge', '过放'],
	['astable', 'free-running', '非稳态', '无稳态', '多谐振荡'],
	['monostable', 'one-shot', '单稳态'],
	['rating', 'rated', '额定'],
	['strapping pin', 'boot mode', 'spi boot', '启动模式', 'strapping'],
	['drive', 'driver', '驱动'],
	['noise', 'ripple', '噪声', '纹波'],
	['soft start', 'soft-start', '软启动'],
	['efficiency', '效率'],
	['shield', '屏蔽'],
	['differential', '差分'],
	['impedance', '阻抗'],
];

const COMMON: string[][] = [
	['voltage', '电压'],
	['current', '电流'],
	['output', '输出'],
	['input', '输入'],
	['power', 'supply', '电源', '供电'],
	['pin', 'terminal', '引脚', '管脚', '脚'],
	['circuit', 'schematic', '电路'],
	['mode', '模式'],
	['range', '范围'],
	['detection', 'detect', '检测'],
	['protection', 'protect', '保护'],
	['ambient', '环境'],
	['source', 'sourcing', '拉电流'],
	['sink', 'sinking', '灌电流'],
	['level', '电平'],
	['operating', '工作'],
	['package', '封装'],
	['size', 'dimension', '尺寸'],
];

const STOP = new Set(('a an and any are as at be been but by can could do does for from had has have how if in into is it its like may me must need needs needed no not of on only or our out over per should so some such than that the their them then there these they this to under up use used using very via was we what when where which while who why will with without would you your '
	+ 'please part device chip datasheet document manual value values required requirement requirements recommended recommendation minimum maximum min max typical connection connections connected connect external design specific exact give given including state whether component components').split(' '));
const STOP_CJK = new Set(['多少', '怎么', '如何', '什么', '需要', '是否', '哪些', '这个', '那个', '应该', '可以', '要求', '推荐', '建议', '连接', '必须', '几个', '是多', '少是', '怎样', '能否', '以及', '还是', '一个', '芯片', '器件', '手册', '时候', '接法', '么接', '要接', '外部', '最大', '最小', '典型']);

interface Term { label: string; weight: number; forms: string[]; hits: RegExp[] }

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const flat = (s: string) => s.normalize('NFKC').toLowerCase();

function matcher(form: string): RegExp {
	const text = flat(form);
	if (/[\u4E00-\u9FFF]/.test(text))
		return new RegExp([...text.replace(/\s+/g, '')].map(escape).join('\\s*'), 'g');
	const body = text.split(/[\s-]+/).map(escape).join('[\\s-]*');
	return new RegExp(`(?<![a-z0-9])${body}(?:s|es|ed|ing)?(?![a-z0-9])`, 'g');
}

function termsOf(question: string, find: string[] = []): Term[] {
	let rest = ` ${flat(question)} `;
	const terms: Term[] = [];
	const add = (label: string, weight: number, forms: string[]) => {
		if (!terms.some(t => t.label === label))
			terms.push({ label, weight, forms, hits: forms.map(matcher) });
	};
	for (const word of find)
		add(word, 3, [word]);
	for (const m of question.matchAll(/(?<![A-Za-z0-9])[A-Z][A-Z0-9_/+#-]*[A-Z0-9](?![A-Za-z])/g)) {
		if (!STOP.has(m[0].toLowerCase())) {
			add(m[0], 2.2, [m[0], ...m[0].split(/[/_-]/).filter(p => p.length > 1)]);
			rest = rest.replace(flat(m[0]), ' ');
		}
	}
	for (const group of SAME) {
		const found = group.filter(form => matcher(form).test(rest));
		if (!found.length)
			continue;
		add(found[0]!, 1.5, group);
		for (const form of found)
			rest = rest.replace(matcher(form), ' ');
	}
	for (const group of COMMON) {
		const found = group.filter(form => matcher(form).test(rest));
		if (!found.length)
			continue;
		add(found[0]!, 0.6, group);
		for (const form of found)
			rest = rest.replace(matcher(form), ' ');
	}
	for (const word of rest.match(/[a-z][a-z0-9+#]{2,}|\d+(?:\.\d+)?\s*[a-zµω%°]{0,4}/g) ?? []) {
		const text = word.trim();
		if (/^\d/.test(text)) {
			if (/[a-zµω%°]/.test(text))
				add(text, 0.5, [text]);
		}
		else if (!STOP.has(text)) {
			add(text, 1, [text]);
		}
	}
	for (const run of rest.match(/[\u4E00-\u9FFF]{2,}/g) ?? []) {
		for (let i = 0; i + 2 <= run.length; i++) {
			const pair = run.slice(i, i + 2);
			if (!STOP_CJK.has(pair))
				add(pair, 0.6, [pair]);
		}
	}
	return terms.slice(0, 40);
}

interface Window { page: number; from: number; to: number; text: string; low: string }

const WINDOW_CHARS = 520;
const WINDOW_LINES = 14;

function windowsOf(pages: DatasheetPage[]): Window[] {
	return pages.flatMap(({ page, text }) => {
		const lines = text.split('\n');
		const out: Window[] = [];
		for (let from = 0; from < lines.length;) {
			let to = from;
			for (let chars = 0; to < lines.length && to - from < WINDOW_LINES && (to === from || chars + lines[to]!.length <= WINDOW_CHARS); to++)
				chars += lines[to]!.length;
			const body = lines.slice(from, to).join('\n');
			out.push({ page, from, to, text: body, low: flat(body) });
			if (to >= lines.length)
				break;
			from += Math.max(1, Math.floor((to - from) / 2));
		}
		return out;
	});
}

function useless(text: string): number {
	const lines = text.split('\n');
	const contents = lines.filter(l => /\.{4,}|…{2,}|(?:\. ){4,}/.test(l)).length;
	if (contents >= 2)
		return 0.1;
	if (/revision history|修订历史|important notice|disclaimer|免责声明|版权所有|tape and reel|orderable device|packing option/i.test(text))
		return 0.35;
	return 1;
}

function scoreAll(windows: Window[], terms: Term[]): Float64Array[] {
	const average = windows.reduce((n, w) => n + w.low.length, 0) / Math.max(1, windows.length);
	return terms.map((term) => {
		const counts = windows.map(w => term.hits.reduce((n, hit, i) => n + (w.low.match(hit)?.length ?? 0) * (i ? 0.8 : 1), 0));
		const seen = counts.filter(Boolean).length;
		const idf = Math.log(1 + (windows.length - seen + 0.5) / (seen + 0.5));
		return Float64Array.from(windows, (w, i) => {
			const tf = counts[i]!;
			return tf ? term.weight * idf * (tf * 2.2) / (tf + 1.2 * (0.4 + 0.6 * w.low.length / average)) : 0;
		});
	});
}

function partsOf(question: string): string[] {
	const parts = question.split(/[,;?!，；？！。、\n]+|\.\s|\b(?:and|as well as)\b|以及|还有/i).map(s => s.trim()).filter(s => termsOf(s).some(t => t.weight >= 1));
	return parts.length > 1 ? parts.slice(0, 8) : [];
}

export function pagesFor(pages: DatasheetPage[], question: string, limit: number, options: DatasheetSearchOptions = {}): number[] {
	const found = searchDatasheet(pages, question, { ...options, maxPassages: limit * 3, maxChars: 1e6 });
	return [...new Set(found.ranked)].slice(0, limit).sort((a, b) => a - b);
}

export function searchDatasheet(pages: DatasheetPage[], question: string, options: DatasheetSearchOptions = {}): DatasheetSearchResult {
	const maxChars = options.maxChars ?? 5000;
	const maxPassages = options.maxPassages ?? 9;
	const windows = windowsOf(pages);
	const own = options.partNumber ? flat(options.partNumber).replace(/[^a-z0-9]/g, '') : '';
	// 料号每页页眉都有，不能当线索
	const pick = (text: string, find?: string[]) => termsOf(text, find).filter((t) => {
		const plain = flat(t.label).replace(/[^a-z0-9]/g, '');
		return !(own && plain.length > 3 && own.includes(plain));
	});
	const find = (options.find ?? []).map(f => f.trim()).filter(Boolean).slice(0, 12);
	const terms = pick(question, find);
	if (!windows.length || !terms.length)
		return { passages: [], notFound: [], coverage: 0, ranked: [] };
	const byTerm = new Map(terms.map((t, i) => [t.label, i]));
	const scores = scoreAll(windows, terms);
	const real = terms.filter(t => t.weight >= 1);
	const answers = (low: string) => low.split('\n').some(line => /\|\s*[-±]?\d[\d.]*\s*(?:\||$)/.test(line) && real.some(t => has(line, t)));
	const quality = windows.map(w => useless(w.text)
		* (/\d\s*(?:[va]|ma|µa|ua|mm|kω|[kω℃%]|µf|uf|nf|pf|mhz|khz|°c)(?![a-z])/i.test(w.text) ? 1.15 : 1)
		* (answers(w.low) ? 1.6 : 1));
	const rank = (use: number[]) => {
		const totals = windows.map((_, i) => {
			let sum = 0;
			let kinds = 0;
			for (const t of use) {
				const s = scores[t]![i]!;
				sum += s;
				if (s)
					kinds += terms[t]!.weight;
			}
			return sum * (0.6 + 0.4 * kinds / Math.max(1, use.reduce((n, t) => n + terms[t]!.weight, 0))) * quality[i]!;
		});
		return windows.map((_, i) => i).filter(i => totals[i]! > 0).sort((a, b) => totals[b]! - totals[a]!);
	};
	const all = terms.map((_, i) => i);
	const parts = partsOf(question);
	const lists = [rank(all), ...find.map(f => rank([byTerm.get(f)!])), ...parts.map(p => rank(pick(p).flatMap(t => byTerm.has(t.label) ? [byTerm.get(t.label)!] : [])))];
	const chosen: Window[] = [];
	let used = 0;
	const overlap = (w: Window) => chosen.find(c => c.page === w.page && w.from <= c.to && w.to >= c.from);
	for (let round = 0; round < 6 && chosen.length < maxPassages && used < maxChars; round++) {
		for (const list of lists) {
			const i = list[round];
			if (i === undefined || chosen.length >= maxPassages)
				continue;
			const w = windows[i]!;
			if (chosen.some(c => c.page === w.page && w.from >= c.from && w.to <= c.to))
				continue;
			const near = overlap(w);
			if (near) {
				// 挨着的并成一段，不重复给
				const from = Math.min(near.from, w.from);
				const to = Math.max(near.to, w.to);
				const text = pages.find(p => p.page === w.page)!.text.split('\n').slice(from, to).join('\n');
				if (to - from > WINDOW_LINES * 2 + 6 || used - near.text.length + text.length > maxChars)
					continue;
				used += text.length - near.text.length;
				Object.assign(near, { from, to, text, low: flat(text) });
				continue;
			}
			if (chosen.length && used + w.text.length > maxChars)
				continue;
			chosen.push({ ...w });
			used += w.text.length;
		}
	}
	const found = chosen.map(c => c.low).join('\n');
	const whole = windows.map(w => w.low).join('\n');
	const total = real.reduce((n, t) => n + t.weight, 0);
	return {
		ranked: chosen.map(c => c.page),
		passages: chosen.sort((a, b) => a.page - b.page || a.from - b.from).map(({ page, text }) => ({ page, text: text.slice(0, 2400) })),
		notFound: real.filter(t => !has(whole, t)).map(t => t.label),
		coverage: total ? real.filter(t => has(found, t)).reduce((n, t) => n + t.weight, 0) / total : 0,
	};
}

function has(text: string, term: Term): boolean {
	return term.hits.some((hit) => {
		hit.lastIndex = 0;
		return hit.test(text);
	});
}

export function applicabilityOf(document: Pick<DatasheetDocument, 'title' | 'fullText'>, partNumber: string): PartApplicability {
	const plain = (s: string) => s.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
	const lines = [
		...document.title ? [{ page: 0, line: document.title }] : [],
		...(document.fullText ?? []).flatMap(p => p.text.split('\n').map(line => ({ page: p.page, line }))),
	].map(l => ({ ...l, words: l.line.split(/[\s|,，、;；()（）]+/).map(plain).filter(w => w.length >= 4) }));
	const seek = (name: string) => lines.find(l => l.words.some(w => w.startsWith(name)));
	const cite = (l: { page: number; line: string }): PartApplicability['evidence'] => l.page
		? { source: 'page', page: l.page, quote: l.line.slice(0, 160) }
		: { source: 'title', quote: l.line.slice(0, 160) };
	const full = plain(partNumber);
	const exact = full.length >= 4 ? seek(full) : undefined;
	if (exact)
		return { status: 'exact', explanation: 'The document names this exact part number.', evidence: cite(exact) };
	for (let length = full.length - 1; length >= Math.max(4, Math.ceil(full.length * 0.45)); length--) {
		const base = full.slice(0, length);
		const split = /\d$/.test(base) && /^\d/.test(full.slice(length));
		const family = /\d/.test(base) && !split ? seek(base) : undefined;
		if (family)
			return { status: 'shared-family', explanation: `The document covers ${base}; the ordering suffix ${full.slice(length)} is not spelled out, so check variant-specific values.`, evidence: cite(family) };
	}
	return { status: 'unclear', explanation: 'Neither the exact part number nor its family name appears in the document text.' };
}
