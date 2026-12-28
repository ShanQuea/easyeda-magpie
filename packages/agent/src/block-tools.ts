import type { BlockDraft } from './host';
import type { Tool } from './tools';
import { isDeprecatedLifecycle, lifecycleWarning, partLifecycle } from './selection';
import { stockGate } from './stock';
import { draw, requireMethod } from './tools';

export const blockTools: Tool[] = [
	{
		name: 'get_part_pins',
		description: 'Pin numbers and names of a part in the EasyEDA library by its LCSC code, read from its schematic symbol. Use it before draw_block so every pin gets the right net.',
		input: { type: 'object', properties: { lcsc: { type: 'string', description: 'LCSC code, e.g. C8734' } }, required: ['lcsc'] },
		async run(ctx, input) {
			requireMethod(ctx, 'partPins');
			const lcsc = String(input.lcsc ?? '').trim().toUpperCase();
			if (!/^C\d+$/.test(lcsc))
				throw new Error('lcsc looks like C8734');
			const [pins, part] = await Promise.all([
				ctx.workspace.host.partPins!(lcsc),
				ctx.workspace.host.searchParts({ lcsc, limit: 1 }).then(parts => parts[0]),
			]);
			return {
				lcsc,
				pins,
				...part && {
					part: {
						mpn: part.mpn,
						manufacturer: part.manufacturer,
						footprint: part.footprint,
						datasheet: part.datasheet,
						lifecycle: partLifecycle(part).status,
						...lifecycleWarning(part, ctx.locale) && { lifecycleWarning: lifecycleWarning(part, ctx.locale) },
						specs: part.specs,
					},
				},
			};
		},
	},
	{
		name: 'get_schematic_blocks',
		description: 'The function blocks drawn on the current schematic: each frame or section title (e.g. 电源, 主控, USB串口) with the parts under it. Follow the same naming and granularity when you draw new blocks. Titles can also be notes; judge from the text.',
		input: { type: 'object', properties: {} },
		async run({ workspace }) {
			return { blocks: (await workspace.sheetBlocks()).map(b => ({ title: b.title, page: b.page, parts: b.refs })) };
		},
	},
	{
		name: 'draw_block',
		description: 'Draw one function block on the schematic like a professional sheet (the user is asked to confirm): a frame titled in its top-left corner (number it, e.g. "3. 5V稳压电源"), chips and connectors left to right in the order listed, and every two-pin part placed right beside the pin it connects to (decoupling caps from the supply pin down to a ground symbol, pull-ups up to the rail, FB dividers at the FB pin, series parts in line; several decoupling caps on a dense supply side become one tidy row on a shared rail). Pins of the same net inside the block are wired automatically with short orthogonal wires, so connections are not needed for ordinary local links. Power rails (VCC, 3V3, 5V, VBUS, ...) and grounds get power/ground symbols. Net labels are drawn only for interface nets: nets listed in interfaces, nets already present elsewhere on the schematic, nets with a single pin in the block, and connector signals that continue to a chip; each gets one label at its outermost pin. List in interfaces every signal net this block shares with blocks you will draw later (UART_TX, I2C_SDA, USB_DP, EN, ...), otherwise it is wired inside but carries no visible label. Every pin number must come from get_part_pins. Pins sharing a name with a pin in nets (both VBUS, both GND, shell pins of a Type-C) are tied to the same net automatically, so one of each is enough. Other pins omitted from nets stay unconnected unless explicitly listed in noConnect. Blocks are placed next to existing block frames, row by row, and connect across blocks and pages through identical net names. Returns the new designators in the order of parts.',
		input: {
			type: 'object',
			properties: {
				title: { type: 'string', description: 'Numbered block name shown on the schematic, in the user\'s language, e.g. 1. 电源输入滤波' },
				layout: { type: 'string', enum: ['auto', 'horizontal'], description: 'Optional block layout style: auto (default: ICs/connectors in a row, each 2-pin part beside the pin it connects to) or horizontal (all parts left-to-right in array order on one signal line with shunt parts hanging below it; ideal for power input/filter/protection chains).' },
				parts: { type: 'array', items: { type: 'object' }, description: 'Each part has lcsc, nets (pin number to net), optional noConnect (pin numbers verified unused), optional placement ("auto" | "row" to keep a 2-pin series part in the main row), and optional rotation (0 | 90 | 180 | 270, fixes the orientation instead of letting the layout choose).' },
				interfaces: { type: 'array', items: { type: 'string' }, description: 'Signal nets that leave this block (to other blocks or pages). They are still wired inside the block and additionally get one net label.' },
				connections: { type: 'array', items: { type: 'object' }, description: 'Rarely needed: same-net pins are wired automatically. Use only to force a wire between two specific pins of a power/ground net that would otherwise each get their own symbol: [{from:{part:0,pin:"2"},to:{part:0,pin:"4"}}]. Part indexes refer to parts array order; both pins must have the same net.' },
			},
			required: ['title', 'parts'],
		},
		write: true,
		async run(ctx, input) {
			const title = String(input.title ?? '').trim();
			if (!title)
				throw new Error('title is empty');
			if (!Array.isArray(input.parts) || !input.parts.length)
				throw new Error('parts is empty');
			if (input.layout !== undefined && input.layout !== 'auto' && input.layout !== 'horizontal')
				throw new Error('layout must be auto or horizontal');
			const layout = input.layout as BlockDraft['layout'];
			const parts: BlockDraft['parts'] = (input.parts as Array<Record<string, unknown>>).map((p, i) => {
				const lcsc = String(p.lcsc ?? '').trim().toUpperCase();
				if (!/^C\d+$/.test(lcsc))
					throw new Error(`parts[${i}].lcsc looks like C8734`);
				const nets = p.nets && typeof p.nets === 'object' ? Object.fromEntries(Object.entries(p.nets).map(([pin, net]) => [pin, String(net).trim()]).filter(([, net]) => net)) : {};
				if (!Object.keys(nets).length)
					throw new Error(`parts[${i}] connects no pins`);
				const noConnect = p.noConnect;
				if (noConnect !== undefined && (
					!Array.isArray(noConnect) || noConnect.some(pin => typeof pin !== 'string' || !pin.trim() || Object.hasOwn(nets, pin.trim()))
				)) {
					throw new Error(`parts[${i}].noConnect must list nonempty pin numbers that are not in nets`);
				}
				if (p.placement !== undefined && p.placement !== 'auto' && p.placement !== 'row')
					throw new Error(`parts[${i}].placement must be auto or row`);
				const rotation = p.rotation === undefined ? undefined : Number(p.rotation);
				if (rotation !== undefined && ![0, 90, 180, 270].includes(rotation))
					throw new Error(`parts[${i}].rotation must be 0, 90, 180 or 270`);
				return {
					lcsc,
					nets,
					...Array.isArray(noConnect) && { noConnect: [...new Set((noConnect as string[]).map(pin => pin.trim()))] },
					...p.placement !== undefined && { placement: p.placement as 'auto' | 'row' },
					...rotation !== undefined && { rotation: rotation as 0 | 90 | 180 | 270 },
				};
			});
			const { blocked } = await stockGate(ctx, parts.map(p => p.lcsc), 'draw');
			if (blocked)
				return blocked;
			const { renamed, pinOf } = await resolveBlockPins(ctx, parts);
			const connections = Array.isArray(input.connections)
				? (input.connections as Array<Record<string, unknown>>).map((connection, i) => {
						const endpoint = (value: unknown, label: string) => {
							if (!value || typeof value !== 'object')
								throw new Error(`connections[${i}].${label} must be {part, pin}`);
							const part = (value as Record<string, unknown>).part;
							const raw = String((value as Record<string, unknown>).pin ?? '').trim();
							const pin = Number.isInteger(part) && Number(part) >= 0 && Number(part) < parts.length ? pinOf(Number(part), raw) : raw;
							if (!Number.isInteger(part) || Number(part) < 0 || Number(part) >= parts.length || !pin)
								throw new Error(`connections[${i}].${label} has an invalid part index or pin`);
							return { part: Number(part), pin };
						};
						const from = endpoint(connection.from, 'from');
						const to = endpoint(connection.to, 'to');
						const fromNet = parts[from.part]!.nets[from.pin];
						const toNet = parts[to.part]!.nets[to.pin];
						if (!fromNet || fromNet !== toNet)
							throw new Error(`connections[${i}] must join two pins assigned to the same net`);
						if (from.part === to.part && from.pin === to.pin)
							throw new Error(`connections[${i}] cannot connect a pin to itself`);
						return { from, to };
					})
				: undefined;
			if (input.interfaces !== undefined && (!Array.isArray(input.interfaces) || input.interfaces.some(net => typeof net !== 'string' || !net.trim())))
				throw new Error('interfaces must list nonempty net names');
			const interfaces = Array.isArray(input.interfaces) ? [...new Set((input.interfaces as string[]).map(net => net.trim()))] : [];
			const block: BlockDraft = { title, ...layout && { layout }, parts, ...connections?.length && { connections }, ...interfaces.length && { interfaces } };
			const zh = ctx.locale === 'zh';
			const candidates = await Promise.all(block.parts.map(async part =>
				(await ctx.workspace.host.searchParts({ lcsc: part.lcsc, limit: 1 }))[0],
			));
			const deprecated = block.parts.flatMap((part, index) => {
				const candidate = candidates[index];
				const warning = candidate && isDeprecatedLifecycle(candidate) ? lifecycleWarning(candidate, ctx.locale) : undefined;
				return warning ? [{ lcsc: part.lcsc, warning }] : [];
			});
			const unverified = block.parts.flatMap((part, index) => {
				const candidate = candidates[index];
				const warning = candidate && !isDeprecatedLifecycle(candidate) ? lifecycleWarning(candidate, ctx.locale) : undefined;
				return warning ? [{ lcsc: part.lcsc, warning }] : [];
			});
			if (deprecated.length) {
				if (!ctx.workspace.host.ask || ctx.workspace.host.supports?.('ask') === false)
					return { applied: false, reason: 'NRND/obsolete parts require explicit approval before schematic drawing.', lifecycleWarnings: deprecated };
				const labels = deprecated.map(item => `${item.lcsc}: ${item.warning}`);
				const proceed = zh ? '仍按此选型继续' : 'Proceed with these parts';
				const cancel = zh ? '取消并重新选型' : 'Cancel and choose alternatives';
				const decision = await ctx.workspace.host.ask(
					zh ? `所选器件有停产或不推荐新设计风险：${labels.join('；')}。仍要画入原理图吗？` : `Selected parts are marked NRND or obsolete: ${labels.join('; ')}. Draw them anyway?`,
					[
						{ label: cancel, description: zh ? '改选状态更合适且规格匹配的器件' : 'Choose alternatives with suitable lifecycle and matching specifications' },
						{ label: proceed, description: zh ? '接受该器件的生命周期风险' : 'Accept the lifecycle risk for these parts' },
					],
				);
				if (decision !== proceed)
					return { applied: false, reason: 'Schematic drawing cancelled for lifecycle review', lifecycleWarnings: deprecated };
			}
			const nets = [...new Set(block.parts.flatMap(p => Object.values(p.nets)))];
			const lines = [
				zh ? `在原理图上画「${title}」：${block.parts.length} 个器件（${block.parts.map(p => p.lcsc).join('、')}）` : `Draw "${title}" on the schematic: ${block.parts.length} parts (${block.parts.map(p => p.lcsc).join(', ')})`,
				zh ? `用到的网络：${nets.join('、')}` : `Nets: ${nets.join(', ')}`,
				...(block.interfaces?.length ? [zh ? `出块网络（挂标签）：${block.interfaces.join('、')}` : `Interface nets (labelled): ${block.interfaces.join(', ')}`] : []),
				...(block.connections?.length ? [zh ? `点名直连：${block.connections.length} 条` : `Forced direct wires: ${block.connections.length}`] : []),
			];
			for (const [index, part] of block.parts.entries()) {
				const candidate = candidates[index];
				if (candidate) {
					const lifecycle = partLifecycle(candidate);
					const specs = Object.entries(candidate.specs ?? {}).map(([key, value]) => `${key}=${value}`);
					const antenna = /antenna|wi-?fi|bluetooth|wireless|radio|rf|esp32|esp8266/i.test(`${candidate.mpn ?? ''} ${candidate.description ?? ''}`);
					lines.push([
						part.lcsc,
						candidate.mpn,
						candidate.footprint && `footprint ${candidate.footprint}`,
						candidate.datasheet && `datasheet ${candidate.datasheet}`,
						lifecycle.status === 'unknown' && (zh ? '生命周期未核实' : 'lifecycle unverified'),
						antenna && (zh ? '射频器件：画板前核实天线端朝向、板边距离和官方净空' : 'RF part: verify antenna end, board-edge clearance and datasheet keepout before layout'),
						...specs,
					].filter(Boolean).join(' · '));
				}
			}
			for (const part of block.parts) {
				if (part.noConnect?.length)
					lines.push(zh ? `${part.lcsc} 非连接引脚：${part.noConnect.join('、')}` : `${part.lcsc} intentionally unconnected pins: ${part.noConnect.join(', ')}`);
			}
			const drawn: { refs: string[]; outside?: boolean; page?: string; sheet?: string } = { refs: [] };
			const result = await draw(ctx, 'drawBlock', lines, async () => {
				Object.assign(drawn, await ctx.workspace.host.drawBlock!(block));
			});
			if (!result.applied)
				return result;
			return {
				...result,
				refs: Object.fromEntries(drawn.refs.map((r, i) => [r, block.parts[i]!.lcsc])),
				...unverified.length && { lifecycleCaveats: unverified },
				...renamed.length && { pinNamesMapped: renamed },
				...drawn.page && { page: `The current page was full, so the block went on the page "${drawn.page}" (an existing page with the block's name is reused before a new one is made). Do not create pages yourself; nets still connect across pages by name.` },
				...drawn.sheet && { sheet: `The sheet of that page was enlarged to ${drawn.sheet} to fit the block.` },
				...drawn.outside && { warning: 'Part of the block ended up outside the sheet frame. Run set_sheet_size with size auto (ref: one of the new parts) to fit the sheet around everything on that page.' },
			};
		},
	},
];

