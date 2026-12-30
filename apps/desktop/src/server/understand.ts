import type { GiftEffect } from '@jlc-magpie/bricks';
import type { GiftChoice } from '../shared/types';
import { BOARD_COLORS, GIFT_TEMPLATES, giftTemplate } from '@jlc-magpie/bricks';

const LOOKS: Array<[RegExp, string]> = [
	[/生日|蛋糕|唱歌|birthday/i, 'birthday-card'],
	[/爱心|心形|心型|情人|对象|老婆|老公|女朋友|男朋友|妈妈|母亲节|纪念日|表白|heart|love/i, 'heart-lamp'],
	[/猫|喵|cat/i, 'cat-lamp'],
	[/星星|星形|小夜灯|夜灯|床头|晚安|star/i, 'star-night-light'],
	[/云|cloud/i, 'cloud-lamp'],
	[/名字|名牌|工牌|灯牌|铭牌|招牌|工位|name/i, 'name-plate'],
];
const EFFECTS: Array<[RegExp, GiftEffect]> = [
	[/呼吸|慢慢亮/, 'breathe'],
	[/彩虹|七彩|五颜六色|渐变/, 'rainbow'],
	[/烛光|蜡烛/, 'candle'],
	[/星光|一闪一闪|闪烁|闪闪/, 'twinkle'],
	[/心跳/, 'heartbeat'],
	[/跑马|流水|转圈/, 'chase'],
];
const BOARDS: Array<[string, string]> = [['红', 'red'], ['蓝', 'blue'], ['黑', 'black'], ['白', 'white'], ['黄', 'yellow'], ['紫', 'purple'], ['绿', 'green']];
const BOARD = /([红蓝黑白黄紫绿])色?的?(?:板子|电路板|底板)|(?:板子|电路板|底板)(?:颜色)?(?:[要用是]|换成?|改成?|做成?)*([红蓝黑白黄紫绿])色?/;
const COLORS: Array<[RegExp, [number, number, number]]> = [
	[/粉/, [255, 70, 130]],
	[/橙|橘/, [255, 110, 20]],
	[/金|黄/, [255, 180, 40]],
	[/绿/, [40, 220, 90]],
	[/青/, [30, 210, 200]],
	[/蓝/, [40, 110, 255]],
	[/紫/, [150, 60, 255]],
	[/白(?!天)/, [255, 235, 210]],
	[/红/, [255, 30, 50]],
];

export function giftFrom(template: string): GiftChoice {
	const t = giftTemplate(template) ?? GIFT_TEMPLATES[0]!;
	return { template: t.id, text: t.text.zh, effect: t.effect, color: t.color, shape: t.shape, width: t.width, ...t.height && { height: t.height }, leds: t.leds, sound: !!t.sound, mask: t.mask };
}

export function changeGift(now: GiftChoice, change: Partial<GiftChoice>): GiftChoice {
	const next = { ...now, ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) } as GiftChoice;
	if (change.shape && change.shape !== now.shape && change.width === undefined) {
		const like = GIFT_TEMPLATES.find(t => t.shape === change.shape);
		next.width = like?.width ?? 70;
		next.height = like?.height;
	}
	if (change.color && !change.effect && !change.template && (next.effect === 'rainbow' || next.effect === 'candle'))
		next.effect = 'breathe';
	if (next.height === undefined)
		delete next.height;
	next.text = [...String(next.text).replace(/\s+/g, ' ').trim()].slice(0, 16).join('');
	next.leds = Math.min(16, Math.max(4, Math.round(Number(next.leds)) || 10));
	next.width = Math.min(120, Math.max(50, Math.round(Number(next.width)) || 70));
	next.color = next.color.map(v => Math.min(255, Math.max(0, Math.round(Number(v)) || 0))) as [number, number, number];
	next.sound = !!next.sound;
	if (next.mask !== undefined && !(BOARD_COLORS as readonly string[]).includes(next.mask))
		next.mask = now.mask;
	return next;
}

export interface Understood { template?: string; change: Partial<GiftChoice> }

export function understand(text: string): Understood | undefined {
	// 引号里是要印的字，不拿来猜样子和颜色
	const said = text.replace(/[「“"『'][^」”"』']*[」”"』']/g, ' ');
	const board = BOARD.exec(said);
	const about = said.replace(BOARD, ' ');
	const template = LOOKS.find(([re]) => re.test(about))?.[1];
	const change: Partial<GiftChoice> = {};
	if (board)
		change.mask = BOARDS.find(([word]) => word === (board[1] ?? board[2]))![1];
	const effect = EFFECTS.find(([re]) => re.test(about))?.[1];
	if (effect)
		change.effect = effect;
	const color = COLORS.find(([re]) => re.test(about))?.[1];
	if (color)
		change.color = color;
	const words = /[「“"『']([^」”"』']{1,16})[」”"』']/.exec(text)?.[1] ?? /(?:写上?|印上?|刻上?|字是)\s*([^\s，,。.！!、的]{1,16})/.exec(text)?.[1];
	if (words)
		change.text = words;
	const leds = /(\d+)\s*[颗个盏]灯/.exec(text)?.[1];
	if (leds)
		change.leds = Number(leds);
	if (/(?:不要|别|关掉?|去掉).{0,4}(?:声音|唱歌|音乐|蜂鸣)/.test(text))
		change.sound = false;
	else if (/唱歌|音乐|声音|生日歌/.test(text))
		change.sound = true;
	if (/大一点|再大|大点/.test(text))
		change.width = -1;
	else if (/小一点|再小|小点/.test(text))
		change.width = -2;
	return template || Object.keys(change).length ? { ...template && { template }, change } : undefined;
}

export function shortName(text: string): string {
	const words = text.trim();
	const printed = /(?:[印写刻叫]|名字是?)[着上个做]*\s*[「『“"]([^」』”"]{1,14})[」』”"]/.exec(words)?.[1];
	const thing = words.split(/[，。；：！？,;:!?\n]/)[0]!.replace(/^(?:请|麻烦)?你?(?:[帮给替]我)?(?:[用拿]\s*[\w-]+(?:\s+[\w-]+)*\s*来?(?=[想要做画设]))?(?:想要|[要做画来]|设计)?(?:一?[个块张盏台只款])?/, '').trim();
	return printed ?? ([...thing].slice(0, 14).join('') || [...words].slice(0, 14).join(''));
}
