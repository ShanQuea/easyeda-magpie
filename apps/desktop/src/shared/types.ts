import type { Brick, BrickStanding, GiftEffect } from '@jlc-magpie/bricks';
import type { CommunityEntry } from '@jlc-magpie/bricks/community';

export const STEPS = ['look', 'play', 'draw', 'check', 'order'] as const;
export type Step = typeof STEPS[number];

export interface GiftChoice {
	template: string;
	text: string;
	effect: GiftEffect;
	color: [number, number, number];
	/** 板子颜色；老作品没有这一项，就是绿的 */
	mask?: string;
	shape: string;
	image?: string;
	width: number;
	height?: number;
	leds: number;
	sound: boolean;
}

export interface PlayInfo {
	url: string;
	title: string;
	real: boolean;
	needs?: string;
	sample?: boolean;
	made: number;
}

export interface ViewPart {
	ref: string;
	/** 大白话名字和它干什么 */
	name: string;
	what: string;
	group: string;
	value?: string;
	lcsc?: string;
	box?: [number, number, number, number];
	side?: 'top' | 'bottom';
	pads?: Array<[x: number, y: number, w: number, h: number]>;
}

export interface BoardView {
	size: [number, number];
	outline: Array<[number, number]>;
	parts: ViewPart[];
	tracks: Array<[number, number, number, number, number, number]>;
	vias: Array<[number, number, number]>;
	words?: Array<[string, number, number, number, number]>;
	photo?: string;
}

export type Level = 'stop' | 'care' | 'tip';

export interface Problem {
	id: string;
	level: Level;
	title: string;
	/** 工程师版的原话，点「详细」才看 */
	detail?: string;
	refs: string[];
	/** 板上的位置，mm */
	at?: Array<[number, number]>;
	stock?: string[];
}

export interface CheckInfo {
	at: number;
	problems: Problem[];
	/** 每一项查了什么、过没过 */
	items: Array<{ name: string; ok: boolean; note?: string }>;
}

export interface OrderInfo {
	at: number;
	folder: string;
	files: Array<{ name: string; what: string; size: number }>;
}

export interface StageInfo {
	id: string;
	title: string;
	state: 'wait' | 'active' | 'done' | 'failed';
	seconds?: number;
}

export interface ShareInfo {
	url: string;
	qr: string;
	until: number;
}

export type ChatItem
	= | { id: number; kind: 'user' | 'assistant' | 'note' | 'warn' | 'error'; text: string }
		| { id: number; kind: 'step'; text: string; ok: boolean; detail?: string };

export type PromptInfo
	= | { id: number; kind: 'confirm'; title: string; lines: string[]; sensitive: boolean; yes?: string; no?: string }
		| { id: number; kind: 'choose'; title: string; options: Array<{ value: string; label: string; hint?: string }> }
		| { id: number; kind: 'question'; title: string };

export interface ChatState {
	items: ChatItem[];
	stream?: string;
	/** AI 正在做的事，大白话 */
	doing?: string;
	busy: boolean;
	plan?: Array<{ title: string; status: string }>;
	prompt?: PromptInfo;
	/** 改板子前不问我 */
	auto: boolean;
}

/** 正在画什么，界面跟着看 */
export interface LiveInfo {
	/** 该看哪一面 */
	where: 'sheet' | 'flat' | 'code';
	/** 正在画的那块，和它是干什么的 */
	title: string;
	why?: string;
	done: number;
	total: number;
	focus?: { page: number; box: [x: number, y: number, w: number, h: number] };
}

export interface CardInfo {
	milestone: 'sheet' | 'board';
	idea: string;
	blocks: Array<{ name: string; what: string }>;
	parts: number;
	seconds?: number;
	author?: string;
	/** 画板子时把名字印上去 */
	stamp: boolean;
}

export interface WorkState {
	id: string;
	name: string;
	step: Step;
	/** 能去到哪一步 */
	reached: Step;
	gift?: GiftChoice;
	project?: string;
	play?: PlayInfo;
	before?: PlayInfo;
	firmware?: string;
	stages?: StageInfo[];
	/** 正在做的长活；没有就是闲着 */
	working?: { what: string; since: number };
	failed?: { title: string; detail: string };
	board?: BoardView;
	/** AI 挑了哪些积木 */
	picks?: Array<{ brick: string; name: string; count?: number }>;
	sheets?: Array<{ name: string; at: number }>;
	live?: LiveInfo;
	/** AI 正在写的程序，还没写完 */
	draft?: string;
	card?: CardInfo;
	check?: CheckInfo;
	order?: OrderInfo;
	share?: ShareInfo;
	/** 正在往真板子里烧程序 */
	burn?: BurnState;
	/** 礼物改过、还没更新到真板子 */
	stale?: boolean;
	canUndo?: boolean;
}

/** 烧进板子的窗口开着时看到的 */
export interface BurnLook {
	chip: string;
	found: Array<{ label: string; lines: string[] }>;
	/** 一个都没有时该插什么 */
	hint: string;
	/** 还要先装编译工具，MB */
	install?: { label: string; download: number; disk: number };
}

export interface BuildTools {
	list: Array<{ core: string; label: string; ready: boolean; own: boolean; download: number; disk: number }>;
	/** 正在装或卸哪一家 */
	installing?: { core: string; what: string };
	failed?: string;
}

export interface BurnState {
	what: string;
	/** 0 到 1 */
	part?: number;
	done?: { said: string; notes: string[] };
	failed?: string;
}

export interface WorkSummary {
	id: string;
	name: string;
	step: Step;
	updated: number;
	project?: string;
	/** 缩略图画什么 */
	gift?: GiftChoice;
	real: boolean;
	cover?: number;
}

export interface EnvState {
	eda: 'checking' | 'ok' | 'missing';
	edaVersion?: string;
	edaPath?: string;
	ai: boolean;
	aiName?: string;
	/** 作品放在哪 */
	folder: string;
	version: string;
}

export interface AppState {
	env: EnvState;
	works: WorkSummary[];
	work?: WorkState;
	chat: ChatState;
}

/** 积木页：自己的 */
export interface BrickShelf {
	mine: Array<{ brick: Brick; standing: BrickStanding }>;
}

/** 网络代理 */
export interface ProxyView {
	mode: 'system' | 'manual' | 'off';
	/** 手动填的地址，密码藏掉了 */
	url: string;
	/** 系统里现在开着的 */
	system?: string;
	/** 本机开着的常见代理端口 */
	open: Array<{ url: string; client: string }>;
}

/** 社区。bricks 没有就是还没开张 */
export interface CommunityShelf {
	bricks?: CommunityEntry[];
	/** 设置里自己填的社区网址 */
	url?: string;
	/** 社区连不上的原因 */
	trouble?: string;
}
