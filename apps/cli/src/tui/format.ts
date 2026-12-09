import stringWidth from 'string-width';

export function clip(text: string, max: number): string {
	if (stringWidth(text) <= max)
		return text;
	let out = '';
	for (const ch of text) {
		if (stringWidth(`${out}${ch}…`) > max)
			break;
		out += ch;
	}
	return `${out}…`;
}

export function shortenPath(path: string, max = 60, home?: string): string {
	let p = path;
	if (home) {
		const h = home.replace(/[\\/]+$/, '');
		if (p.toLowerCase().startsWith(h.toLowerCase()) && /[\\/]/.test(p[h.length] ?? '/'))
			p = `~${p.slice(h.length)}`;
	}
	if (stringWidth(p) <= max)
		return p;
	const sep = p.includes('\\') ? '\\' : '/';
	const parts = p.split(/[\\/]/);
	const last = parts.pop() ?? '';
	const head = parts.shift() ?? '';
	const tail: string[] = [];
	for (let i = parts.length - 1; i >= 0; i--) {
		const next = [head, '…', ...[parts[i]!, ...tail], last].join(sep);
		if (stringWidth(next) > max)
			break;
		tail.unshift(parts[i]!);
	}
	const joined = [head, '…', ...tail, last].join(sep);
	if (stringWidth(joined) <= max)
		return joined;
	// 文件名本身就太长：从中间省略
	const keep = Math.max(4, max - 1);
	const left = Math.ceil(keep / 2);
	let a = '';
	let b = '';
	for (const ch of joined) {
		if (stringWidth(a + ch) > left)
			break;
		a += ch;
	}
	for (const ch of [...joined].reverse()) {
		if (stringWidth(ch + b) > keep - stringWidth(a))
			break;
		b = ch + b;
	}
	return `${a}…${b}`;
}

export function relativeTime(ms: number, now = Date.now()): string {
	const s = Math.max(0, Math.round((now - ms) / 1000));
	if (s < 60)
		return '刚刚';
	if (s < 3600)
		return `${Math.round(s / 60)} 分钟前`;
	if (s < 86_400)
		return `${Math.round(s / 3600)} 小时前`;
	if (s < 86_400 * 30)
		return `${Math.round(s / 86_400)} 天前`;
	return `${Math.round(s / (86_400 * 30))} 个月前`;
}

