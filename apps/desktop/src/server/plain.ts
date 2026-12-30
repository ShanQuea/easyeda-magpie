import type { Brick } from '@jlc-magpie/bricks';
import type { Component, Finding, RuleCategory } from '@jlc-magpie/model';
import type { Problem, ViewPart } from '../shared/types';

const DOING: Record<string, string> = {
	design_gift: '挑样子、配灯光',
	change_gift: '改一改样子',
	build_board: '把它画成真板子',
	show_on_board: '指给你看',
	find_bricks: '找合适的电路积木',
	get_brick: '看这块积木怎么用',
	start_project: '开一个新工程',
	plan_bricks: '想好每块积木怎么接',
	draw_bricks: '画电路',
	make_board: '做成真板子',
	adjust_board: '挪一挪，看能不能更好',
	new_brick: '照手册拼一块新积木',
	check_brick: '查这块积木靠不靠谱',
	simulate_board: '做一个能玩的样子',
	play_on_phone: '准备手机扫码',
	preview_shape: '画个形状看看',
	set_shape_outline: '切出板子的形状',
	place_along_outline: '把灯沿着边排好',
	add_silkscreen_image: '印字和图案',
	update_pcb: '把零件放到板子上',
	place_parts: '摆零件',
	arrange: '把零件排整齐',
	place_by_pin: '把小零件挨着管脚放',
	plan_layout: '想零件怎么摆',
	apply_layout: '摆零件',
	route_board: '连线',
	apply_routing: '把线画上去',
	pour_ground: '铺上接地的铜',
	check_ground: '看看接地通不通',
	connect_ground: '补上断开的接地',
	run_drc: '检查线有没有碰到一起',
	review_design: '从头到尾检查一遍',
	check_manufacturing: '看工厂做不做得出来',
	export_manufacturing: '准备下单文件',
	search_parts: '在嘉立创找零件',
	keep_out_of_stock: '记下没货也照用的零件',
	get_component: '看一个零件',
	get_component_guidance: '读零件的说明书',
	ask_user: '有事要问你',
	ask_reviewer: '请另一位 AI 帮忙挑错',
	update_plan: '列计划',
	view_3d: '看看板子长什么样',
	get_layout: '看看现在怎么摆的',
	load_tools: '拿工具',
	remember: '记下来',
};
const PREFIX: Array<[RegExp, string]> = [
	[/^(?:get|read|list|find|check|measure|compare)_/, '查看资料'],
	[/^calc_/, '算一算'],
	[/^(?:set|draw|add|connect|edit|change|replace|move|rename|repair)_/, '改板子'],
	[/^delete_/, '清理不要的部分'],
	[/^(?:plan|preview)_/, '先试算一下'],
];

export function doing(tool: string): string {
	return DOING[tool] ?? PREFIX.find(([re]) => re.test(tool))?.[1] ?? '处理中';
}

const KIND: Record<string, [name: string, what: string]> = {
	resistor: ['电阻', '限制电流，保护别的零件'],
	capacitor: ['电容', '像小水箱，让电更平稳'],
	inductor: ['电感', '配合电源芯片把电变平稳'],
	ferrite: ['磁珠', '挡住电源里的杂音'],
	diode: ['二极管', '只让电往一个方向走'],
	led: ['灯', '会发光的那个'],
	transistor: ['三极管', '小信号控制大电流的开关'],
	ic: ['芯片', '干活的小脑袋'],
	connector: ['插座', '接线、插线的地方'],
	fuse: ['保险丝', '电流太大时断开，防止烧坏'],
	crystal: ['晶振', '给芯片打节拍'],
	switch: ['按键', '用手按的'],
	other: ['零件', ''],
};

