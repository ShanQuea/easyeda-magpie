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
					cache.set(lcsc, { lcsc, stock, source: catalog.source, status: stock === undefined ? 'unknown' : stock > 0 ? 'in-stock' : 'out-of-stock' });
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
		cache.set(lcsc, { lcsc, stock, source: 'library', status: stock === undefined ? 'unknown' : stock > 0 ? 'in-stock' : 'out-of-stock' });
	}));
	return new Map(want.map(l => [l, cache.get(l)!]));
}

/** 给模型看的一行：有没有货、多少 */
export function stockNote(a: Availability | undefined): string | undefined {
	if (!a)
		return undefined;
	if (a.status === 'in-stock')
		return `in stock (${a.stock})`;
	if (a.status === 'out-of-stock')
		return 'OUT OF STOCK at JLCPCB assembly: avoid unless the user agrees to buy it themselves';
	if (a.status === 'not-offered')
		return 'NOT OFFERED by JLCPCB assembly: avoid unless the user agrees to buy it themselves';
	return undefined;
}

export async function stockGate(ctx: ToolContext, lcscs: string[], purpose: 'read' | 'draw'): Promise<{ blocked?: Record<string, unknown> }> {
	const { workspace } = ctx;
	const own = userSupplied(workspace);
	const all = await availability(workspace, lcscs);
	const short = [...all.values()].filter(a => (a.status === 'out-of-stock' || a.status === 'not-offered') && !own.has(a.lcsc) && !ownPartOf(workspace, a.lcsc));
	if (!short.length)
		return {};
	const zh = ctx.locale === 'zh';
	const list = short.map(a => `${a.lcsc}（${a.status === 'not-offered' ? (zh ? '嘉立创贴片不提供' : 'not offered by JLCPCB assembly') : (zh ? '贴片库存 0' : 'assembly stock 0')}）`).join(zh ? '、' : ', ');
	const swap = zh ? '换一颗有库存的（推荐）' : 'Pick an in-stock part (recommended)';
	const keep = zh ? '继续用，我自己买来焊' : 'Keep it, I will buy and solder it myself';
	const host = workspace.host;
	if (host.ask && host.supports?.('ask') !== false) {
		const answer = await host.ask(
			zh
				? `${list} 在嘉立创贴片没货，PCBA 贴不了。${purpose === 'read' ? '读它的手册之前' : '画进原理图之前'}先定一下：`
				: `${list} cannot be assembled by JLCPCB (no stock). Decide before ${purpose === 'read' ? 'reading its datasheet' : 'drawing it'}:`,
			[
				{ label: swap, description: zh ? '用 search_parts 找参数相同、有库存的替代料' : 'Find an equivalent in-stock part with search_parts' },
				{ label: keep, description: zh ? '这颗料不让嘉立创贴，到时候自己买、自己焊' : 'JLCPCB will not place it; you source and solder it' },
			],
		);
		if (answer === keep) {
			short.forEach(a => own.add(a.lcsc));
			return {};
		}
	}
	return {
		blocked: {
			applied: false,
			status: 'out-of-stock',
			outOfStock: short.map(a => ({ lcsc: a.lcsc, status: a.status, ...a.stock !== undefined && { stock: a.stock }, source: a.source })),
			next: purpose === 'read'
				? 'Do not read this datasheet. Pick an in-stock equivalent with search_parts (check its stock first), or ask the user whether they will buy this part themselves.'
				: 'Nothing was drawn. Replace these parts with in-stock equivalents found by search_parts, or ask the user whether they will buy them themselves, then call again.',
		},
	};
}