export async function resolveBlockPins(ctx: Parameters<Tool['run']>[0], parts: BlockDraft['parts'], known?: ReadonlyMap<string, Array<{ number: string; name: string }> | undefined>): Promise<{ renamed: string[]; pinOf: (part: number, pin: string) => string }> {
	const host = ctx.workspace.host;
	const tables = new Map(known);
	if (host.partPins && host.supports?.('partPins') !== false) {
		await Promise.all([...new Set(parts.map(p => p.lcsc))].filter(lcsc => !tables.has(lcsc)).map(async (lcsc) => {
			tables.set(lcsc, await host.partPins!(lcsc).then(pins => pins.length ? pins : undefined).catch(() => undefined));
		}));
	}
	const renamed: string[] = [];
	const problems: string[] = [];
	const lookup = (lcsc: string, pin: string): string[] | undefined => {
		const pins = tables.get(lcsc);
		if (!pins || pins.some(p => p.number === pin))
			return [pin];
		const byName = pins.filter(p => p.name.trim().toLowerCase() === pin.toLowerCase());
		return byName.length ? byName.map(p => p.number) : undefined;
	};
	for (const [index, part] of parts.entries()) {
		const pins = tables.get(part.lcsc);
		const unknown: string[] = [];
		const nets: Record<string, string> = {};
		for (const [pin, net] of Object.entries(part.nets)) {
			const numbers = lookup(part.lcsc, pin);
			if (!numbers) {
				unknown.push(pin);
				continue;
			}
			if (numbers.length !== 1 || numbers[0] !== pin)
				renamed.push(`parts[${index}] ${part.lcsc}: ${pin} → ${numbers.join(', ')}`);
			for (const number of numbers) {
				if (nets[number] && nets[number] !== net)
					problems.push(`parts[${index}] ${part.lcsc} pin ${number} is given two nets: ${nets[number]} and ${net}`);
				nets[number] = net;
			}
		}
		const noConnect = part.noConnect?.flatMap((pin) => {
			const numbers = lookup(part.lcsc, pin);
			if (!numbers)
				unknown.push(pin);
			return numbers ?? [];
		});
		for (const pin of noConnect ?? []) {
			if (Object.hasOwn(nets, pin))
				problems.push(`parts[${index}] ${part.lcsc} pin ${pin} is both in nets (${nets[pin]}) and noConnect`);
		}
		for (const [number, net] of Object.entries({ ...nets })) {
			const name = pins?.find(p => p.number === number)?.name.trim().toLowerCase();
			if (!name || /^(?:n\/?c|dnc|-+)$/.test(name))
				continue;
			const siblings = pins!.filter(p => p.number !== number && p.name.trim().toLowerCase() === name
				&& !Object.hasOwn(nets, p.number) && !part.noConnect?.includes(p.number) && !part.noConnect?.includes(p.name));
			for (const sibling of siblings)
				nets[sibling.number] = net;
			if (siblings.length)
				renamed.push(`parts[${index}] ${part.lcsc}: ${siblings.map(p => p.number).join(', ')} share the name ${name} with ${number}, also tied to ${net}`);
		}
		if (unknown.length && pins)
			problems.push(`parts[${index}] ${part.lcsc} has no pin ${unknown.map(p => `"${p}"`).join(', ')}. Its pins (number(name)): ${pins.map(p => `${p.number}(${p.name})`).join(', ')}`);
		part.nets = nets;
		if (noConnect)
			part.noConnect = [...new Set(noConnect)];
	}
	if (problems.length)
		throw new Error(`Nothing was drawn. Fix the pins and call draw_block again with pin numbers: ${problems.join('; ')}`);
	const pinOf = (part: number, pin: string) => {
		const numbers = lookup(parts[part]!.lcsc, pin);
		return numbers?.length === 1 ? numbers[0]! : pin;
	};
	return { renamed, pinOf };
}
