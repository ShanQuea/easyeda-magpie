import type { PartCandidate } from './host';
import type { ToolContext } from './tools';
import type { Workspace } from './workspace';

/** 用户在配置页「我的料」里登记的一颗料 */
export interface OwnPart {
	lcsc: string;
	mpn?: string;
	package?: string;
	description?: string;
	qty?: number;
	note?: string;
}

export function ownPartOf(workspace: Workspace, lcsc: string): OwnPart | undefined {
	return workspace.ownParts.find(p => p.lcsc.toUpperCase() === lcsc.toUpperCase());
}

export function ownNote(part: OwnPart): string {
	return ['in the user\'s own parts list', part.qty !== undefined && `on hand: ${part.qty}`, part.note].filter(Boolean).join(' · ');
}

export type StockStatus = 'in-stock' | 'out-of-stock' | 'not-offered' | 'unknown';

export interface Availability {
	lcsc: string;
	mpn?: string;
	status: StockStatus;
	stock?: number;
	source?: string;
}

const checked = new WeakMap<Workspace, Map<string, Availability>>();
const ownSupply = new WeakMap<Workspace, Set<string>>();

export function userSupplied(workspace: Workspace): Set<string> {
	let set = ownSupply.get(workspace);
	if (!set)
		ownSupply.set(workspace, set = new Set());
	return set;
}

export async function availability(workspace: Workspace, lcscs: string[], known: PartCandidate[] = []): Promise<Map<string, Availability>> {
	let cache = checked.get(workspace);
	if (!cache)
		checked.set(workspace, cache = new Map());
	const want = [...new Set(lcscs.map(l => l.trim().toUpperCase()).filter(Boolean))];
	const missing = want.filter(l => !cache.has(l));
	const catalog = workspace.catalog;
	if (missing.length && catalog) {
		try {
			const found = await catalog.lookup(missing);
			for (const lcsc of missing) {
				const part = found.get(lcsc);
				if (part) {
					const stock = part.stock;
					cache.set(lcsc, { lcsc, ...part.mpn && { mpn: part.mpn }, stock, source: catalog.source, status: stock === undefined ? 'unknown' : stock > 0 ? 'in-stock' : 'out-of-stock' });
				}
				else if (catalog.hasStock) {
					cache.set(lcsc, { lcsc, source: catalog.source, status: 'not-offered' });
				}
			}
		}
		catch {
			// 在线查不了就退回器件库记录
		}
	}
	// 一起问：宿主会把排着队的合成一次发
	await Promise.all(want.filter(l => !cache.has(l)).map(async (lcsc) => {
		const part = known.find(p => p.lcsc.toUpperCase() === lcsc)
			?? (await workspace.host.searchParts({ lcsc, limit: 1 }).catch(() => []))[0];
		const stock = part?.stock;
		cache.set(lcsc, { lcsc, ...part?.mpn && { mpn: part.mpn }, stock, source: 'library', status: stock === undefined ? 'unknown' : stock > 0 ? 'in-stock' : 'out-of-stock' });
	}));
	return new Map(want.map(l => [l, cache.get(l)!]));
}

const CHOICE = 'Whether to use it anyway is the user\'s choice: if the user named this part or it fits clearly best, go on with it (reading or drawing it asks them) and never drop it silently; otherwise prefer an equivalent in-stock part';

/** 给模型看的一行：有没有货、多少 */
export function stockNote(a: Availability | undefined): string | undefined {
	if (!a)
		return undefined;
	if (a.status === 'in-stock')
		return `in stock (${a.stock})`;
	if (a.status === 'out-of-stock')
		return `OUT OF STOCK at JLCPCB assembly. ${CHOICE}`;
	if (a.status === 'not-offered')
		return `NOT OFFERED by JLCPCB assembly. ${CHOICE}`;
	return undefined;
}

export function meansKeep(answer: string): boolean {
	const text = answer.replace(/(?:不用|不要|不想|别|不)[换替]|don'?t (?:replace|swap|change)/gi, '照用');
	return /继续|照用|就用|还是用|保留|自己[买焊有]|[手身]上有|手头有|等(?:补货|到货|有货)|keep|use it|anyway|buy it|have (?:it|some)/i.test(text)
		&& !/[换替]|别用|不用它|不要它|replace|swap|another|instead/i.test(text);
}

export async function stockGate(ctx: ToolContext, lcscs: string[], purpose: 'read' | 'draw'): Promise<{ blocked?: Record<string, unknown> }> {
	const { workspace } = ctx;
	const own = userSupplied(workspace);
	const all = await availability(workspace, lcscs);
	const short = [...all.values()].filter(a => (a.status === 'out-of-stock' || a.status === 'not-offered') && !own.has(a.lcsc) && !ownPartOf(workspace, a.lcsc));
	if (!short.length)
		return {};
	const zh = ctx.locale === 'zh';
	const host = workspace.host;
	const canAsk = host.ask && host.supports?.('ask') !== false;
	const keep = zh ? '继续用这个型号' : 'Keep this part';
	const swap = zh ? '换一颗有货的' : 'Switch to an in-stock part';
	const left: Array<{ part: Availability; answer?: string }> = [];
	const groups = short.length <= 3 ? short.map(a => [a]) : [short];
	for (const group of groups) {
		const names = group.map(a => a.mpn ? (zh ? `${a.mpn}（${a.lcsc}）` : `${a.mpn} (${a.lcsc})`) : a.lcsc).join(zh ? '、' : ', ');
		const why = group.every(a => a.status === 'not-offered') ? (zh ? '嘉立创不提供贴片' : 'is not offered by JLCPCB assembly') : (zh ? '嘉立创现在没货' : 'is out of stock at JLCPCB');
		const answer = canAsk
			? await host.ask!(zh ? `${names} ${why}，还用吗？` : `${names} ${why}. Use it anyway?`, [
					{ label: keep, description: zh ? '照这个型号画。等补货再下单，或者自己买来焊' : 'Draw it as is. Order when it is back in stock, or buy and solder it yourself' },
					{ label: swap, description: zh ? '找一颗参数一样、有库存的' : 'Find an equivalent part that is in stock' },
				])
			: undefined;
		if (answer !== undefined && (answer === keep || (answer !== swap && meansKeep(answer))))
			group.forEach(a => own.add(a.lcsc));
		else
			left.push(...group.map(part => ({ part, ...answer !== undefined && { answer } })));
	}
	if (!left.length)
		return {};
	const codes = left.map(x => x.part.lcsc).join(', ');
	const typed = left.find(x => x.answer !== undefined && x.answer !== swap)?.answer;
	const decided = left.every(x => x.answer === swap);
	return {
		blocked: {
			applied: false,
			status: 'out-of-stock',
			reason: `${codes}: out of stock; ${decided ? 'the user chose to replace it' : typed !== undefined ? `the user answered: ${typed}` : 'the user has not decided yet'}.`,
			outOfStock: left.map(({ part: a }) => ({ lcsc: a.lcsc, ...a.mpn && { mpn: a.mpn }, status: a.status, ...a.stock !== undefined && { stock: a.stock }, source: a.source })),
			next: `${purpose === 'read' ? 'The datasheet was not read.' : 'Nothing was drawn.'} ${decided
				? 'Find in-stock equivalents with search_parts and call again with them.'
				: `${typed !== undefined ? 'Follow the user\'s answer.' : 'Do not decide for the user and do not refuse the part: ask whether to keep it or switch to an in-stock one.'} To keep it, call keep_out_of_stock with these LCSC numbers and repeat this call; to switch, find in-stock equivalents with search_parts.`}`,
		},
	};
}