/** 秒数 → 12s / 3m 05s */
export function elapsed(ms: number): string {
	const s = Math.floor(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

export function tokens(n: number): string {
	return n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k` : `${(n / 1_000_000).toFixed(1)}M`;
}

function scalar(v: unknown): string | undefined {
	if (typeof v === 'string')
		return v.length > 32 ? `${v.slice(0, 31)}…` : v;
	if (typeof v === 'number' || typeof v === 'boolean')
		return String(v);
	return undefined;
}

export function humanizeArgs(input: Record<string, unknown>, max = 72): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(input)) {
		if (value === undefined || value === null || value === '')
			continue;
		let text: string | undefined;
		if (Array.isArray(value)) {
			const items = value.map(v => scalar(v) ?? (typeof v === 'object' && v ? (scalar((v as any).ref ?? (v as any).name ?? (v as any).net) ?? '{…}') : '…'));
			text = items.length > 3 ? `${items.slice(0, 3).join(', ')} 等 ${items.length} 项` : items.join(', ');
		}
		else {
			text = scalar(value) ?? '{…}';
		}
		parts.push(`${key}: ${text}`);
		if (parts.length >= 3)
			break;
	}
	return clip(parts.join(' · '), max);
}

export type Tone = 'ok' | 'warn' | 'error' | 'plain';

export interface ResultSummary {
	lines: string[];
	tone: Tone;
}

function flatScalars(obj: unknown, prefix = '', depth = 2): Array<[string, string]> {
	if (!obj || typeof obj !== 'object' || Array.isArray(obj))
		return [];
	const out: Array<[string, string]> = [];
	for (const [k, v] of Object.entries(obj)) {
		const s = scalar(v);
		if (s !== undefined)
			out.push([`${prefix}${k}`, s]);
		else if (depth > 0 && v && typeof v === 'object' && !Array.isArray(v))
			out.push(...flatScalars(v, `${prefix}${k}.`, depth - 1));
	}
	return out;
}

/** 在结果里按键名找数（只往下找两层） */
function findNumber(obj: any, test: RegExp, depth = 2): number | undefined {
	if (!obj || typeof obj !== 'object' || depth < 0)
		return undefined;
	for (const [k, v] of Object.entries(obj)) {
		if (typeof v === 'number' && test.test(k))
			return v;
	}
	for (const v of Object.values(obj)) {
		if (v && typeof v === 'object' && !Array.isArray(v)) {
			const n = findNumber(v, test, depth - 1);
			if (n !== undefined)
				return n;
		}
	}
	return undefined;
}

function firstLines(text: string, n: number, width: number): string[] {
	const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
	const out = lines.slice(0, n).map(l => clip(l, width));
	if (lines.length > n)
		out.push(`… 还有 ${lines.length - n} 行`);
	return out;
}

export function summarizeResult(name: string, result: unknown, isError: boolean, images = 0, width = 96): ResultSummary {
	const pictures = images ? [name === 'view_3d' ? '[3D 图]' : `[布局图${images > 1 ? ` ×${images}` : ''}]`] : [];
	if (isError) {
		const text = typeof result === 'string' ? result : (result as any)?.error ?? JSON.stringify(result);
		return { lines: firstLines(String(text), 2, width), tone: 'error' };
	}
	if (typeof result === 'string')
		return { lines: [...firstLines(result, 3, width), ...pictures], tone: 'plain' };
	if (!result || typeof result !== 'object')
		return { lines: [String(result ?? '完成'), ...pictures], tone: 'plain' };
	const r = result as Record<string, any>;
	if (typeof r.error === 'string')
		return { lines: firstLines(r.error, 2, width), tone: 'error' };
	// 计算器：公式一行，结果里的数一行
	if (name.startsWith('calc_') && typeof r.formula === 'string') {
		const values = flatScalars(r.result).slice(0, 4).map(([k, v]) => `${k} = ${v}`).join(' · ');
		return { lines: [clip(r.formula, width), ...values ? [clip(values, width)] : []], tone: 'plain' };
	}
	if (name === 'load_tools')
		return { lines: [Array.isArray(r.loaded) ? `加载工具组：${r.loaded.join('、')}` : String(r.note ?? '完成')], tone: 'plain' };
	if (name === 'update_plan' && Array.isArray(r.items)) {
		const active = r.items.find((i: any) => i.status === 'active');
		return { lines: [`计划 ${r.progress ?? ''}${active ? ` · 正在：${clip(String(active.title), 40)}` : ''}`.trim()], tone: 'plain' };
	}
	if (name === 'remember')
		return r.remembered ? { lines: [`已记住（${r.scope === 'team' ? '团队规范' : '工程记忆'}）`], tone: 'ok' } : { lines: [`没记：${r.reason ?? '用户没同意'}`], tone: 'warn' };
	// DRC
	if (typeof r.passed === 'boolean' && typeof r.total === 'number' && Array.isArray(r.categories)) {
		const top = r.categories.slice(0, 2).map((c: any) => `${c.name} ${c.count}`).join('，');
		return { lines: [r.passed ? 'DRC 0 错误' : `DRC ${r.total} 错误${top ? `（${top}）` : ''}`], tone: r.passed ? 'ok' : 'error' };
	}
	if (r.cancelled || r.applied === false)
		return { lines: [r.cancelled ? '已取消' : '没有应用'], tone: 'warn' };
	const lines: string[] = [];
	let tone: Tone = 'plain';
	// 写进去的东西
	const written = r.written ?? r.drawn ?? r.done;
	if (written && typeof written === 'object' && !Array.isArray(written)) {
		const bits = [
			typeof written.tracks === 'number' && `${written.tracks} 段线`,
			typeof written.vias === 'number' && written.vias && `${written.vias} 个过孔`,
			typeof written.pours === 'number' && written.pours && `${written.pours} 块铺铜`,
			typeof written.parts === 'number' && `${written.parts} 个器件`,
		].filter(Boolean);
		if (bits.length) {
			lines.push(`已写入：${bits.join('、')}`);
			tone = 'ok';
		}
	}
	if (r.routed === false && typeof r.reason === 'string') {
		lines.push(clip(r.reason, width));
		tone = 'warn';
	}
	// 布局质量
	const crossings = findNumber(r, /^crossings?$/i);
	const ratsnest = findNumber(r, /ratsnest/i);
	if (crossings !== undefined || ratsnest !== undefined)
		lines.push([crossings !== undefined && `交叉 ${crossings} 处`, ratsnest !== undefined && `飞线 ${Math.round(ratsnest)}mm`].filter(Boolean).join('，'));
	if (Array.isArray(r.findings))
		lines.push(`${r.findings.length} 条发现`);
	if (Array.isArray(r.parts) && !lines.length)
		lines.push(`${r.parts.length} 个器件`);
	if (typeof r.summary === 'string')
		lines.push(...firstLines(r.summary, 2, width));
	else if (typeof r.message === 'string')
		lines.push(...firstLines(r.message, 2, width));
	if (typeof r.reviewer === 'string')
		lines.push(...firstLines(r.reviewer, 3, width));
	if (typeof r.warning === 'string') {
		lines.push(clip(r.warning, width));
		tone = 'warn';
	}
	if (!lines.length) {
		// 都认不出：列前几个简单字段
		const simple = Object.entries(r).flatMap(([k, v]) => {
			const s = scalar(v);
			return s === undefined ? [] : [`${k}: ${s}`];
		}).slice(0, 3);
		lines.push(simple.length ? clip(simple.join(' · '), width) : '完成');
	}
	return { lines: [...lines.slice(0, 3), ...pictures], tone };
}

/** 状态栏的动词：看当前在跑哪个工具 */
export function toolVerb(name: string | undefined): string {
	if (!name)
		return '思考中';
	if (/guidance|datasheet/.test(name))
		return '读手册中';
	if (/reviewer/.test(name))
		return '审查员在看';
	if (/get_layout|preview|view_3d|locate/.test(name))
		return '读图中';
	if (/route|track|copper|via|pour|ground/.test(name))
		return '布线中';
	if (/place|move|arrange|layout|floorplan/.test(name))
		return '布局中';
	if (/search|part|component/.test(name))
		return '查器件中';
	if (/drc|review|check|measure/.test(name))
		return '检查中';
	if (/block|connect|sheet|schematic|wire|net/.test(name))
		return '画原理图中';
	return '执行中';
}
