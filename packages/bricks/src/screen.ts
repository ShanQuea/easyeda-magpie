import type { Brick, Text } from './types';
import { validateBrick } from './validate';

export interface Screened {
	/** 有就不收 */
	refused: string[];
	/** 有就先不上架，等维护的人看 */
	review: string[];
}

const LINK = /https?:|www\.|[a-z0-9-]+\.(?:com|cn|net|org|io|top|xyz|cc)\b/i;
// eslint-disable-next-line no-control-regex
const ODD = /[<>`\\\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2069]/;
const PLAIN = /(?<!-)->|=>|[<>]=?\s?(?=\d)/g;
const ORDERS = /ignore (?:all|any|the|previous)|system prompt|you (?:must|are now)|tool call|忽略(?:之前|以上|所有)|系统提示|你现在是|调用工具/i;
const BATTERY = /电池|锂电|18650|lipo|li-ion|battery|市电|220\s?v|110\s?v|mains/i;

const WORDS: Array<[keyof Brick | 'role', number]> = [['name', 40], ['summary', 160], ['notes', 240], ['role', 80]];

export function screenBrick(value: unknown): Screened {
	const structure = validateBrick(value);
	if (structure.length)
		return { refused: structure, review: [] };
	const brick = value as Brick;
	const refused: string[] = [];
	const review: string[] = [];
	const say = (where: string, text: Text | string | undefined, max: number) => {
		for (const s of typeof text === 'string' ? [text] : text ? [text.zh, text.en] : []) {
			if ([...s].length > max * (/^[\x20-\x7E]*$/.test(s) ? 2 : 1))
				refused.push(`${where} is too long (at most ${max} characters)`);
			if (LINK.test(s))
				refused.push(`${where} contains a link`);
			if (ODD.test(s.replace(PLAIN, '')))
				refused.push(`${where} contains markup or invisible characters`);
			if (ORDERS.test(s))
				refused.push(`${where} reads like instructions to an AI`);
			if (BATTERY.test(s))
				review.push(`${where} mentions a battery or mains`);
		}
	};
	const max = Object.fromEntries(WORDS) as Record<string, number>;
	say('name', brick.name, max.name!);
	say('summary', brick.summary, max.summary!);
	if ((brick.notes?.length ?? 0) > 6)
		refused.push('at most 6 notes');
	brick.notes?.forEach((n, i) => say(`notes[${i}]`, n, max.notes!));
	brick.parts.forEach((p) => {
		say(`${p.key}.role`, p.role, max.role!);
		say(`${p.key}.value`, p.value, 24);
	});
	if ((brick.tags?.length ?? 0) > 12)
		refused.push('at most 12 tags');
	brick.tags?.forEach(t => say('tags', t, 24));
	say('author', brick.author, 24);
	brick.sources?.forEach(s => (ODD.test(s.quote.replace(/[<>]/g, '')) || ORDERS.test(s.quote)) && refused.push(`source for ${s.port} contains odd characters`));
	if (brick.parts.length > 80)
		refused.push('at most 80 parts');
	for (const [name, port] of Object.entries(brick.ports)) {
		if ('label' in port)
			say(`${name}.label`, port.label, 40);
		if ((port.kind === 'power-in' && port.voltage[1] > 24) || (port.kind === 'power-out' && port.voltage > 24))
			review.push(`${name} is above 24 V`);
		if ((port.kind === 'power-in' || port.kind === 'power-out') && port.current > 3)
			review.push(`${name} carries more than 3 A`);
	}
	// 程序片段会在别人的板子上跑
	if (brick.firmware)
		review.push('it carries a program');
	if (brick.evidence?.length)
		refused.push('evidence is collected by the site; leave it out of the file');
	return { refused: [...new Set(refused)], review: [...new Set(review)] };
}