export function describePart(c: Pick<Component, 'ref' | 'kind' | 'lcsc' | 'value' | 'mpn'> & { valueText?: string }, brick?: { brick: Brick; key: string }): ViewPart {
	const role = brick?.brick.parts.find(p => p.key === brick.key)?.role.zh;
	const [name, what] = KIND[c.kind] ?? KIND.other!;
	return {
		ref: c.ref,
		name: role ? role.split(/[：:（(，]/)[0]!.trim() : name,
		what: role && /[：:（(，]/.test(role) ? role : what || role || '',
		group: brick?.brick.name.zh ?? '其他',
		...c.valueText && { value: c.valueText },
		...c.lcsc && { lcsc: c.lcsc },
	};
}

const LEVEL = { error: 'stop', warning: 'care', info: 'tip' } as const;
const TOPIC: Record<RuleCategory, string> = {
	power: '供电',
	connectivity: '接线',
	decoupling: '供电稳不稳',
	protection: '保护',
	interface: '接口',
	derating: '零件会不会累着',
	bom: '零件好不好买',
	layout: '摆放',
};

export function problemOf(f: Finding, category: RuleCategory | undefined): Problem {
	return { id: f.fingerprint, level: LEVEL[f.severity], title: `${category ? `${TOPIC[category]}：` : ''}${firstSentence(f.text.zh)}`, detail: f.text.zh, refs: f.refs };
}

export function firstSentence(text: string): string {
	const line = text.split(/\r?\n/)[0]!.split(/(?<=[。；;])/)[0]!.trim();
	return line.length > 70 ? `${line.slice(0, 69)}…` : line;
}

const DRC: Array<[RegExp, string]> = [
	[/clearance|间距|spacing/i, '有两处铜离得太近，可能会短路'],
	[/connection|未连接|网络|unrouted|net/i, '有线还没接通'],
	[/track|width|线宽/i, '有线太细了'],
	[/hole|via|孔/i, '有孔打得不合适'],
	[/outline|board|板框|edge/i, '有东西离板边太近'],
];
export function drcProblem(name: string, count: number, samples: string[]): Problem {
	const said = DRC.find(([re]) => re.test(name))?.[1] ?? '有不合规矩的地方';
	const refs = [...new Set(samples.flatMap(s => s.match(/\b[A-Z]{1,4}\d+\b/g) ?? []))].slice(0, 12);
	return { id: `drc:${name}`, level: 'stop', title: `${said}（${count} 处）`, detail: [name, ...samples].join('\n'), refs };
}

/** 出错时给用户看的一句话 */
export function plainError(error: unknown): { title: string; detail: string } {
	const said = error instanceof Error ? error.message : String(error);
	const status = (error as { status?: unknown } | undefined)?.status;
	const detail = typeof status === 'number' && status >= 400 && !said.includes(String(status)) ? `HTTP ${status}: ${said}` : said;
	const known: Array<[RegExp, string]> = [
		[/找不到嘉立创|CLI not found|ENOENT/i, '没找到嘉立创EDA 专业版，装好以后再试'],
		[/从上次存盘的地方重新打开/, '嘉立创EDA 卡住了，已经重新打开，接着画'],
		[/没有按时|in time|REQUEST_TIMEOUT/i, '嘉立创EDA 反应太慢，等一会儿再试一次'],
		[/no room for/i, '板子太小，零件放不下：把尺寸调大一点，或者少放几颗灯'],
		[/stock|缺货/i, '有零件没货，这次先停了。再做一次，问你的时候选「继续用这个型号」就照画'],
		[/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|network/i, '网络不通，检查一下网络或代理'],
		[/HTTP 401|invalid.{0,20}api.?key|unauthorized|authentication/i, 'AI 的密钥不对，到设置里重新填'],
		[/HTTP 402|insufficient|quota|balance|余额/i, 'AI 账户余额不够了：充值，或者到左下角「AI」换一家，再说「接着画」'],
		[/HTTP 429|rate limit/i, 'AI 那边太忙，等一分钟再试'],
		[/HTTP 5\d\d|service is busy|overloaded/i, 'AI 那家的服务暂时用不了，过会儿再试，或者换一家'],
		[/stopped/i, '已经停下'],
	];
	const ours = /^[\u4E00-\u9FA5]/.test(detail) && detail.length < 60 && !detail.includes('\n') ? detail : undefined;
	return { title: known.find(([re]) => re.test(detail))?.[1] ?? ours ?? '这一步没做成', detail };
}
