import type { NetClass, PlanOverride, RoutingPlan } from '@jlc-magpie/core';
import type { Board, BoardComponent } from '@jlc-magpie/model';
import type { Finished, RouteOutput, RouteTask } from '@jlc-magpie/router/post';
import type { PlaceRequest } from './board-view';
import type { CopperLayerCount, RoutingDraft } from './host';
import type { Image } from './llm';
import type { Tool, ToolContext } from './tools';
import { bodyOf, copperOf, gap, groupParts, padShapes, routingPlan, sharedLayers } from '@jlc-magpie/core';
import { buildRouteTask, faults, finish, groundPaths, mergeRepair, planRepair, pourConnectivity, sameLayerGroundBridges, withRouting } from '@jlc-magpie/router/post';
import { edgeReport } from './board-edge';
import { brokenNets, layoutSvg, overlap, placeAt, placementOverlaps } from './board-view';
import { WithImages } from './llm';
import { verifyPcbDrc } from './measure-tools';
import { measurePaths, pathChecksSchema, pathRegressions, readPathChecks } from './route-paths';
import { existingConnectivity, routingBoardChanges, routingBoardKey, routingBottlenecks, routingPinches, segmentDistance, staleCopper } from './routing-diagnostics';
import { changeRules, missingTables, unitOf } from './rules-edit';
import { routingStats, toBoard } from './strategy';
import { draw, requireMethod } from './tools';

/** 正数才算给了 */
const num = (v: unknown) => typeof v === 'number' && v > 0 ? v : undefined;

const CLASSES: NetClass[] = ['diff-pair', 'switch-node', 'high-current', 'clock', 'analog', 'power', 'signal', 'ground'];
const mm = (v: number) => Number(v.toFixed(3));
const RECOVER_ROUTING = 'Inspect the marked pads and copper. For a native clearance error on an existing track, use repair_track_clearance on the reported primitive or the specific blocking track. If there is no local path, trial a small move or rotation of a nearby component with route_board placement. Preserve existing connections and design rules. For an actual open net, investigate the pad escape and blocking copper; when a fine-pitch chip\'s pins are boxed in by other nets, put the open net first with set_routing_strategy order and run route_board with rerouteAll. When the same net has failed twice, stop patching it net by net: a fresh rerouteAll of the whole board with that net first often connects everything in one go.';

export function summarizePlan(plan: RoutingPlan) {
	const classes: Record<string, string[]> = {};
	for (const n of plan.nets) {
		if (n.class === 'signal' && n.width === plan.defaults.width)
			continue;
		const floor = n.minWidth && n.minWidth > plan.defaults.minWidth ? ` (min ${mm(n.minWidth)}mm for current)` : '';
		(classes[n.class] ??= []).push(n.width === plan.defaults.width && !floor ? n.net : `${n.net} ${mm(n.width)}mm${floor}`);
	}
	return {
		defaults: plan.defaults,
		classes,
		signalNets: plan.nets.filter(n => n.class === 'signal').length,
		pairs: plan.pairs.map(p => ({
			nets: p.nets,
			width: mm(p.width),
			...p.gap !== undefined && { gap: mm(p.gap) },
			...p.lengthTolerance !== undefined && { lengthTolerance: mm(p.lengthTolerance) },
			why: p.why,
		})),
		noisy: plan.noisy,
		sensitive: plan.sensitive,
		keepAway: mm(plan.keepAway),
		...plan.pour.length && { pour: plan.pour },
		...plan.assumed.length && { assumed: plan.assumed },
		why: Object.fromEntries(plan.nets.filter(n => n.why && n.class !== 'signal' && n.class !== 'ground').map(n => [n.net, n.why])),
	};
}

/** 短于这个（mm）的怪角度线段不拦 */
const ODD_ANGLE = 0.6;

export const routeTools: Tool[] = [
	{
		name: 'set_copper_layer_count',
		description: 'Set the real PCB copper-layer count to an even number from 2 to 32 supported by EasyEDA Pro. Compare relevant read-only route previews and check circuit/stackup requirements first. This changes manufacturing stackup and cost; it always requires explicit user confirmation, including Auto mode. EasyEDA may refuse to remove inner layers that still contain copper.',
		input: {
			type: 'object',
			properties: {
				layers: { type: 'number', description: 'Requested even copper-layer count from 2 to 32' },
			},
			required: ['layers'],
		},
		async run(ctx, input) {
			requireMethod(ctx, 'setCopperLayerCount');
			const count = Number(input.layers);
			if (!isCopperLayerCount(count))
				throw new Error('layers must be an even number from 2 to 32');
			const layers = count;
			let stackup: { before: number; after: number } | undefined;
			const result = await draw(ctx, 'setCopperLayerCount', [
				ctx.locale === 'zh'
					? `把 PCB 铜层调整为 ${layers} 层；这会改变叠层与制造成本，之后还需设置平面/阻抗并复跑原生 DRC`
					: `Change the PCB to ${layers} copper layers; this changes stackup and fabrication cost, and requires plane/impedance setup plus native DRC`,
			], async () => {
				stackup = await ctx.workspace.host.setCopperLayerCount!(layers);
			}, { sensitive: true });
			return { ...result, ...stackup && { stackup } };
		},
	},
	{
		name: 'pour_ground',
		description: 'Pour copper for one net. In automatic mode choose the net and area from the actual circuit; set pickNet only when the user asks to select a PCB net themselves. Pass box for a local rectangular region in mm from the board outline bottom-left. On boards with multiple ground nets, use separate boxes that leave the isolation corridor clear. Local pours preserve existing regions unless replace is true. After pouring, check connectivity and native DRC.',
		input: {
			type: 'object',
			properties: {
				net: { type: 'string', description: 'Net to pour, default the ground net' },
				pickNet: { type: 'boolean', description: 'Show a network picker when the user explicitly wants to choose. In automatic mode, ordinarily pass net directly.' },
				layers: { type: 'array', items: { type: 'string' }, description: 'Copper layers, e.g. ["bottom"]; default all' },
				box: { type: 'array', items: { type: 'number' }, description: 'Local rectangle [x1,y1,x2,y2] in mm from the bottom-left of the board outline. Required with multiple ground nets unless polygon or fullLayer is used.' },
				polygon: { type: 'array', items: { type: 'array' }, description: 'Optional custom pour polygon [[x,y], ...] in mm from the bottom-left of the board outline (3+ vertices, e.g. L-shaped or angled split plane).' },
				fullLayer: { type: 'boolean', description: 'Allow pouring one ground net across the full board on explicit layers when no other ground net already occupies those layers (e.g. a dedicated inner GND plane).' },
				replace: { type: 'boolean', description: 'Replace earlier pours of this net on the selected layers. Defaults to false with box/polygon and true for a whole-board pour.' },
			},
		},
		write: true,
		async run(ctx, input) {
			const analysis = await ctx.workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board?.outline)
				throw new Error(`No PCB outline (${ctx.workspace.boardStatus}): set_board_outline first`);
			const topo = analysis.get('topology');
			const boardNets = new Set(board.components.flatMap(part => part.pads.map(pad => pad.net).filter((name): name is string => !!name)));
			const grounds = [...boardNets].filter(name => topo.isGround(name));
			if (input.pickNet !== undefined && typeof input.pickNet !== 'boolean')
				throw new Error('pickNet must be a boolean');
			const explicitDedicatedLayer = input.fullLayer === true && !!input.net && Array.isArray(input.layers) && input.layers.length > 0;
			if (grounds.length > 1 && ((!input.net && !input.pickNet) || (input.box === undefined && input.polygon === undefined && !explicitDedicatedLayer)))
				throw new Error(`Multiple ground nets (${grounds.join(', ')}). Specify net and its local box or polygon separately for each side of the isolation boundary (or pass fullLayer: true with explicit unshared layers).`);
			let net = input.net ? String(input.net) : grounds[0] ?? topo.netNames.find(n => topo.isGround(n));
			if (input.pickNet) {
				requireMethod(ctx, 'ask');
				if (!boardNets.size)
					throw new Error('The PCB has no nets to select');
				const options = [...boardNets].sort((a, b) => Number(topo.isGround(b)) - Number(topo.isGround(a)) || a.localeCompare(b));
				net = await ctx.workspace.host.ask!(ctx.locale === 'zh' ? '选择要铺铜的网络' : 'Choose a net for this copper pour', options.map(label => ({ label })));
				if (!net)
					return { applied: false, cancelled: true };
				if (!boardNets.has(net))
					throw new Error(`No PCB net ${net}`);
			}
			if (!net || (!topo.netNames.includes(net) && !boardNets.has(net)))
				throw new Error(input.net ? `No net ${String(input.net)}` : 'No ground net found; give net');
			if (input.replace !== undefined && typeof input.replace !== 'boolean')
				throw new Error('replace must be a boolean');
			const names = [...new Set(Array.isArray(input.layers) && input.layers.length ? input.layers.map(String) : board.copperLayers)];
			const ids = names.map(n => board.layerIds?.[n as keyof typeof board.layerIds]);
			if (ids.some(id => !id))
				throw new Error(`Copper layers on this board: ${board.copperLayers.join(', ')}`);
			const [x1, y1, x2, y2] = board.outline;
			if (input.box !== undefined && input.polygon !== undefined)
				throw new Error('Pass either box or polygon, not both');
			const poly = input.polygon === undefined ? undefined : layoutPolygon(input.polygon);
			const local = input.box !== undefined || poly !== undefined;
			if (input.box !== undefined && (!Array.isArray(input.box) || !input.box.every(value => typeof value === 'number')))
				throw new Error('box needs four numeric coordinates in mm');
			const box = poly
				? [Math.min(...poly.map(p => p[0])), Math.min(...poly.map(p => p[1])), Math.max(...poly.map(p => p[0])), Math.max(...poly.map(p => p[1]))] as const
				: input.box !== undefined ? layoutBox(input.box) : [0, 0, x2 - x1, y2 - y1] as const;
			if (box[0] < -1e-6 || box[1] < -1e-6 || box[2] > x2 - x1 + 1e-6 || box[3] > y2 - y1 + 1e-6)
				throw new Error(`pour region must fit within the PCB outline (${mm(x2 - x1)} × ${mm(y2 - y1)} mm)`);
			if (grounds.length > 1 && !poly && box[0] === 0 && box[1] === 0 && box[2] >= x2 - x1 - 1e-6 && box[3] >= y2 - y1 - 1e-6) {
				const conflicting = board.pours.filter(pour => pour.net && pour.net !== net && topo.isGround(pour.net) && names.includes(pour.layer));
				if (!explicitDedicatedLayer || conflicting.length)
					throw new Error('A ground region cannot cover the whole board on layers shared with another ground net; use a local box/polygon or pass fullLayer: true on a dedicated layer');
			}
			const replace = input.replace === undefined ? !local : input.replace;
			const method = local || !replace ? 'pourRegion' : 'pourNet';
			requireMethod(ctx, method);
			const absolute = [box[0] + x1, box[1] + y1, box[2] + x1, box[3] + y1];
			const milBox: [number, number, number, number] = [mil(absolute[0]!), mil(absolute[1]!), mil(absolute[2]!), mil(absolute[3]!)];
			if (milBox[0] === milBox[2] || milBox[1] === milBox[3])
				throw new Error('box is too small to draw');
			const milPoly = poly?.map(([px, py]): [number, number] => [mil(px + x1), mil(py + y1)]);
			const zh = ctx.locale === 'zh';
			const targetNet = net;
			const region = poly ? `${poly.length} 顶点多边形 [${box.map(mm).join(', ')}] mm` : local ? `[${box.map(mm).join(', ')}] mm` : zh ? '整板' : 'the whole board';
			const line = zh
				? `给 ${net} 在 ${names.join('、')} 铺铜，范围 ${region}${replace ? '（替换该网络在选定层的原有区域）' : ''}`
				: `Pour ${net} on ${names.join(', ')} across ${region}${replace ? ' (replaces earlier regions of this net on these layers)' : ''}`;
			let pours = 0;
			let rebuilt: boolean | undefined;
			const result = await draw(ctx, method, [line], async () => {
				const host = ctx.workspace.host;
				({ pours, rebuilt } = method === 'pourRegion'
					? (milPoly ? await host.pourRegion!(targetNet, ids as number[], milBox, replace, milPoly) : await host.pourRegion!(targetNet, ids as number[], milBox, replace))
					: (milPoly ? await host.pourNet!(targetNet, ids as number[], milBox, milPoly) : await host.pourNet!(targetNet, ids as number[], milBox)));
			});
			if (!result.applied)
				return result;
			ctx.workspace.routing = [...ctx.workspace.routing.filter(o => o.net !== net), { net, pour: true }];
			return {
				...result,
				pours,
				net,
				layers: names,
				...local && { box },
				...poly && { polygon: poly },
				...rebuilt === false && { warning: 'The pour areas are drawn but this EasyEDA version cannot refill them from an extension: ask the user to rebuild all copper pours in EasyEDA (Shift+B) after routing, before DRC.' },
				next: 'Run check_ground on the fill, then run_drc. For a custom net name, pass that net to check_ground.',
			};
		},
	},
	{
		name: 'get_design_rules',
		description: 'The design rules stored in the PCB, the ones EasyEDA\'s DRC checks: copper clearance (the largest of the copper-to-copper spacings; route_board uses it), copper to board edge, track width min/default, via size, differential pair width/gap, and the name of the rule set.',
		input: { type: 'object', properties: {} },
		async run({ workspace }) {
			const ctx = await workspace.analysis();
			const rules = ctx.snapshot.board?.rules;
			if (!ctx.snapshot.board)
				throw new Error(`No PCB data (${workspace.boardStatus})`);
			const name = workspace.host.readRules ? (await workspace.host.readRules().catch(() => undefined))?.name : undefined;
			return { ...name && { ruleSet: name }, ...rules ?? { note: 'No rules read from the PCB' } };
		},
	},
	{
		name: 'set_design_rules',
		description: 'Change the design rules stored in the PCB: clearance (mm, copper-to-copper), trackMin / trackDefault (mm), pairWidth / pairGap (mm). Do not change rules just to get out of fine-pitch pins: route_board already necks down to the minimum track width where needed. Discuss options with the user in chat and only call this with their chosen values. The user confirms the actual write even in auto mode. Reads the rules back afterwards.',
		input: {
			type: 'object',
			properties: {
				clearance: { type: 'number', description: 'mm' },
				trackMin: { type: 'number', description: 'mm' },
				trackDefault: { type: 'number', description: 'mm' },
				pairWidth: { type: 'number', description: 'mm' },
				pairGap: { type: 'number', description: 'mm' },
			},
		},
		write: true,
		async run(ctx, input) {
			requireMethod(ctx, 'writeRules');
			if (!ctx.workspace.host.readRules)
				throw new Error('This host cannot read the design rules');
			const changes = { clearance: num(input.clearance), trackMin: num(input.trackMin), trackDefault: num(input.trackDefault), pairWidth: num(input.pairWidth), pairGap: num(input.pairGap) };
			if (!Object.values(changes).some(v => v !== undefined))
				throw new Error('Give clearance, trackMin, trackDefault, pairWidth or pairGap in mm');
			const { config } = await ctx.workspace.host.readRules();
			const old = (await ctx.workspace.analysis()).snapshot.board?.rules;
			const unit = old?.clearance ? unitOf(config, old.clearance) : undefined;
			if (!unit)
				throw new Error('Could not match this EasyEDA rule configuration against the rules in the PCB, so it is not safe to write; ask the user to change it in Design > Design Rules');
			const copy = structuredClone(config);
			const touched = changeRules(copy, changes, unit);
			const missing = missingTables(changes, touched);
			if (missing.length)
				throw new Error(`Could not find the ${missing.join(' and ')} rules in this EasyEDA rule configuration, so nothing was written; ask the user to change them in Design > Design Rules`);
			const zh = ctx.locale === 'zh';
			const mm = (v?: number) => v === undefined ? '?' : `${Number(v.toFixed(3))}mm`;
			const lines = [
				...changes.clearance !== undefined ? [zh ? `铜与铜之间的安全间距 ${mm(old?.clearance)} → ${mm(changes.clearance)}` : `Copper clearance ${mm(old?.clearance)} → ${mm(changes.clearance)}`] : [],
				...changes.trackMin !== undefined ? [zh ? `最小线宽 ${mm(old?.track?.min)} → ${mm(changes.trackMin)}` : `Minimum track ${mm(old?.track?.min)} → ${mm(changes.trackMin)}`] : [],
				...changes.trackDefault !== undefined ? [zh ? `默认线宽 ${mm(old?.track?.default)} → ${mm(changes.trackDefault)}` : `Default track ${mm(old?.track?.default)} → ${mm(changes.trackDefault)}`] : [],
				...changes.pairWidth !== undefined ? [zh ? `差分对线宽 ${mm(old?.diffPair?.width)} → ${mm(changes.pairWidth)}` : `Differential pair width ${mm(old?.diffPair?.width)} → ${mm(changes.pairWidth)}`] : [],
				...changes.pairGap !== undefined ? [zh ? `差分对间距 ${mm(old?.diffPair?.gap)} → ${mm(changes.pairGap)}` : `Differential pair gap ${mm(old?.diffPair?.gap)} → ${mm(changes.pairGap)}`] : [],
				zh ? '这是工程的设计规则，DRC 和生产都按它判断' : 'These are the project design rules that DRC and manufacturing go by',
			];
			let ok = false;
			const result = await draw(ctx, 'writeRules', lines, async () => {
				ok = await ctx.workspace.host.writeRules!(copy);
			}, { sensitive: true });
			if (!result.applied)
				return result;
			const now = ctx.workspace.snapshot?.board?.rules;
			const took = changes.clearance === undefined || Math.abs((now?.clearance ?? 0) - changes.clearance) < 1e-3;
			return { applied: ok, rules: now, ...!took && { warning: 'The rules read back from the PCB do not show the new clearance yet; check Design > Design Rules in EasyEDA.' } };
		},
	},
	{
		name: 'add_keepout',
		description: 'Draw a rectangular or polygonal keepout region on the PCB: under an antenna (forbid pour and tracks on all layers), around a mounting hole, or along an angled isolation barrier. Pass box: [x1, y1, x2, y2] or polygon: [[x, y], ...] in mm from the bottom-left corner of the outline. forbid lists what is not allowed inside: pour, tracks, parts, fills; default pour and tracks. layers: "all" (default) or a copper layer name. Forbidden tracks are also added to the routing strategy so route_board stays out. Forbid parts only where no part sits: for an antenna module keep the default pour and tracks, the module itself covers that area. Draw it once; to change one, first remove it with delete_copper keepouts: true. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				box: { type: 'array', items: { type: 'number' }, description: '[x1, y1, x2, y2] mm (provide box or polygon)' },
				polygon: { type: 'array', items: { type: 'array' }, description: '[[x, y], ...] mm with 3+ vertices (alternative to box)' },
				forbid: { type: 'array', items: { type: 'string' }, description: 'pour, tracks, parts, fills' },
				layers: { type: 'string', description: 'all, top, bottom, or inner layer name' },
			},
		},
		write: true,
		async run(ctx, input) {
			requireMethod(ctx, 'addKeepout');
			const board = (await ctx.workspace.analysis()).snapshot.board;
			if (!board?.outline || !board.layerIds)
				throw new Error(`No PCB outline (${ctx.workspace.boardStatus})`);
			if (input.box !== undefined && input.polygon !== undefined)
				throw new Error('Pass either box or polygon, not both');
			const poly = input.polygon === undefined ? undefined : layoutPolygon(input.polygon);
			const box = poly
				? [Math.min(...poly.map(p => p[0])), Math.min(...poly.map(p => p[1])), Math.max(...poly.map(p => p[0])), Math.max(...poly.map(p => p[1]))] as [number, number, number, number]
				: layoutBox(input.box);
			const forbid = Array.isArray(input.forbid) && input.forbid.length ? input.forbid.map(String) : ['pour', 'tracks'];
			const RULES: Record<string, number> = { parts: 2, tracks: 5, fills: 6, pour: 7 };
			const bad = forbid.filter(f => !(f in RULES));
			if (bad.length)
				throw new Error(`forbid takes ${Object.keys(RULES).join(', ')}; not ${bad.join(', ')}`);
			const inside = forbid.includes('parts') ? board.components.filter(c => overlap(bodyOf(c), [box[0] + board.outline![0], box[1] + board.outline![1], box[2] + board.outline![0], box[3] + board.outline![1]])).map(c => c.ref) : [];
			if (inside.length)
				throw new Error(`${inside.join(', ')} already sits in this area, so forbidding parts there is a permanent DRC error. Leave parts out of forbid, or shrink the box`);
			const which = String(input.layers ?? 'all');
			if (which !== 'all' && !board.copperLayers.includes(which))
				throw new Error(`layers is all or one of ${board.copperLayers.join(', ')}`);
			// 嘉立创的多层（12）就是所有层
			const layer = which === 'all' ? 12 : board.layerIds[which]!;
			const [ox, oy] = board.outline;
			const abs: [number, number, number, number] = [box[0] + ox, box[1] + oy, box[2] + ox, box[3] + oy];
			const milPoly = poly?.map(([px, py]): [number, number] => [mil(px + ox), mil(py + oy)]);
			const zh = ctx.locale === 'zh';
			const names: Record<string, string> = zh ? { parts: '元件', tracks: '走线', fills: '填充', pour: '铺铜' } : { parts: 'parts', tracks: 'tracks', fills: 'fills', pour: 'pour' };
			const areaDesc = poly ? `${poly.length} 顶点多边形 (${mm(box[0])}, ${mm(box[1])})–(${mm(box[2])}, ${mm(box[3])})mm` : `(${mm(box[0])}, ${mm(box[1])})–(${mm(box[2])}, ${mm(box[3])})mm`;
			const line = zh
				? `在 ${areaDesc} 画禁止区（${which === 'all' ? '所有层' : which}），里面不许有${forbid.map(f => names[f]).join('、')}`
				: `Keepout ${areaDesc} on ${which}: no ${forbid.map(f => names[f]).join(', ')}`;
			let rebuilt = true as boolean;
			const result = await draw(ctx, 'addKeepout', [line], async () => {
				const milBox = abs.map(mil) as [number, number, number, number];
				({ rebuilt } = milPoly
					? await ctx.workspace.host.addKeepout!(milBox, layer, forbid.map(f => RULES[f]!), milPoly)
					: await ctx.workspace.host.addKeepout!(milBox, layer, forbid.map(f => RULES[f]!)));
			});
			if (!result.applied)
				return result;
			if (forbid.includes('tracks')) {
				const keepoutBoxes: Array<[number, number, number, number]> = poly
					? padShapes({ number: '', x: 0, y: 0, width: 0, height: 0, layer: 'top', polygon: poly }).map(s => [s.x - s.w / 2, s.y - s.h / 2, s.x + s.w / 2, s.y + s.h / 2])
					: [box];
				ctx.workspace.strategy = {
					...ctx.workspace.strategy,
					keepouts: [
						...ctx.workspace.strategy.keepouts ?? [],
						...keepoutBoxes.map(b => ({ box: b, ...which !== 'all' && { layers: [which] } })),
					],
				};
			}
			return { ...result, ...poly && { polygon: poly }, ...!rebuilt && { warning: 'The pours were not rebuilt (no API on this EasyEDA): ask the user to rebuild them (Shift+B) so the pour is cut out.' }, next: 'delete_copper with this box removes tracks and vias already inside' };
		},
	},
	{
		name: 'delete_copper',
		description: 'Delete tracks and/or vias on the PCB: of the given nets, inside (or crossing) a box, or both; keepouts: true instead removes the keepout regions that touch the box (tracks and vias stay); e.g. stitching vias that ended up under an antenna, or a net you want to route again by hand. box is [x1, y1, x2, y2] mm from the bottom-left corner of the outline. At least one of nets or box is required. Pours are rebuilt afterwards. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				nets: { type: 'array', items: { type: 'string' } },
				box: { type: 'array', items: { type: 'number' }, description: '[x1, y1, x2, y2] mm' },
				tracks: { type: 'boolean', description: 'Delete tracks (default true)' },
				vias: { type: 'boolean', description: 'Delete vias (default true)' },
				keepouts: { type: 'boolean', description: 'Remove keepout regions touching box, and nothing else' },
			},
		},
		write: true,
		async run(ctx, input) {
			requireMethod(ctx, 'deleteCopper');
			const board = (await ctx.workspace.analysis()).snapshot.board;
			if (!board?.outline)
				throw new Error(`No PCB outline (${ctx.workspace.boardStatus})`);
			const nets = list(input.nets);
			const box = input.box === undefined ? undefined : layoutBox(input.box);
			if (!nets.length && !box)
				throw new Error('Give nets, box or both; deleting all copper on the board is not allowed');
			const keepouts = input.keepouts === true;
			if (keepouts && (!box || nets.length))
				throw new Error('keepouts: true takes box only');
			const tracks = !keepouts && input.tracks !== false;
			const vias = !keepouts && input.vias !== false;
			const [ox, oy] = board.outline;
			const abs = box && [box[0] + ox, box[1] + oy, box[2] + ox, box[3] + oy].map(mil) as [number, number, number, number];
			const zh = ctx.locale === 'zh';
			const what = [tracks && (zh ? '走线' : 'tracks'), vias && (zh ? '过孔' : 'vias'), keepouts && (zh ? '禁止区' : 'keepouts')].filter(Boolean).join(zh ? '和' : ' and ');
			const where = [nets.length && (zh ? `网络 ${nets.join('、')}` : `of ${nets.join(', ')}`), box && (zh ? `(${mm(box[0])}, ${mm(box[1])})–(${mm(box[2])}, ${mm(box[3])})mm 里` : `in (${mm(box[0])}, ${mm(box[1])})-(${mm(box[2])}, ${mm(box[3])})mm`)].filter(Boolean).join(zh ? '、' : ' ');
			let done: { tracks: number; vias: number; keepouts?: number } = { tracks: 0, vias: 0 };
			const result = await draw(ctx, 'deleteCopper', [zh ? `删掉${where}的${what}` : `Delete ${what} ${where}`], async () => {
				done = await ctx.workspace.host.deleteCopper!({ ...nets.length && { nets }, ...abs && { box: abs }, tracks, vias, ...keepouts && { keepouts } });
			});
			if (result.applied && keepouts && box)
				ctx.workspace.strategy = { ...ctx.workspace.strategy, keepouts: ctx.workspace.strategy.keepouts?.filter(k => !overlap(k.box, box)) };
			return result.applied ? { ...result, deleted: done } : result;
		},
	},
	{
		name: 'check_ground',
		description: 'Check whether every ground pad reaches the main copper after filling. Returns disconnected pad groups, same-layer track candidates that pass the current copper-clearance checks, and available via-stitch landing evidence. Read-only by default. Compare measured options against isolation, return paths, existing copper, and circuit needs; use connect_ground to tie in one selected group. stitch:true connects everything it can by itself: a via per cut-off group first, then the listed same-layer links and local paths for groups with no room for a via, refilling and rechecking after each step; cutOff in the result is what is still left.',
		input: { type: 'object', properties: { net: { type: 'string', description: 'Specific poured net, default ground nets' }, stitch: { type: 'boolean', description: 'Connect all disconnected groups that a via, a same-layer link or a local path can reach' } } },
		async run(ctx, input) {
			const net = typeof input.net === 'string' ? input.net : undefined;
			return input.stitch ? connectGroundIslands(ctx, net) : stitchGround(ctx, false, net);
		},
	},
	{
		name: 'connect_ground',
		description: 'Tie one cut-off ground pad group to main copper: the straight same-layer link or the local path (bends, a layer change through a via) listed by check_ground. Choose the candidate after considering its measured length, isolation boundary, return path, and nearby circuit. The tool recomputes it against the current board, asks for confirmation, writes only that local path, rebuilds the pour, and verifies whether the pad group reaches main copper. It never rips up or reroutes the whole ground net. If no candidate is reported, inspect alternate paths or use a via stitch only when its landing evidence is valid.',
		input: {
			type: 'object',
			properties: {
				net: { type: 'string', description: 'Ground net reported by check_ground' },
				pad: { type: 'string', description: 'One exact REF.PAD from the disconnected group reported by check_ground' },
			},
			required: ['net', 'pad'],
		},
		write: true,
		async run(ctx, input) {
			requireMethod(ctx, 'drawRouting');
			const net = String(input.net ?? '');
			const pad = String(input.pad ?? '');
			if (!net || !pad)
				throw new Error('Give net and an exact REF.PAD from check_ground');
			const analysis = await ctx.workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board?.layerIds)
				throw new Error(`No PCB layer mapping (${ctx.workspace.boardStatus})`);
			if (!board.pours.some(pour => pour.net === net && pour.fills?.length))
				throw new Error(`Net ${net} has no rebuilt copper fill; rebuild pours and run check_ground first`);
			const plan = routingPlan(analysis, ctx.workspace.routing);
			const width = plan.nets.find(item => item.net === net)?.width ?? plan.defaults.width;
			const clearance = board.rules?.clearance ?? plan.defaults.clearance;
			const bridge = sameLayerGroundBridges(board, net, width, clearance)
				.find(candidate => candidate.pads.includes(pad));
			const tie = bridge
				? { tracks: [bridge.track], vias: [], length: bridge.length }
				: localGroundPaths(board, plan, net).find(candidate => candidate.pads.includes(pad));
			if (!tie)
				throw new Error(`No currently legal local path reaches main copper for ${pad} on ${net}. Refresh check_ground and choose another measured option; do not retry a whole-net route unchanged.`);
			const draft = draftOf({ tracks: tie.tracks, vias: tie.vias }, board.layerIds, []);
			const tieLayers = [...new Set(tie.tracks.map(t => t.layer))].join(' / ');
			let drawn: { tracks: number; vias: number; pours?: number } | undefined;
			const result = await draw(ctx, 'drawRouting', [
				ctx.locale === 'zh'
					? `只连接 ${pad} 所在的 ${net} 孤立地组：${tieLayers} 层走 ${mm(tie.length)} mm 到主地铜，${tie.vias.length ? `加 ${tie.vias.length} 个过孔` : '不加过孔'}；按当前规则核对净距，不重布整网`
					: `Tie the isolated ${net} group at ${pad} to main copper with a verified ${mm(tie.length)} mm ${tieLayers}-layer path and ${tie.vias.length} vias; preserve existing routing`,
			], async () => { drawn = await ctx.workspace.host.drawRouting!(draft); });
			if (!result.applied)
				return result;
			if (drawn?.tracks !== tie.tracks.length || drawn.vias !== tie.vias.length)
				return { ...result, written: drawn, warning: `EasyEDA wrote ${drawn?.tracks ?? 0}/${tie.tracks.length} tracks and ${drawn?.vias ?? 0}/${tie.vias.length} vias. Inspect the PCB and run native DRC before any retry.` };
			if (!drawn.pours)
				return { ...result, written: drawn, warning: 'The local tie was written but the copper fill was not rebuilt. Rebuild pours, then run check_ground and native DRC.' };
			const after = (await ctx.workspace.analysis()).snapshot.board;
			const connectivity = after ? pourConnectivity(after, net) : undefined;
			const connectedToMainCopper = !(connectivity?.cut.some(group => group.pads.includes(pad)) ?? true);
			return {
				...result,
				net,
				pad,
				lengthMm: mm(tie.length),
				layer: tieLayers,
				...tie.vias.length && { vias: tie.vias.length },
				connectedToMainCopper,
				...!connectedToMainCopper && { warning: 'The selected pad group still does not reach main copper after refill. Review the new fill geometry before choosing another repair.' },
			};
		},
	},
	{
		name: 'get_routing_plan',
		description: 'The routing plan for the PCB: every net sorted into a class (diff-pair, switch-node, high-current, clock, analog, power, signal, ground) with its trace width and routing order, the differential pairs with width and gap, which nets are noisy and which are sensitive (sensitive ones are kept keepAway mm further from noisy ones), and the default width, clearance and via. Classes come from the circuit; check them against the schematic and datasheets and fix what is wrong or missing with set_routing_plan before routing.',
		input: { type: 'object', properties: {} },
		async run({ workspace }) {
			const ctx = await workspace.analysis();
			return summarizePlan(routingPlan(ctx, workspace.routing));
		},
	},
	{
		name: 'set_routing_plan',
		description: 'Set machine-readable net constraints for this session. Each change may set class, width (mm), minWidth (mm, optional explicit neckdown floor override), pairWith, pairGap (mm), lengthTolerance (mm), or pour. Derive pair dimensions from the interface requirement, datasheet and actual stackup. If the spec omits a number, the AI may calculate an engineering estimate but must state its basis and mark it estimated; never hide a fixed global default. Differential pairs route first. Changes replace earlier constraints for that net; pass reset:true to clear session overrides. Any numeric values in examples only illustrate the schema, not defaults.',
		input: {
			type: 'object',
			properties: {
				changes: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"net":"USB_DP","pairWith":"USB_DM","width":0.2,"pairGap":0.18,"lengthTolerance":0.15},{"net":"VIN_SENSE","width":0.2,"minWidth":0.15}]' },
				reset: { type: 'boolean', description: 'Drop all earlier changes first' },
			},
		},
		async run({ workspace }, input) {
			if (input.reset)
				workspace.routing = [];
			const changes = Array.isArray(input.changes) ? input.changes as Record<string, unknown>[] : [];
			const ctx = await workspace.analysis();
			const nets = new Set(ctx.get('topology').netNames);
			for (const c of changes) {
				const net = String(c.net ?? '');
				if (!nets.has(net))
					throw new Error(`No net ${net}`);
				if (c.class !== undefined && !CLASSES.includes(c.class as NetClass))
					throw new Error(`class must be one of ${CLASSES.join(', ')}`);
				if (c.pairWith !== undefined && !nets.has(String(c.pairWith)))
					throw new Error(`No net ${String(c.pairWith)}`);
				if (c.pairWith !== undefined && String(c.pairWith) === net)
					throw new Error('A net cannot be paired with itself');
				if (c.width !== undefined && !(Number.isFinite(Number(c.width)) && Number(c.width) > 0))
					throw new Error('width is in mm and must be positive');
				if (c.minWidth !== undefined && !(Number.isFinite(Number(c.minWidth)) && Number(c.minWidth) > 0))
					throw new Error('minWidth is in mm and must be positive');
				if (c.pairGap !== undefined && !(Number.isFinite(Number(c.pairGap)) && Number(c.pairGap) > 0))
					throw new Error('pairGap is the edge-to-edge gap in mm and must be positive');
				if (c.lengthTolerance !== undefined && !(Number.isFinite(Number(c.lengthTolerance)) && Number(c.lengthTolerance) >= 0))
					throw new Error('lengthTolerance is in mm and must be zero or positive');
				if (c.pairWith !== undefined) {
					const currentPairs = routingPlan(ctx, workspace.routing).pairs;
					const conflict = currentPairs.find(pair =>
						(pair.nets.includes(net) || pair.nets.includes(String(c.pairWith)))
						&& !(pair.nets.includes(net) && pair.nets.includes(String(c.pairWith))),
					);
					if (conflict)
						throw new Error(`${net} or ${String(c.pairWith)} is already paired with ${conflict.nets.join('/')}`);
				}
				if ((c.pairGap !== undefined || c.lengthTolerance !== undefined) && c.pairWith === undefined
					&& !routingPlan(ctx, workspace.routing).pairs.some(pair => pair.nets.includes(net))) {
					throw new Error(`${net} has no known differential pair; set pairWith in the same change before setting pairGap or lengthTolerance`);
				}
				const override: PlanOverride = {
					net,
					...c.class !== undefined && { class: c.class as NetClass },
					...c.width !== undefined && { width: Number(c.width) },
					...c.minWidth !== undefined && { minWidth: Number(c.minWidth) },
					...c.pairWith !== undefined && { pairWith: String(c.pairWith) },
					...c.pairGap !== undefined && { pairGap: Number(c.pairGap) },
					...c.lengthTolerance !== undefined && { lengthTolerance: Number(c.lengthTolerance) },
					...c.pour !== undefined && { pour: !!c.pour },
				};
				workspace.routing = [...workspace.routing.filter(o => o.net !== net), override];
			}
			return summarizePlan(routingPlan(ctx, workspace.routing));
		},
	},
	{
		name: 'route_board',
		description: 'Autoroute a draft, keeping existing connected copper unless named in reroute (or rerouteAll). Pass nets for a targeted run, including any blocking nets you intend to reroute. Inspect the proposed image and bottlenecks for any open nets. An unchanged failed attempt is skipped. Use placement or previewLayers to compare hypothetical options without editing the board. Layer previews are from-scratch estimates, not stackup or impedance signoff.',
		input: {
			type: 'object',
			properties: {
				nets: { type: 'array', items: { type: 'string' }, description: 'Only route these nets' },
				reroute: { type: 'array', items: { type: 'string' }, description: 'Rip up the existing tracks of these nets and route them again' },
				rerouteAll: { type: 'boolean', description: 'Rip up every existing track and route the whole board again' },
				stitchPads: { type: 'array', items: { type: 'string' }, description: 'Explicit pads REF.PIN (or REF for all) that need a local via for a datasheet or return-path requirement. The net must already have a pour. Pads the routes would close in get a via on their own; no need to name them. Default none.' },
				skipStitch: { type: 'array', items: { type: 'string' }, description: 'Exclude these REF.PIN or REF entries from stitchPads' },
				placement: { type: 'array', items: { type: 'object' }, description: 'Preview-only moves like place_parts: [{ref, x, y, angle?, side?}], body centre in mm from outline bottom-left. An empty array with reroute compares new copper at unchanged placement. The result cannot be applied as routing.' },
				allowConnectorOverhang: { type: 'boolean', description: 'For read-only placement previews, allow connector bodies to extend past the board edge only when their pads remain inside and their plug side faces outward. compare_layouts uses this for valid edge-mounted connectors.' },
				previewOutline: { type: 'array', items: { type: 'number' }, description: 'Absolute outline box from compare_board_sizes, for a dry run with its placement. Existing routing and pours are excluded from this size trial.' },
				previewLayers: { type: 'number', description: 'Read-only from-scratch routing trial on a synthetic even-layer candidate from 2 to 32. No project stackup or copper is changed. Inner-layer thickness, dielectric, plane continuity and impedance are not verified; assumes through vias only.' },
				allowOddAngles: { type: 'boolean', description: 'Also accept long segments that are not at 45 or 90 degrees. They are electrically fine, only untidy: use it when the only thing blocking a net is its angle' },
				forceRetry: { type: 'boolean', description: 'Bypass unchanged-attempt and regression locks when intentionally retrying' },
				pathChecks: pathChecksSchema,
			},
		},
		async run(ctx, input) {
			const pathChecks = readPathChecks(input.pathChecks);
			requireMethod(ctx, 'route');
			const analysis = await ctx.workspace.analysis();
			const live = analysis.snapshot.board;
			if (!live)
				throw new Error(`No PCB data (${ctx.workspace.boardStatus})`);
			const preview = input.placement !== undefined || input.previewOutline !== undefined || input.previewLayers !== undefined;
			let board = live;
			let affected: string[] = [];
			let movedNets: string[] = [];
			let connectorOverhangs: string[] = [];
			const explicitReroute = list(input.reroute);
			if (input.previewOutline !== undefined) {
				const outline = input.previewOutline;
				if (!Array.isArray(outline) || outline.length !== 4 || !outline.every(Number.isFinite)
					|| outline[2] - outline[0] < 1 || outline[3] - outline[1] < 1
					|| outline[2] - outline[0] > 2000 || outline[3] - outline[1] > 2000) {
					throw new Error('previewOutline needs four absolute PCB coordinates and dimensions from 1 to 2000 mm');
				}
				board = { ...live, outline: outline as NonNullable<Board['outline']>, tracks: [], vias: [], pours: [] };
			}
			if (input.previewLayers !== undefined) {
				const count = Number(input.previewLayers);
				if (!isCopperLayerCount(count))
					throw new Error('previewLayers must be an even number from 2 to 32');
				board = boardWithPreviewLayers(board, count);
			}
			if (preview) {
				const parts = Array.isArray(input.placement) ? input.placement : [];
				if ((!parts.length && !explicitReroute.length && input.previewOutline === undefined && input.previewLayers === undefined) || parts.length > live.components.length || parts.some(part => !part || typeof part.ref !== 'string' || !Number.isFinite(part.x) || !Number.isFinite(part.y) || (part.angle !== undefined && !Number.isFinite(part.angle))))
					throw new Error('placement needs ref, x and y in mm and an optional angle for each part');
				if (new Set(parts.map(part => part.ref)).size !== parts.length)
					throw new Error('placement must list each part only once');
				const placed = placeAt(board, parts);
				const isConnector = (ref: string) => analysis.get('topology').component(ref)?.kind === 'connector';
				connectorOverhangs = input.allowConnectorOverhang
					? placed.outside.filter(isConnector)
					: [];
				const outside = placed.outside.filter(ref => !connectorOverhangs.includes(ref));
				const padOutside = input.allowConnectorOverhang ? padsOutsideBoard(placed.board, connectorOverhangs) : [];
				const facingIssues = input.allowConnectorOverhang
					? edgeReport(placed.board, isConnector).connectorIssues?.filter(issue => issue.includes('but the part sits')) ?? []
					: [];
				if (placed.clashes.length || outside.length || padOutside.length || facingIssues.length)
					return { routed: false, preview, clashes: placed.clashes, ...outside.length && { outside }, ...padOutside.length && { connectorPadsOutside: padOutside }, ...facingIssues.length && { connectorDirectionIssues: facingIssues } };
				board = placed.board;
				affected = brokenNets(live, parts.map(part => part.ref));
				const refs = new Set(parts.map(part => part.ref));
				movedNets = [...new Set(board.components.filter(part => refs.has(part.ref)).flatMap(part => part.pads.flatMap(pad => pad.net ? [pad.net] : [])))].sort();
			}
			const placementTrial = input.placement !== undefined && input.previewOutline === undefined && input.previewLayers === undefined;
			const requested = list(input.nets);
			const only = placementTrial && !input.rerouteAll
				? [...new Set([...(requested.length ? requested : movedNets), ...explicitReroute])]
				: requested;
			const drawn = new Set([...board.tracks, ...board.vias].map(t => t.net).filter((n): n is string => !!n));
			const topo = analysis.get('topology');
			const boardNets = new Set(board.components.flatMap(part => part.pads.map(pad => pad.net)).filter((net): net is string => !!net));
			const pourNets = new Set(board.pours.flatMap(pour => pour.net ? [pour.net] : []));
			const badNets = placementTrial ? [...new Set([...requested, ...explicitReroute])].filter(net => !boardNets.has(net)) : [];
			if (badNets.length)
				throw new Error(`Not a PCB pad net: ${badNets.join(', ')}`);
			const planned = routingPlan(analysis, ctx.workspace.routing);
			const plan = placementTrial ? { ...planned, pour: [...pourNets] } : planned;
			const deferGround = [...boardNets].filter(net => topo.isGround(net) && !only.includes(net)
				&& (!placementTrial || pourNets.has(net) || !input.rerouteAll));
			const pendingGround = deferGround.filter(net => !board.pours.some(pour => pour.net === net));
			const localScope = placementTrial && !input.rerouteAll;
			const broken = input.rerouteAll || localScope || !drawn.size ? [] : existingConnectivity(board, plan, [...drawn].filter(n => !deferGround.includes(n) && (!only.length || only.includes(n)))).open;
			const reroute = input.rerouteAll ? [...drawn] : [...new Set([...explicitReroute, ...broken, ...(localScope ? only : [])])].filter(n => drawn.has(n));
			const fixedNets = [...boardNets].filter(n => deferGround.includes(n) || (drawn.has(n) && !reroute.includes(n)) || ((localScope || only.length > 0) && !only.includes(n)));
			const strategy = toBoard(ctx.workspace.strategy, board);
			const skip = new Set(list(input.skipStitch));
			const kept = (name: string) => !skip.has(name) && !skip.has(name.split('.')[0]!);
			const remembered = input.rerouteAll ? [...ctx.workspace.strandedPads].filter(name => kept(name) && stitchable(board, name)) : [];
			const asked = [...new Set(list(input.stitchPads))].filter(kept);
			const named = [...new Set([...asked, ...remembered])];
			const stitch = stitchList(board, named);
			if (!preview)
				asked.filter(name => name.includes('.')).forEach(name => ctx.workspace.strandedPads.add(name));
			const task = buildRouteTask(board, plan, { fixedNets, strategy, stitch });
			const trialed = new Set(task.nets);
			const multiPad = new Set<string>();
			const seenPads = new Set<string>();
			for (const part of board.components) {
				for (const { net } of part.pads) {
					if (!net)
						continue;
					if (seenPads.has(net))
						multiPad.add(net);
					seenPads.add(net);
				}
			}
			const untrialed = (placementTrial ? movedNets : affected).filter(net => multiPad.has(net) && !trialed.has(net));
			const untrialedRequested = requested.filter(net => !trialed.has(net));
			const coverage = {
				...affected.length > 0 && { affectedRoutedNets: affected },
				...(affected.length > 0 || placementTrial) && { affectedNetsNotTrialed: untrialed },
				...placementTrial && {
					trialedNets: task.nets,
					requestedNetsNotTrialed: untrialedRequested,
					movedPadPourNets: movedNets.filter(net => pourNets.has(net)),
					poursRequireRecheck: [...pourNets].sort(),
				},
			};
			if (!task.nets.length && !task.stitch.length)
				return { routed: false, preview, ...coverage, reason: 'Nothing to route: every net is already drawn, left to a pour, or has fewer than two placed pads', notes: task.notes, ...!placementTrial && pendingGround.length && { pendingGround, next: 'Pour the pending ground nets, then run check_ground.' } };
			const boardKey = routingBoardKey(board);
			const stateKey = JSON.stringify([boardKey, plan, strategy]);
			const workspace = ctx.workspace;
			if (!preview && workspace.routingRegressions?.stateKey !== stateKey)
				workspace.routingRegressions = { stateKey, counts: new Map() };
			const regressionCounts = preview ? undefined : workspace.routingRegressions?.counts;
			const exhausted = input.forceRetry === true ? [] : reroute.filter(net => task.nets.includes(net) && (regressionCounts?.get(net) ?? 0) >= 2);
			if (exhausted.length) {
				workspace.routed = undefined;
				workspace.partialRouted = undefined;
				return { routed: false, applyBlocked: exhausted, reason: 'Two whole-net attempts with the same plan and strategy would break existing connectivity on this board.', next: RECOVER_ROUTING };
			}
			const attempt = JSON.stringify([boardKey, task, plan]);
			const previousFailure = input.forceRetry === true ? undefined : ctx.workspace.failedRouting.get(attempt);
			if (previousFailure)
				throw new Error(`Unchanged routing attempt skipped (${previousFailure}). ${RECOVER_ROUTING}`);
			if (!preview) {
				ctx.workspace.routed = undefined;
				ctx.workspace.partialRouted = undefined;
			}
			const result = await routeAndRepair(ctx, board, plan, task, input.allowOddAngles === true);
			const pathComparison = pathChecks.length && result.done
				? {
						before: measurePaths(live, pathChecks),
						draft: measurePaths(withRouting(board, task, result.done.out), pathChecks),
					}
				: undefined;
			const pathFailed = pathComparison?.draft.some(path => !path.accepted) ?? false;
			const failedPathNets = new Set(
				pathComparison?.draft.filter(path => !path.accepted).flatMap(path => path.legs.map(leg => leg.net)) ?? [],
			);
			const worsenedPaths = placementTrial && pathComparison ? pathRegressions(pathComparison.before, pathComparison.draft) : [];
			const belowMinimum = result.done?.check.belowCurrentMinimum ?? [];
			const shapeIssues = input.allowOddAngles === true ? [] : (result.done?.angles ?? []).filter(issue => issue.type === 'segment' && (issue.length ?? Infinity) >= ODD_ANGLE);
			const clearanceNets = result.done?.check.violations.flatMap(violation => violation.fresh) ?? [];
			const blocked = [...new Set([...clearanceNets, ...shapeIssues.map(issue => issue.net), ...belowMinimum.flatMap(({ track }) => track.net ? [track.net] : [])])];
			const problems = result.done ? [...new Set([...result.done.check.open, ...blocked])] : task.nets;
			if (problems.length && (result.done || !/timeout|cancel|stopp?ed|abort|timed out/i.test(result.error))) {
				ctx.workspace.failedRouting.set(attempt, problems.slice(0, 12).join(', '));
				if (ctx.workspace.failedRouting.size > 6)
					ctx.workspace.failedRouting.delete(ctx.workspace.failedRouting.keys().next().value!);
			}
			const remove = reroute.filter(net => task.nets.includes(net));
			const regressions = !preview && result.done ? existingConnectivity(board, plan, remove.filter(net => problems.includes(net))).connected : [];
			if (regressionCounts) {
				for (const net of regressions)
					regressionCounts.set(net, (regressionCounts.get(net) ?? 0) + 1);
			}
			const blockedNetSet = new Set([...problems, ...regressions, ...failedPathNets]);
			const cleanNets = result.done ? task.nets.filter(net => !blockedNetSet.has(net)) : [];
			if (!preview && !pathFailed && !regressions.length && !blocked.length && !problems.length && result.done && (result.done.out.tracks.length || result.done.out.vias.length)) {
				ctx.workspace.routed = { out: result.done.out, remove, nets: task.nets, boardKey, pathChecks };
			}
			else if (!preview && result.done && cleanNets.length > 0) {
				const cleanSet = new Set([...cleanNets, ...task.pour.filter(net => !blockedNetSet.has(net))]);
				const partialOut: RouteOutput = {
					tracks: result.done.out.tracks.filter(t => t.net && cleanSet.has(t.net)),
					vias: result.done.out.vias.filter(v => v.net && cleanSet.has(v.net)),
				};
				if (partialOut.tracks.length || partialOut.vias.length) {
					ctx.workspace.partialRouted = {
						out: partialOut,
						remove: remove.filter(net => cleanSet.has(net)),
						rerouted: remove,
						nets: task.nets,
						cleanNets,
						blockedNets: [...blockedNetSet],
						boardKey,
						pathChecks: pathChecks.filter(check => check.legs.every(leg => cleanSet.has(leg.net))),
					};
				}
			}
			const freed = result.done ? guardedPads(board, task, result.done.out) : [];
			const auto = broken.filter(n => !explicitReroute.includes(n));
			const localComparison = placementTrial && result.done ? compareTrialCopper(live, result.done.out, trialed) : undefined;
			const summary = {
				...result.done
					? { ...describeRouting(board, task, plan, result.done, result.rounds), ...routingStats(board, result.done.out, strategy, task.pour) }
					: { routed: false, reason: result.error, open: task.nets, notes: task.notes },
				...pathComparison && { pathComparison },
				...worsenedPaths.length > 0 && { criticalPathRegressions: worsenedPaths },
				...pathFailed && { pathCheckFailed: true, pathAction: 'Compare another placement or routing strategy. This draft cannot be applied with the submitted path checks.' },
				...coverage,
				...localComparison && {
					localComparison,
					previewFindings: [
						...problems.length ? ['routing violations or open nets'] : [],
						...worsenedPaths.length ? ['critical paths regressed against existing copper'] : [],
						...pathFailed ? ['one or more requested path checks did not pass'] : [],
						...untrialed.length || untrialedRequested.length ? ['not all affected or requested nets were trialed'] : [],
						...localComparison.narrowerNets.length ? ['some nets are narrower than existing copper; check required width and return geometry'] : [],
						...!pathChecks.length ? ['critical paths were not specified'] : [],
						...pourNets.size ? ['actual copper fill and isolation spacing were not verified'] : [],
					],
				},
				...result.done && {
					viaComparison: {
						before: live.vias.filter(v => task.nets.includes(v.net ?? '') && !task.pour.includes(v.net ?? '')).length,
						draft: result.done.out.vias.filter(v => task.nets.includes(v.net ?? '') && !task.pour.includes(v.net ?? '')).length,
					},
				},
				...task.stitch.length && { explicitStitchPads: task.stitch.length },
				...remembered.some(name => !asked.includes(name)) && { rememberedStitchPads: remembered.filter(name => !asked.includes(name)) },
				...freed.length && { groundPadsGivenVias: freed, groundPadsNote: 'The routes had closed these pour-net pads in, so nearby tracks were moved and each pad got its own via. They are written together with the routes.' },
				...!placementTrial && pendingGround.length && { pendingGround, afterApplying: 'Pour these ground nets after writing the signal and supply tracks, then run check_ground.' },
				...auto.length && { reroutedIncomplete: auto, note: 'These nets had tracks that did not connect all their pads, so they were ripped up and routed again.' },
				...preview && { preview: true, apply: 'Compare against the existing copper and other candidates first. Placement previews do not verify native DRC, final copper fill or isolation.' },
				...connectorOverhangs.length && { connectorOverhangs, connectorOverhangBasis: 'Only connector bodies overhang; all connector pads remain inside the board and the plug faces outward.' },
				...input.previewLayers !== undefined && {
					layerPreview: {
						layers: Number(input.previewLayers),
						assumptions: [
							'Tracks, vias and pours are removed for this from-scratch routing comparison.',
							'Current widths and clearances are reused; inner-layer copper thickness and dielectric stackup are not verified.',
							'Ground nets are deferred to hypothetical plane or pour regions; plane continuity, isolation splits and controlled impedance are not checked.',
							'Generated vias span all layers. Blind/buried vias and sequential lamination are unsupported.',
						],
						next: 'Compare open nets, width violations, via count and path quality across candidates. Choose the lowest supported layer count that meets circuit requirements. Obtain the exact fabrication stackup before claiming impedance compliance. After user confirmation, set_copper_layer_count, route again on the real stackup, then apply and run native DRC.',
					},
				},
				...!preview && (ctx.workspace.routed || ctx.workspace.partialRouted) && {
					written: false,
					toWrite: 'Nothing is on the PCB yet. This is a draft: call apply_routing to write it.',
				},
				...(regressions.length || blocked.length) && {
					applyBlocked: [...new Set([...regressions, ...blocked])],
					reason: blocked.length ? 'Resolve clearance, angle or current-width issues before applying.' : 'This draft would replace previously connected copper with a failing route.',
				},
				...ctx.workspace.partialRouted && {
					cleanNets: ctx.workspace.partialRouted.cleanNets,
					partialApplyHint: 'Some nets routed cleanly while others had issues. Call apply_routing with allowPartial: true (or nets: [...]) to commit only the clean nets and fix the remaining ones separately.',
				},
				...problems.length && {
					bottlenecks: routingBottlenecks(board, problems, result.done ? task.nets : [], task.clearance),
					coordinates: board.outline ? 'mm from the outline bottom-left' : 'absolute PCB mm',
					next: RECOVER_ROUTING,
				},
			};
			const rasterize = ctx.workspace.host.rasterize;
			if (!rasterize || ctx.vision === false || !board.outline)
				return summary;
			const replaced = new Set(result.done ? task.nets : []);
			const keptTracks = board.tracks.filter(track => !replaced.has(track.net ?? ''));
			const { svg, width, height } = layoutSvg(board, analysis.get('topology').isGround, 1024, {
				tracks: [...keptTracks, ...result.done?.out.tracks ?? []],
				vias: [...board.vias.filter(via => !replaced.has(via.net ?? '')), ...result.done?.out.vias ?? []],
				strategy,
				keptTracks,
				open: result.done?.check.open ?? task.nets,
				pinches: result.done?.out.tracks.filter(track => track.net && task.preferFullWidth?.includes(track.net) && track.width < (plan.nets.find(net => net.net === track.net)?.width ?? 0) - 1e-3),
			});
			try {
				return new WithImages({ ...summary, picture: 'Existing tracks are dim, proposed tracks are bright, pads of open nets are orange, and narrow supply sections are dashed yellow.' }, [{ mediaType: 'image/png', data: await rasterize(svg, width, height) }]);
			}
			catch {
				return summary;
			}
		},
	},
	{
		name: 'compare_layouts',
		description: 'Compare up to three meaningful placement candidates against the current PCB without writing anything. Each candidate parts list contains only changed parts at body-centre mm coordinates relative to the outline; unlisted parts stay where they are. The current placement is always included as the baseline. All candidates use the same routing plan and path checks; existing copper trials reroute the union of affected nets, while unrouted boards trial from scratch. Returns hard geometry findings, disclosed appearance measurements, route results and candidate images when available. No single opaque score is produced; choose among feasible trade-offs and explain the evidence.',
		input: {
			type: 'object',
			properties: {
				candidates: { type: 'array', items: { type: 'object' }, description: 'One to three proposals: [{name,parts:[{ref,x,y,angle?,side?}]}]. Coordinates and angle use get_layout_context / place_parts conventions. Parts are overrides; omitted parts remain at their current positions.' },
				nets: { type: 'array', items: { type: 'string' }, description: 'Optional additional nets to include in every routing trial; affected candidate nets and path-check nets are included automatically.' },
				pathChecks: pathChecksSchema,
			},
			required: ['candidates'],
		},
		async run(ctx, input) {
			const analysis = await ctx.workspace.analysis();
			const live = analysis.snapshot.board;
			if (!live?.outline)
				throw new Error('compare_layouts needs a PCB with a board outline');
			if (live.outline[2] <= live.outline[0] || live.outline[3] <= live.outline[1])
				throw new Error('compare_layouts needs a valid non-zero board outline');
			if (!live.components.length)
				throw new Error('The PCB has no components to compare');
			const proposals = readLayoutCandidates(input.candidates, live);
			const pathChecks = readPathChecks(input.pathChecks);
			const boardNets = new Set(live.components.flatMap(part => part.pads.flatMap(pad => pad.net ? [pad.net] : [])));
			const requestedNets = list(input.nets);
			const unknownNets = [...new Set([...requestedNets, ...pathChecks.flatMap(path => path.legs.map(leg => leg.net))])]
				.filter(net => !boardNets.has(net));
			if (unknownNets.length)
				throw new Error(`Not a PCB pad net: ${unknownNets.join(', ')}`);

			const trialNets = new Set([...requestedNets, ...pathChecks.flatMap(path => path.legs.map(leg => leg.net))]);
			for (const candidate of proposals) {
				for (const move of candidate.parts) {
					const part = live.components.find(item => item.ref === move.ref)!;
					for (const pad of part.pads) {
						if (pad.net)
							trialNets.add(pad.net);
					}
				}
			}
			const routedBoard = live.tracks.length > 0 || live.vias.length > 0 || live.pours.length > 0;
			if (!routedBoard) {
				for (const net of boardNets)
					trialNets.add(net);
			}
			const routeTool = routeTools.find(tool => tool.name === 'route_board');
			if (!routeTool)
				throw new Error('route_board is unavailable');

			const names = ['Current layout', ...proposals.map(candidate => candidate.name)];
			const images: Image[] = [];
			const imageNames: string[] = [];
			const results = [];
			for (const [index, candidate] of [{ name: 'Current layout', parts: [] as PlaceRequest[] }, ...proposals].entries()) {
				ctx.onProgress?.(`Comparing layout ${index + 1}/${names.length}: ${names[index]}`);
				const changes = index === 0 ? [] : candidate.parts;
				const preview = placeAt(live, changes);
				const bodyOverlaps = placementOverlaps(preview.board);
				const isConnector = (ref: string) => analysis.get('topology').component(ref)?.kind === 'connector';
				const connector = edgeReport(preview.board, isConnector);
				const connectorDirectionIssues = connector.connectorIssues?.filter(issue => issue.includes('but the part sits')) ?? [];
				const connectorOverhangs = preview.outside.filter(isConnector);
				const offBoard = preview.outside.filter(ref => !connectorOverhangs.includes(ref));
				const movedConnectors = changes.filter(move => isConnector(move.ref)).map(move => move.ref);
				const connectorPadsOutside = padsOutsideBoard(preview.board, movedConnectors);
				const bottomParts = preview.board.components.filter(part => part.pads.length && part.side === 'bottom').map(part => part.ref);
				const assemblyConflict = ctx.workspace.assembly === 'single' ? bottomParts : [];
				const invalidSideChanges = changes.flatMap((move) => {
					const part = live.components.find(item => item.ref === move.ref)!;
					if (!move.side || move.side === part.side)
						return [];
					const invalid = !part.pads.length || part.pads.some(pad => pad.drill || pad.layer === 'all');
					return invalid ? [part.ref] : [];
				});
				const geometryOk = !preview.clashes.length && !offBoard.length && !connectorPadsOutside.length
					&& !bodyOverlaps.length && !connector.crossingEdge?.length && !connectorDirectionIssues.length
					&& !assemblyConflict.length && !invalidSideChanges.length;
				const appearance = layoutAppearance(preview.board, analysis);
				let routing: Record<string, unknown> = { status: 'not-run' };
				let routedImage: Image | undefined;
				if (geometryOk && trialNets.size > 0) {
					try {
						const raw = await routeTool.run(ctx, {
							placement: changes,
							nets: [...trialNets],
							reroute: [...trialNets],
							allowConnectorOverhang: connectorOverhangs.length > 0,
							...!routedBoard && { rerouteAll: true },
							...pathChecks.length && { pathChecks },
						});
						const routeResult = raw instanceof WithImages ? raw.result : raw;
						routedImage = raw instanceof WithImages ? raw.images[0] : undefined;
						routing = layoutRouteSummary(routeResult);
					}
					catch (error) {
						routing = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
					}
				}
				else if (geometryOk) {
					routing = { status: 'not-needed', reason: 'No affected, requested or path-check nets need a routing comparison.' };
				}
				if (!routedImage && ctx.vision !== false && ctx.workspace.host.rasterize) {
					try {
						const { svg, width, height } = layoutSvg(preview.board, analysis.get('topology').isGround, 1024);
						routedImage = { mediaType: 'image/png', data: await ctx.workspace.host.rasterize(svg, width, height) };
					}
					catch {
						// 不用处理
					}
				}
				if (routedImage)
					images.push(routedImage);
				if (routedImage)
					imageNames.push(names[index]!);
				results.push({
					name: names[index]!,
					...index > 0 && { proposal: true },
					geometry: {
						valid: geometryOk,
						...preview.clashes.length && { overlaps: preview.clashes },
						...offBoard.length && { offBoard },
						...connectorOverhangs.length && { connectorBodiesOverhang: connectorOverhangs },
						...connectorPadsOutside.length && { connectorPadsOutside },
						...bodyOverlaps.length && { overlapsIncludingFixedParts: bodyOverlaps },
						...connector.crossingEdge && { partsAcrossBoardEdge: connector.crossingEdge },
						...connectorDirectionIssues.length && { connectorDirectionIssues },
						...connector.connectorIssues?.length && { connectorInterfaceFindings: connector.connectorIssues },
						...assemblyConflict.length && { assemblyConflict: bottomParts },
						...invalidSideChanges.length && { unsupportedSideChanges: invalidSideChanges },
						...bottomParts.length && ctx.workspace.assembly === undefined && { assemblyChoiceUnknown: bottomParts },
					},
					appearance,
					routing,
				});
			}
			const note = routedBoard
				? `Existing copper is preserved in the preview; every candidate submits the same union of candidate-affected, requested and path-check nets (${trialNets.size} requested). The router reports any nets it could not trial. Existing pours are not refilled.`
				: `Unrouted candidates use the same routing plan and submit all ${trialNets.size} board nets for from-scratch trials. The router reports any nets it could not trial.`;
			const limitations = [
				'Appearance measurements are descriptive heuristics, not electrical rules or a pass/fail score.',
				'The comparison does not certify native DRC, actual copper fills, enclosure fit, datasheet keepouts, impedance or manufacturing sign-off.',
				...routedBoard && trialNets.size && live.pours.length ? ['Poured nets may not be trialed and their actual fill must be checked separately.'] : [],
				...routedBoard && !trialNets.size ? ['No affected/requested nets were available for routing comparison.'] : [],
				...ctx.workspace.assembly === undefined && results.some(result => (result.geometry as { assemblyChoiceUnknown?: string[] }).assemblyChoiceUnknown) ? ['Assembly-side choice is not recorded; bottom-side assembly feasibility remains unknown.'] : [],
			];
			return images.length
				? new WithImages({ baseline: 'Current layout', candidates: results, requestedNets: [...trialNets].sort(), comparisonBasis: note, limitations, imageOrder: imageNames }, images)
				: { baseline: 'Current layout', candidates: results, requestedNets: [...trialNets].sort(), comparisonBasis: note, limitations };
		},
	},
	{
		name: 'preview_layout',
		description: 'Read-only placement and routing trial against existing copper. By default re-routes only multi-pad nets on the moved parts, including ground nets without an existing pour. Existing pours are not recalculated. Pass parts:[] with nets to compare a copper-only alternative. Check previewFindings, criticalPathRegressions, localComparison and pours requiring recheck; a connected trial is not placement approval.',
		input: {
			type: 'object',
			properties: {
				parts: { type: 'array', items: { type: 'object' }, description: 'Candidate moves [{ref,x,y,angle?,side?}], body centre in mm from outline bottom-left, same coordinates as get_layout_context' },
				nets: { type: 'array', items: { type: 'string' }, description: 'Optional subset of nets to trial; inspect affectedNetsNotTrialed' },
				rerouteAll: { type: 'boolean', description: 'Trial the whole board from scratch instead of only nets affected by these moves' },
				pathChecks: pathChecksSchema,
			},
			required: ['parts'],
		},
		async run(ctx, input) {
			const nets = list(input.nets);
			if (!Array.isArray(input.parts) || (!input.parts.length && (!nets.length || input.rerouteAll === true)))
				throw new Error('Provide candidate parts, or parts: [] and explicit nets for a local copper-only trial');
			const routeBoard = routeTools.find(tool => tool.name === 'route_board');
			if (!routeBoard)
				throw new Error('route_board is unavailable');
			return routeBoard.run(ctx, {
				placement: input.parts,
				...Array.isArray(input.nets) && { nets: input.nets },
				...!input.parts.length && { reroute: nets },
				...input.rerouteAll === true && { rerouteAll: true },
				...input.pathChecks !== undefined && { pathChecks: input.pathChecks },
			});
		},
	},
	{
		name: 'apply_routing',
		description: 'Write tracks and vias from the last route_board result after confirmation. Pass nets to write only a chosen subset of nets, or allowPartial: true when a multi-net run had some clean nets and some open/blocked nets. Replace copper on rerouted nets, rebuild pours and check ground connectivity. When supported, verification contains the native DRC result after writing. A successful write does not clear errors reported by verification.',
		input: {
			type: 'object',
			properties: {
				nets: { type: 'array', items: { type: 'string' }, description: 'Optional subset of clean routed nets to write' },
				allowPartial: { type: 'boolean', description: 'Commit all clean nets from a partially failing route_board run, leaving open/blocked nets untouched' },
			},
		},
		write: true,
		async run(ctx, input) {
			const requestedNets = list(input?.nets);
			const usePartial = (input?.allowPartial === true || requestedNets.length > 0) && !ctx.workspace.routed && !!ctx.workspace.partialRouted;
			const source = ctx.workspace.routed ?? (usePartial ? ctx.workspace.partialRouted : undefined);
			if (!source) {
				if (ctx.workspace.partialRouted)
					throw new Error(`The last route_board had issues on ${ctx.workspace.partialRouted.blockedNets.join(', ')}; pass allowPartial: true or an explicit nets subset from [${ctx.workspace.partialRouted.cleanNets.join(', ')}] to commit only the clean nets`);
				throw new Error('No draft to write: route_board first. If it was just called, its draft was already written, or every net in it was open or listed in applyBlocked');
			}
			const availableNets: string[] = ctx.workspace.routed
				? ctx.workspace.routed.nets
				: ctx.workspace.partialRouted!.cleanNets;
			const selectedNets = requestedNets.length ? requestedNets : availableNets;
			const invalidNets = requestedNets.filter(net => !availableNets.includes(net));
			if (invalidNets.length)
				throw new Error(`Cannot apply ${invalidNets.join(', ')}: not among the clean routed nets [${availableNets.join(', ')}]`);
			const selectedSet = new Set(selectedNets);
			const routed = {
				out: requestedNets.length
					? {
							tracks: source.out.tracks.filter(t => t.net && selectedSet.has(t.net)),
							vias: source.out.vias.filter(v => v.net && selectedSet.has(v.net)),
						}
					: source.out,
				remove: source.remove.filter(net => selectedSet.has(net)),
				nets: selectedNets,
				boardKey: source.boardKey,
				pathChecks: source.pathChecks?.filter(check => check.legs.every(leg => selectedSet.has(leg.net))),
			};
			await ctx.workspace.refresh({ pcbOnly: true });
			const board = ctx.workspace.snapshot?.board;
			const ids = board?.layerIds;
			if (!ids)
				throw new Error(`No PCB data (${ctx.workspace.boardStatus})`);
			const changes = routingBoardChanges(routed.boardKey, routingBoardKey(board));
			if (changes.length)
				throw new Error(`PCB geometry or rules changed since routing: ${changes.join('; ')}. Run route_board again before applying.`);
			const rerouted = ctx.workspace.routed ? [] : ctx.workspace.partialRouted!.rerouted;
			const stale = staleCopper(board, rerouted.filter(net => !routed.remove.includes(net)), routed.out, board.rules?.clearance ?? 0.15);
			routed.remove.push(...stale);
			const draft = draftOf(routed.out, ids, routed.remove);
			const lost = draft.tracks.find(t => !t.layer);
			if (lost)
				throw new Error(`A ${lost.net} track is on a layer this board does not have`);
			const zh = ctx.locale === 'zh';
			const pour = new Set(board.pours.map(p => p.net).filter(Boolean));
			const stitch = draft.vias.filter(v => pour.has(v.net)).length;
			const lines = [
				zh ? `布 ${routed.nets.length} 个网络：${draft.tracks.length} 段导线、${draft.vias.length} 个过孔` : `Route ${routed.nets.length} nets: ${draft.tracks.length} track segments, ${draft.vias.length} vias`,
				...stitch ? [zh ? `其中 ${stitch} 个过孔是铺铜网络焊盘下到另一层铜皮的缝合孔` : `${stitch} of the vias stitch pour-net pads down to the pour on the other layer`] : [],
				...routed.remove.length ? [zh ? `先删掉这些网络原有的线：${routed.remove.join('、')}` : `First delete the existing tracks of ${routed.remove.join(', ')}`] : [],
				zh ? '如原生 DRC 持续报连接错误，保存 PCB 并重开该标签页后复查' : 'If native connection errors persist, save and reopen the PCB tab for a final DRC',
			];
			let drawn: { tracks: number; vias: number; pours?: number } = { tracks: 0, vias: 0 };
			const result = await draw(ctx, 'drawRouting', lines, async () => {
				drawn = await ctx.workspace.host.drawRouting!(draft);
			});
			if (!result.applied)
				return result;
			ctx.workspace.routed = undefined;
			ctx.workspace.partialRouted = undefined;
			if (drawn.tracks !== draft.tracks.length || drawn.vias !== draft.vias.length)
				return { ...result, drawn, warning: `EasyEDA only wrote ${drawn.tracks}/${draft.tracks.length} tracks and ${drawn.vias}/${draft.vias.length} vias. Inspect the live board and run_drc before retrying.` };
			const unfilled = pour.size && !drawn.pours;
			if (unfilled)
				return { ...result, drawn, warning: 'EasyEDA did not confirm that all pours were rebuilt. Rebuild them (Shift+B) before judging pour connectivity with run_drc.' };
			if (input?.verify === false)
				return { ...result, drawn, ...stale.length && { removedToo: stale } };
			const topology = (await ctx.workspace.analysis()).get('topology');
			const pendingGround = topology.netNames.filter(net => topology.isGround(net) && !pour.has(net));
			const ground = [...pour].some(net => net && topology.isGround(net)) ? await stitchGround(ctx, false) : undefined;
			let verification: Awaited<ReturnType<typeof verifyPcbDrc>> | { passed: false; error: string } | undefined;
			if (ctx.workspace.host.runDrc && ctx.workspace.host.supports?.('runDrc') !== false) {
				try {
					verification = await verifyPcbDrc(ctx.workspace, true);
				}
				catch (error) {
					verification = { passed: false, error: error instanceof Error ? error.message : String(error) };
				}
			}
			return {
				...result,
				drawn,
				...stale.length && { removedToo: stale, removedWhy: 'Their old tracks were in the way of the new ones; route these nets next.' },
				...routed.pathChecks?.length && {
					pathReadback: ctx.workspace.snapshot?.board
						? measurePaths(ctx.workspace.snapshot.board, routed.pathChecks)
						: { unavailable: true },
				},
				...ground !== undefined && { ground },
				...verification !== undefined && { verification },
				...pendingGround.length && { pendingGround, next: 'Pour the pending ground nets and run check_ground before final DRC.' },
			};
		},
	},
	{
		name: 'draw_copper',
		description: 'Surgically draw custom PCB tracks and/or vias by exact board-relative mm coordinates: ideal for switching-regulator hot loops, wide short power straps, Kelvin sense pairs, RF short links, thermal-pad via arrays, or manual jumpers where full-net autorouting is too rigid. Checks copper-to-copper, board-edge and hole clearances before writing. Pass preview: true to validate without writing; by default refuses clearance violations unless allowClearanceWarning: true is passed for intentional tight/custom ties.',
		input: {
			type: 'object',
			properties: {
				tracks: { type: 'array', items: { type: 'object' }, description: 'Polylines: [{net:"SW",layer:"top",width:0.8,points:[[12,8],[14.5,8],[15,8.5]]}] in mm from outline bottom-left' },
				vias: { type: 'array', items: { type: 'object' }, description: 'Vias: [{net:"GND",x:10.5,y:12,drill?:0.3,diameter?:0.6}] in mm from outline bottom-left' },
				replaceNets: { type: 'array', items: { type: 'string' }, description: 'Optional nets whose existing tracks and vias are deleted before writing these primitives' },
				preview: { type: 'boolean', description: 'Only validate clearance and geometry without writing to the PCB' },
				allowClearanceWarning: { type: 'boolean', description: 'Allow writing even when a segment/via is closer than the default clearance rule (still reported in warnings)' },
			},
		},
		write: true,
		async run(ctx, input) {
			requireMethod(ctx, 'drawRouting');
			const analysis = await ctx.workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board?.outline || !board.layerIds)
				throw new Error(`No PCB data with an outline (${ctx.workspace.boardStatus})`);
			const topo = analysis.get('topology');
			const knownNets = new Set([
				...topo.netNames,
				...board.components.flatMap(c => c.pads.map(p => p.net).filter((n): n is string => !!n)),
			]);
			const plan = routingPlan(analysis, ctx.workspace.routing);
			const [ox, oy, ox2, oy2] = board.outline;
			const rawTracks = Array.isArray(input.tracks) ? input.tracks as Array<Record<string, unknown>> : [];
			const rawVias = Array.isArray(input.vias) ? input.vias as Array<Record<string, unknown>> : [];
			const replaceNets = [...new Set(list(input.replaceNets))];
			if (!rawTracks.length && !rawVias.length)
				throw new Error('Provide at least one track polyline in tracks or one via in vias');
			for (const net of replaceNets) {
				if (!knownNets.has(net))
					throw new Error(`No net ${net}`);
			}
			const segments: RouteOutput['tracks'] = [];
			for (const [idx, item] of rawTracks.entries()) {
				const net = String(item.net ?? '').trim();
				if (!net || !knownNets.has(net))
					throw new Error(`tracks[${idx}]: unknown or empty net "${net}"`);
				const layer = String(item.layer ?? '').trim();
				if (!board.copperLayers.includes(layer))
					throw new Error(`tracks[${idx}]: layer must be one of ${board.copperLayers.join(', ')}`);
				const width = item.width === undefined ? (plan.nets.find(n => n.net === net)?.width ?? plan.defaults.width) : Number(item.width);
				if (!Number.isFinite(width) || width <= 0)
					throw new Error(`tracks[${idx}]: width must be positive mm`);
				const pts = Array.isArray(item.points) ? item.points as unknown[] : [];
				if (pts.length < 2 || pts.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(v => typeof v === 'number' && Number.isFinite(v))))
					throw new Error(`tracks[${idx}]: points must contain at least 2 finite [x, y] pairs in mm`);
				for (let i = 1; i < pts.length; i++) {
					const [ax, ay] = pts[i - 1] as [number, number];
					const [bx, by] = pts[i] as [number, number];
					if (Math.hypot(bx - ax, by - ay) < 1e-4)
						throw new Error(`tracks[${idx}]: zero-length segment at point ${i}`);
					segments.push({ net, layer, x1: ax + ox, y1: ay + oy, x2: bx + ox, y2: by + oy, width });
				}
			}
			const vias: RouteOutput['vias'] = rawVias.map((item, idx) => {
				const net = String(item.net ?? '').trim();
				if (!net || !knownNets.has(net))
					throw new Error(`vias[${idx}]: unknown or empty net "${net}"`);
				const x = Number(item.x);
				const y = Number(item.y);
				if (!Number.isFinite(x) || !Number.isFinite(y))
					throw new Error(`vias[${idx}]: x and y must be finite mm coordinates`);
				const drill = item.drill === undefined ? plan.defaults.viaDrill : Number(item.drill);
				const diameter = item.diameter === undefined ? plan.defaults.viaDiameter : Number(item.diameter);
				if (!Number.isFinite(drill) || drill <= 0 || !Number.isFinite(diameter) || diameter <= drill)
					throw new Error(`vias[${idx}]: diameter must be greater than positive drill in mm`);
				return { net, x: x + ox, y: y + oy, drill, diameter };
			});

			const clearance = board.rules?.clearance ?? plan.defaults.clearance;
			const edgeClearance = board.rules?.edge ?? 0;
			const holeClearance = board.rules?.hole ?? 0.3;
			const removedSet = new Set(replaceNets);
			const unassigned = '\0';
			const existing = copperOf({
				...board,
				tracks: board.tracks.filter(t => !t.net || !removedSet.has(t.net)).map(t => ({ ...t, net: t.net || unassigned })),
				vias: board.vias.filter(v => !v.net || !removedSet.has(v.net)).map(v => ({ ...v, net: v.net || unassigned })),
				components: board.components.map(c => ({ ...c, pads: c.pads.map(p => ({ ...p, net: p.net || unassigned })) })),
			});
			const added = copperOf({
				...board,
				tracks: segments,
				vias,
				components: [],
			});
			const holes = board.components.flatMap(part => (part.holes ?? []).map(([hx1, hy1, hx2, hy2]) => ({
				kind: 'rect' as const,
				x: (hx1 + hx2) / 2,
				y: (hy1 + hy2) / 2,
				w: hx2 - hx1,
				h: hy2 - hy1,
			})));
			const violations: string[] = [];
			let minMeasuredGap = Infinity;
			for (const item of added) {
				if (item.box[0] < ox + edgeClearance - 1e-4 || item.box[1] < oy + edgeClearance - 1e-4 || item.box[2] > ox2 - edgeClearance + 1e-4 || item.box[3] > oy2 - edgeClearance + 1e-4)
					violations.push(`${item.what} (${item.net}) extends outside board edge margin (${mm(edgeClearance)}mm)`);
				for (const hole of holes) {
					const d = gap(item.shape, hole).d;
					if (d < holeClearance - 1e-3)
						violations.push(`${item.what} (${item.net}) is ${mm(d)}mm from a non-plated hole (need ${mm(holeClearance)}mm)`);
				}
				for (const other of existing) {
					if (other.net === item.net || !sharedLayers(item, other, board.copperLayers).length)
						continue;
					const hit = gap(item.shape, other.shape);
					minMeasuredGap = Math.min(minMeasuredGap, hit.d);
					if (hit.d < clearance - 1e-4) {
						const otherLabel = other.net === unassigned ? `${other.ref ?? ''}.${other.pad ?? 'unassigned'}` : other.net;
						violations.push(`${item.net} ↔ ${otherLabel}: ${mm(hit.d)}mm at (${mm(hit.x - ox)}, ${mm(hit.y - oy)})mm, need ${mm(clearance)}mm`);
					}
				}
			}
			for (let i = 0; i < added.length; i++) {
				for (let j = i + 1; j < added.length; j++) {
					const a = added[i]!;
					const b = added[j]!;
					if (a.net === b.net || !sharedLayers(a, b, board.copperLayers).length)
						continue;
					const hit = gap(a.shape, b.shape);
					minMeasuredGap = Math.min(minMeasuredGap, hit.d);
					if (hit.d < clearance - 1e-4)
						violations.push(`${a.net} ↔ ${b.net} (new copper): ${mm(hit.d)}mm at (${mm(hit.x - ox)}, ${mm(hit.y - oy)})mm, need ${mm(clearance)}mm`);
				}
			}
			const checkSummary = {
				segments: segments.length,
				vias: vias.length,
				...Number.isFinite(minMeasuredGap) && { minClearanceMm: mm(minMeasuredGap) },
				clearanceRuleMm: mm(clearance),
				violations: violations.slice(0, 20),
			};
			if (input.preview === true) {
				return { preview: true, ok: violations.length === 0, ...checkSummary };
			}
			if (violations.length && input.allowClearanceWarning !== true) {
				return {
					applied: false,
					reason: 'Custom copper violates clearance or board-edge rules; adjust coordinates/width or pass allowClearanceWarning: true if intentional.',
					...checkSummary,
				};
			}
			const draft = draftOf({ tracks: segments, vias }, board.layerIds, replaceNets);
			const netsTouched = [...new Set([...segments.map(s => s.net!), ...vias.map(v => v.net!)])];
			const zh = ctx.locale === 'zh';
			const lines = [
				zh
					? `手动绘制铜皮（${netsTouched.join('、')}）：${segments.length} 段导线、${vias.length} 个过孔`
					: `Draw custom copper (${netsTouched.join(', ')}): ${segments.length} track segments, ${vias.length} vias`,
				...replaceNets.length ? [zh ? `先清除这些网络的旧铜皮：${replaceNets.join('、')}` : `First remove old copper of: ${replaceNets.join(', ')}`] : [],
				...violations.length ? [zh ? `注意：包含 ${violations.length} 处小于默认净距的位置` : `Note: includes ${violations.length} spots tighter than default clearance`] : [],
			];
			let drawn: { tracks: number; vias: number; pours?: number } = { tracks: 0, vias: 0 };
			const result = await draw(ctx, 'drawRouting', lines, async () => {
				drawn = await ctx.workspace.host.drawRouting!(draft);
			});
			if (!result.applied)
				return result;
			return {
				...result,
				drawn,
				...checkSummary,
				next: 'Run run_drc (and check_ground if pours were affected) to verify the updated copper.',
			};
		},
	},
];

function draftOf(out: RouteOutput, ids: NonNullable<Board['layerIds']>, remove: string[]): RoutingDraft {
	return {
		tracks: out.tracks.map(t => ({ net: t.net!, layer: ids[t.layer]!, x1: mil(t.x1), y1: mil(t.y1), x2: mil(t.x2), y2: mil(t.y2), width: mil(t.width) })),
		vias: out.vias.map(v => ({ net: v.net!, x: mil(v.x), y: mil(v.y), diameter: mil(v.diameter), drill: mil(v.drill) })),
		remove,
	};
}

const STITCH_ROUNDS = 2;

export function stitchList(board: Board, names: string[]): 'none' | Array<{ net: string; x: number; y: number; layer: string }> {
	if (!names.length)
		return 'none';
	const pour = new Set(board.pours.map(p => p.net));
	const out: Array<{ net: string; x: number; y: number; layer: string }> = [];
	const missing: string[] = [];
	for (const name of names) {
		const dot = name.indexOf('.');
		const ref = dot < 0 ? name : name.slice(0, dot);
		const pin = dot < 0 ? undefined : name.slice(dot + 1);
		const pads = board.components.find(c => c.ref === ref)?.pads.filter(p => p.net && pour.has(p.net) && p.layer !== 'all' && (!pin || p.number === pin)) ?? [];
		if (!pads.length)
			missing.push(name);
		out.push(...pads.map(p => ({ net: p.net!, x: p.x, y: p.y, layer: p.layer })));
	}
	if (missing.length)
		throw new Error(`stitchPads: no surface-mount pad of a poured net at ${missing.join(', ')} (pour the net first; through-hole pads reach both layers already)`);
	return out;
}

function stitchable(board: Board, name: string): boolean {
	const [ref, pin] = name.split('.');
	const pour = new Set(board.pours.map(p => p.net));
	return !!board.components.find(c => c.ref === ref)?.pads.some(p => p.number === pin && p.net && pour.has(p.net) && p.layer !== 'all');
}

function guardedPads(board: Board, task: RouteTask, out: RouteOutput): string[] {
	const ends = out.tracks.filter(t => task.pour.includes(t.net ?? ''));
	const mine = (task.guard ?? []).filter(g => ends.some(t => t.net === g.net && t.layer === g.layer
		&& Math.min(Math.hypot(t.x1 - g.x, t.y1 - g.y), Math.hypot(t.x2 - g.x, t.y2 - g.y)) < 0.05));
	return board.components.flatMap(c => c.pads.filter(p => mine.some(g => g.net === p.net && g.layer === p.layer && g.x === p.x && g.y === p.y)).map(p => `${c.ref}.${p.number}`));
}

function localGroundPaths(board: Board, plan: ReturnType<typeof routingPlan>, net: string) {
	return groundPaths(board, net, {
		width: plan.nets.find(item => item.net === net)?.width ?? plan.defaults.width,
		minWidth: plan.defaults.minWidth,
		clearance: board.rules?.clearance ?? plan.defaults.clearance,
		via: { diameter: plan.defaults.viaDiameter, drill: plan.defaults.viaDrill },
	});
}

async function stitchGround(ctx: ToolContext, stitch: boolean, net?: string, brief = false) {
	const zh = ctx.locale === 'zh';
	let added = 0;
	let previousOpen: number | undefined;
	for (let round = 0; ; round++) {
		const analysis = await ctx.workspace.analysis();
		const board = analysis.snapshot.board;
		if (!board)
			throw new Error(`No PCB data (${ctx.workspace.boardStatus})`);
		const isGround = analysis.get('topology').isGround;
		const nets = [...new Set(board.pours.map(p => p.net).filter((name): name is string => !!name && (net ? name === net : isGround(name))))];
		const checks = nets.map(n => pourConnectivity(board, n)).filter(c => !!c);
		const plan = routingPlan(analysis, ctx.workspace.routing);
		const sameLayerLinks = board.layerIds
			? checks.flatMap((check) => {
					const width = plan.nets.find(item => item.net === check.net)?.width ?? plan.defaults.width;
					const clearance = board.rules?.clearance ?? plan.defaults.clearance;
					return sameLayerGroundBridges(board, check.net, width, clearance).map(bridge => ({
						net: check.net,
						pads: bridge.pads,
						layer: bridge.track.layer,
						lengthMm: mm(bridge.length),
						track: bridge.track,
					}));
				}).slice(0, 24)
			: [];
		const straight = new Set(sameLayerLinks.flatMap(link => link.pads));
		const findPaths = () => board.layerIds && !brief
			? checks.flatMap(check => check.cut.some(g => !g.pads.some(p => straight.has(p)))
					? localGroundPaths(board, plan, check.net).filter(p => !p.pads.some(id => straight.has(id))).map(p => ({
							net: check.net,
							pads: p.pads,
							layers: [...new Set(p.tracks.map(t => t.layer))],
							lengthMm: mm(p.length),
							vias: p.vias.length,
						}))
					: [])
			: [];
		const report = (localPaths = findPaths()) => ({
			nets: checks.map(c => ({ net: c.net, islands: c.islands, cutOff: c.cut.map(g => g.pads.join(' ')) })),
			...sameLayerLinks.length && { sameLayerLinks },
			...localPaths.length && { localPaths, connect: 'connect_ground with one pad of a group ties it in along the path listed here.' },
			...checks.length !== nets.length && { unverified: nets.filter(name => !checks.some(check => check.net === name)) },
			...added && { stitchVias: added },
		});
		if (!checks.length) {
			return { ...report(), note: nets.length ? 'Rebuild the copper pours (Shift+B), then check the actual fill.' : 'No matching copper pour. Use pour_ground first.' };
		}
		const targets = checks.flatMap(c => c.cut.flatMap(g => g.stitch ? [g.stitch] : []));
		checks.forEach(c => c.cut.forEach(g => g.pads[0] && ctx.workspace.strandedPads.add(g.pads[0])));
		const openCount = checks.flatMap(check => check.cut).reduce((count, group) => count + group.pads.length, 0);
		const withoutLanding = checks.flatMap(c => c.cut.filter(g => !g.stitch).map(g => g.pads.join(' ')));
		const hint = withoutLanding.length ? { withoutLanding, hint: 'These groups need a same-layer connection or a placement/pour adjustment to reach the main copper.' } : {};
		if (previousOpen !== undefined && openCount >= previousOpen)
			return { ...report(), ...hint, note: 'Rebuilt fill did not improve connectivity. Inspect the remaining groups before adding any more vias.' };
		if (!targets.length || !stitch || round >= STITCH_ROUNDS)
			return { ...report(), ...hint, ...targets.length && !stitch && { next: 'check_ground with stitch: true adds one via per cut-off group' } };
		if (!ctx.workspace.host.route || !board.layerIds)
			return { ...report(), error: 'This host cannot route' };
		const routedPlan = { ...plan, pour: [...new Set([...plan.pour, ...nets])] };
		const fixedNets = [...new Set(board.components.flatMap(part => part.pads.flatMap(pad => pad.net ? [pad.net] : [])))];
		const task = buildRouteTask(board, routedPlan, { fixedNets, strategy: toBoard(ctx.workspace.strategy, board), stitch: targets });
		const res = await ctx.workspace.host.route(task);
		if (!res.out?.vias.length)
			return { ...report(), ...hint, error: res.error ?? 'No room for a stitching via right next to these pads. Groups listed under sameLayerLinks or localPaths can be tied in with connect_ground; for the others move a part or a track near them, or start the routing over: delete_copper with nets naming this ground net (old stitching left behind crowds the signals), then route_board with rerouteAll, which reserves vias for every pad found cut off on this board so far, then apply_routing and check_ground with stitch again. Naming only the pads listed here usually cuts off others. Keep hand-placed thermal vias by naming their pads in stitchPads.' };
		previousOpen = openCount;
		const draft = draftOf(res.out, board.layerIds, []);
		let rebuilt = false;
		let vias = 0;
		const done = await draw(ctx, 'drawRouting', [zh ? `给 ${targets.length} 块没接上的地铜皮各打一个缝合孔（${draft.vias.length} 个过孔）` : `Stitch ${targets.length} cut-off ground islands (${draft.vias.length} vias)`], async () => {
			const result = await ctx.workspace.host.drawRouting!(draft);
			rebuilt = !!result.pours;
			vias = result.vias;
		});
		if (!done.applied)
			return { ...report(), ...done };
		added += vias;
		if (!rebuilt)
			return { ...report(), stitchVias: added, note: 'Rebuild copper pours (Shift+B) before checking the remaining pads.' };
	}
}

const TIE_ROUNDS = 3;

async function connectGroundIslands(ctx: ToolContext, net?: string) {
	const zh = ctx.locale === 'zh';
	const stitched = await stitchGround(ctx, true, net, !!ctx.workspace.host.drawRouting);
	if (!('nets' in stitched) || !stitched.nets.some(n => n.cutOff.length) || 'applied' in stitched || !ctx.workspace.host.drawRouting)
		return stitched;
	let tied = 0;
	let left = Infinity;
	for (let round = 0; round < TIE_ROUNDS; round++) {
		const analysis = await ctx.workspace.analysis();
		const board = analysis.snapshot.board;
		if (!board?.layerIds)
			break;
		const plan = routingPlan(analysis, ctx.workspace.routing);
		const open = stitched.nets.flatMap(n => pourConnectivity(board, n.net)?.cut.map(group => ({ net: n.net, pads: group.pads })) ?? []);
		// 上一批没让断口变少，再写也是白加铜
		if (!open.length || open.length >= left)
			break;
		left = open.length;
		let ties: Array<{ pads: string[]; tracks: Board['tracks']; vias: Board['vias'] }> = [];
		for (const name of new Set(open.map(group => group.net))) {
			const width = plan.nets.find(item => item.net === name)?.width ?? plan.defaults.width;
			const straight = sameLayerGroundBridges(board, name, width, board.rules?.clearance ?? plan.defaults.clearance).map(b => ({ pads: b.pads, tracks: [b.track], vias: [] }));
			const done = new Set(straight.flatMap(t => t.pads));
			const paths = localGroundPaths(board, plan, name).filter(p => !p.pads.some(id => done.has(id)));
			ties = [...straight, ...paths];
			if (ties.length)
				break;
		}
		const gap = board.rules?.holeToHole ?? board.rules?.clearance ?? plan.defaults.clearance;
		const placed: Board['vias'] = [];
		ties = ties.filter((tie) => {
			if (tie.vias.some(v => placed.some(w => Math.hypot(v.x - w.x, v.y - w.y) < (v.drill + w.drill) / 2 + gap)))
				return false;
			placed.push(...tie.vias);
			return true;
		});
		if (!ties.length)
			break;
		const draft = draftOf({ tracks: ties.flatMap(t => t.tracks), vias: ties.flatMap(t => t.vias) }, board.layerIds, []);
		let rebuilt = false;
		const pads = ties.map(t => t.pads.join(' ')).join(zh ? '、' : ', ');
		const written = await draw(ctx, 'drawRouting', [zh ? `把旁边打不下孔的地焊盘就近接到主地铜：${pads}（${draft.tracks.length} 段线、${draft.vias.length} 个过孔），不动已有走线` : `Tie ground pads with no room for a via to main copper: ${pads} (${draft.tracks.length} tracks, ${draft.vias.length} vias), existing routing untouched`], async () => {
			rebuilt = !!(await ctx.workspace.host.drawRouting!(draft)).pours;
		});
		if (!written.applied)
			return { ...stitched, ...tied && { localTies: tied }, ...written };
		tied += ties.length;
		if (!rebuilt)
			return { ...stitched, localTies: tied, note: 'Rebuild copper pours (Shift+B) before checking the remaining pads.' };
	}
	if (!tied)
		return stitched;
	const added = 'stitchVias' in stitched ? stitched.stitchVias : undefined;
	const last = await stitchGround(ctx, true, net, true);
	const vias = (added ?? 0) + ('stitchVias' in last ? last.stitchVias ?? 0 : 0);
	return { ...last, ...vias && { stitchVias: vias }, localTies: tied };
}

/** 还差几根以内才值得一根根救 */
const RESCUE_NETS = 4;
const SHORT_NET_PADS = 6;
const SHORT_SPAN = 12;
const RESCUE_ASIDE = 12;

async function rescueOpen(ctx: ToolContext, board: Board, plan: RoutingPlan, task: RouteTask, from: Finished, rounds: string[]): Promise<Finished> {
	let done = from;
	const pads = (net: string) => board.components.flatMap(c => c.pads.filter(p => p.net === net));
	if (done.check.open.length > RESCUE_NETS)
		return done;
	const tried = new Set<string>();
	for (;;) {
		const net = done.check.open.find(n => !tried.has(n));
		if (!net || tried.size >= RESCUE_NETS)
			return done;
		tried.add(net);
		const ends = pads(net);
		if (ends.length > SHORT_NET_PADS)
			continue;
		let last = '';
		for (const reach of [1.5, 3.5]) {
			const span = Math.hypot(Math.max(...ends.map(p => p.x)) - Math.min(...ends.map(p => p.x)), Math.max(...ends.map(p => p.y)) - Math.min(...ends.map(p => p.y)));
			const spots = [...ends, ...span < SHORT_SPAN ? [{ x: ends.reduce((s, p) => s + p.x, 0) / ends.length, y: ends.reduce((s, p) => s + p.y, 0) / ends.length, width: span / 2, height: span / 2 }] : []];
			const near = new Map<string, number>();
			for (const t of done.out.tracks) {
				const d = Math.min(...spots.map(p => segmentDistance(p.x, p.y, t) - Math.max(p.width, p.height) / 2));
				if (d < reach && d < (near.get(t.net!) ?? Infinity))
					near.set(t.net!, d);
			}
			const aside = [...near].filter(([other]) => other !== net && task.nets.includes(other) && pads(other).length <= SHORT_NET_PADS && !task.preferFullWidth?.includes(other)).sort((a, b) => a[1] - b[1]).slice(0, RESCUE_ASIDE).map(([other]) => other);
			// 请让路的还是那几根，再试也一样
			if (aside.join() === last)
				break;
			last = aside.join();
			const repair = planRepair(board, task, plan, done.out, { ...done.check, open: [net, ...aside], violations: [], belowCurrentMinimum: [] });
			if (!repair)
				break;
			const again = await ctx.workspace.host.route!({ ...repair.task, strategy: { ...repair.task.strategy, order: [net] } });
			const next = again.out && finish(board, task, plan, mergeRepair(repair, again.out));
			const better = !!next && faults(next.check) < faults(done.check);
			rounds.push(`${net} first, ${aside.length} short nets around it again: ${better ? `connected${next.check.open.length ? `, ${next.check.open.join(', ')} left` : ''}` : 'no better'}`);
			if (better) {
				done = next;
				break;
			}
		}
	}
}

export async function routeAndRepair(ctx: ToolContext, board: Board, plan: RoutingPlan, task: RouteTask, oddAnglesOk = false): Promise<{ done: Finished; rounds: string[] } | { done?: undefined; error: string }> {
	const host = ctx.workspace.host;
	const first = await host.route!(task);
	if (!first.out)
		return { error: first.error ?? 'router gave no result' };
	let done = finish(board, task, plan, first.out);
	const rounds: string[] = [];
	for (;;) {
		const repair = planRepair(board, task, plan, done.out, done.check, oddAnglesOk ? [] : done.angles);
		if (!repair)
			break;
		const again = await host.route!(repair.task);
		if (!again.out) {
			rounds.push(`rerouting ${repair.task.nets.length} nets failed: ${again.error ?? 'no result'}`);
			break;
		}
		const next = finish(board, task, plan, mergeRepair(repair, again.out));
		const issues = (f: Finished) => faults(f.check) + (oddAnglesOk ? 0 : f.angles.length);
		const [previousIssues, nextIssues] = [issues(done), issues(next)];
		rounds.push(`rerouted ${[...repair.reasons.keys()].join(', ')}: problems ${previousIssues} -> ${nextIssues}`);
		if (nextIssues >= previousIssues || next.check.open.length > done.check.open.length)
			break;
		done = next;
	}
	done = await rescueOpen(ctx, board, plan, task, done, rounds);
	const preferred = new Set(task.preferFullWidth);
	const narrow = done.check.narrow.filter(net => preferred.has(net.net));
	if (narrow.length) {
		const nets = narrow.map(net => net.net);
		const repair = planRepair(board, task, plan, done.out, { ...done.check, open: nets, violations: [], belowCurrentMinimum: [] });
		if (repair) {
			const widths = new Map(narrow.map(net => [net.net, net.planned]));
			for (const connection of repair.task.srj.connections) {
				const width = widths.get(connection.name);
				if (width !== undefined)
					connection.minTraceWidth = width;
			}
			const retry = await host.route!(repair.task);
			const alternate = retry.out && finish(board, task, plan, mergeRepair(repair, retry.out));
			const currentNarrowLength = narrow.reduce((sum, net) => sum + net.length, 0);
			const nextNarrowLength = alternate && alternate.check.narrow.filter(net => preferred.has(net.net)).reduce((sum, net) => sum + net.length, 0);
			const improves = alternate && typeof nextNarrowLength === 'number'
				&& alternate.check.open.every(net => done.check.open.includes(net))
				&& alternate.check.violations.length <= done.check.violations.length
				&& (oddAnglesOk || alternate.angles.length <= done.angles.length)
				&& faults(alternate.check) <= faults(done.check)
				&& nextNarrowLength < currentNarrowLength - 1e-3;
			rounds.push(`full-width retry for ${nets.join(', ')}: ${improves ? 'reduced narrowed length' : 'no better route'}`);
			if (improves)
				done = alternate;
		}
	}
	return { done, rounds };
}

function compareTrialCopper(before: Board, draft: RouteOutput, nets: ReadonlySet<string>) {
	const stats = (copper: Pick<Board, 'tracks' | 'vias'>, subset: ReadonlySet<string>) => {
		const tracks = copper.tracks.filter(track => track.net && subset.has(track.net));
		return {
			lengthMm: mm(tracks.reduce((sum, track) => sum + Math.hypot(track.x1 - track.x2, track.y1 - track.y2), 0)),
			vias: copper.vias.filter(via => via.net && subset.has(via.net)).length,
			...tracks.length && { minTrackWidthMm: mm(tracks.reduce((min, track) => Math.min(min, track.width), Infinity)) },
		};
	};
	const perNet = [...nets].map((net) => {
		const subset = new Set([net]);
		return { net, before: stats(before, subset), draft: stats(draft, subset) };
	});
	return {
		basis: 'Same trialed nets only; copper centerlines and vias, no pours. An unrouted baseline is not a comparable route.',
		before: stats(before, nets),
		draft: stats(draft, nets),
		perNet,
		narrowerNets: perNet.filter(({ before, draft }) => before.minTrackWidthMm !== undefined
			&& draft.minTrackWidthMm !== undefined && draft.minTrackWidthMm < before.minTrackWidthMm - 0.001).map(({ net }) => net),
	};
}

function describeRouting(board: Board, task: RouteTask, plan: RoutingPlan, done: Finished, rounds: string[]) {
	const { check, out } = done;
	const length = (o: RouteOutput) => o.tracks.reduce((s, t) => s + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0);
	const pinches = routingPinches(board, task, plan, done.out);
	const notes = [...plan.assumed, ...task.notes];
	// 和别的工具一样，从板框左下角量
	const spot = (v: { x: number; y: number }) => `(${mm(v.x - (board.outline?.[0] ?? 0))}, ${mm(v.y - (board.outline?.[1] ?? 0))})`;
	return {
		routed: `${check.routed}/${check.total} nets`,
		...check.open.length && { open: check.open },
		...check.violations.length && { clearance: check.violations.slice(0, 20).map(v => `${v.nets.join(' / ')} ${mm(v.gap)}mm apart at ${spot(v)}, need ${mm(task.clearance)}`) },
		...check.violations.length > 20 && { moreClearance: check.violations.length - 20 },
		...done.angles.length && { nonStandardAngles: done.angles.slice(0, 20).map(issue => ({ ...issue, x: mm(issue.x - (board.outline?.[0] ?? 0)), y: mm(issue.y - (board.outline?.[1] ?? 0)) })) },
		...check.preexisting.length && { atOverlappingPads: { count: check.preexisting.length, note: 'Pads here already sit closer than the clearance rule, usually inside one fine-pitch footprint; rerouting cannot change it. Native DRC decides whether it matters.', spots: check.preexisting.slice(0, 8).map(v => `${v.nets.join(' / ')} at ${spot(v)}`) } },
		...check.narrow.length && { narrowed: check.narrow.map(net => `${net.net} down to ${mm(net.width)}mm (planned ${mm(net.planned)}mm, ${mm(net.length)}mm narrowed)`) },
		...powerWidths(plan, out),
		...pinches.length && {
			powerPinches: pinches,
			widthRecovery: 'Inspect the marked sections before applying. Try a waypoint around the identified obstacle, reroute the blocking net with the supply net, or compare a local placement move. Keep the current-carrying minimum.',
		},
		tracks: out.tracks.length,
		vias: out.vias.length,
		lengthMm: Math.round(length(out)),
		layers: board.copperLayers,
		...rounds.length && { repair: rounds },
		...notes.length && { notes },
	};
}

function powerWidths(plan: RoutingPlan, out: RouteOutput) {
	const rows = plan.nets.flatMap((n) => {
		const mine = out.tracks.filter(t => t.net === n.net);
		if (n.minWidth === undefined || !mine.length)
			return [];
		const narrowest = Math.min(...mine.map(t => t.width));
		return [{ net: n.net, narrowestMm: mm(narrowest), neededForCurrentMm: mm(n.minWidth), enough: narrowest >= n.minWidth - 1e-3, basis: n.why }];
	});
	return rows.length ? { currentWidths: rows, currentWidthsNote: 'enough: true means every segment carries the net\'s estimated current (10°C rise); narrowed sections of that net are then a voltage-drop question, not a safety one.' } : {};
}

export function boardWithPreviewLayers(board: Board, count: CopperLayerCount): Board {
	const copperLayers = [
		'top',
		...Array.from({ length: count - 2 }, (_, i) => `inner${i + 1}`),
		'bottom',
	];
	const layerIds: NonNullable<Board['layerIds']> = { top: board.layerIds?.top ?? 1, bottom: board.layerIds?.bottom ?? 2 };
	copperLayers.forEach((name, i) => {
		if (name.startsWith('inner'))
			layerIds[name] = board.layerIds?.[name] ?? 15 + i - 1;
	});
	return {
		...board,
		copperLayers,
		layerIds,
		copperThickness: Object.fromEntries(copperLayers.map(layer => [layer, board.copperThickness[layer]])),
		tracks: [],
		vias: [],
		pours: [],
	};
}

function isCopperLayerCount(count: number): count is CopperLayerCount {
	return Number.isInteger(count) && count >= 2 && count <= 32 && count % 2 === 0;
}

interface LayoutCandidate {
	name: string;
	parts: PlaceRequest[];
}

function readLayoutCandidates(value: unknown, board: Board): LayoutCandidate[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > 3)
		throw new Error('Give one to three layout candidates');
	const refs = new Set(board.components.map(part => part.ref));
	const names = new Set(['Current layout']);
	return value.map((entry, index) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry))
			throw new Error(`Candidate ${index + 1} must be an object`);
		const candidate = entry as Record<string, unknown>;
		const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
		if (!name || name.length > 80 || names.has(name))
			throw new Error(`Candidate ${index + 1} needs a unique name of at most 80 characters`);
		names.add(name);
		if (!Array.isArray(candidate.parts) || !candidate.parts.length || candidate.parts.length > board.components.length)
			throw new Error(`${name}: parts must contain one or more changed component placements`);
		const seen = new Set<string>();
		const parts = candidate.parts.map((item) => {
			if (!item || typeof item !== 'object' || Array.isArray(item))
				throw new Error(`${name}: each placement must be an object`);
			const move = item as Record<string, unknown>;
			if (typeof move.ref !== 'string' || !refs.has(move.ref))
				throw new Error(`${name}: ${String(move.ref)} is not on the PCB`);
			if (seen.has(move.ref))
				throw new Error(`${name}: ${move.ref} appears more than once`);
			if (!Number.isFinite(move.x) || !Number.isFinite(move.y) || (move.angle !== undefined && !Number.isFinite(move.angle)))
				throw new Error(`${name}: each placement needs finite x/y mm coordinates and an optional finite angle`);
			if (move.side !== undefined && move.side !== 'top' && move.side !== 'bottom')
				throw new Error(`${name}: side must be top or bottom`);
			seen.add(move.ref);
			return {
				ref: move.ref,
				x: move.x as number,
				y: move.y as number,
				...move.angle !== undefined && { angle: move.angle as number },
				...move.side !== undefined && { side: move.side },
			} as PlaceRequest;
		});
		return { name, parts };
	});
}

function layoutRouteSummary(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object')
		return { status: 'failed', reason: String(value) };
	const result = value as Record<string, unknown>;
	return {
		status: result.routed === false ? 'incomplete' : typeof result.routed === 'string' ? 'trialed' : 'unknown',
		...['routed', 'open', 'clearance', 'nonStandardAngles', 'narrowed', 'powerPinches', 'tracks', 'vias', 'lengthMm', 'pathComparison', 'criticalPathRegressions', 'pathCheckFailed', 'trialedNets', 'requestedNetsNotTrialed', 'affectedNetsNotTrialed', 'movedPadPourNets', 'poursRequireRecheck', 'previewFindings', 'applyBlocked', 'reason', 'notes'].reduce<Record<string, unknown>>((summary, key) => {
			if (result[key] !== undefined)
				summary[key] = result[key];
			return summary;
		}, {}),
	};
}

function padsOutsideBoard(board: Board, refs: string[]): string[] {
	const outline = board.outline;
	if (!outline)
		return refs;
	return refs.filter((ref) => {
		const part = board.components.find(item => item.ref === ref);
		return part?.pads.some(pad =>
			pad.x - pad.width / 2 < outline[0] || pad.x + pad.width / 2 > outline[2]
			|| pad.y - pad.height / 2 < outline[1] || pad.y + pad.height / 2 > outline[3],
		) ?? false;
	});
}

function layoutAppearance(board: Board, analysis: Awaited<ReturnType<ToolContext['workspace']['analysis']>>) {
	const outline = board.outline!;
	const boardArea = (outline[2] - outline[0]) * (outline[3] - outline[1]);
	const physical = board.components.filter(part => part.pads.length || part.body);
	const sideArea = { top: 0, bottom: 0 };
	for (const part of physical) {
		const box = bodyOf(part);
		sideArea[part.side] += Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
	}
	const topology = analysis.get('topology');
	const groups = groupParts(analysis, physical, []);
	const groupCompactness = groups.flatMap((group) => {
		const parts = group.refs.map(ref => physical.find(part => part.ref === ref)).filter((part): part is BoardComponent => !!part);
		if (parts.length < 2)
			return [];
		const boxes = parts.map(bodyOf);
		const bounds: [number, number, number, number] = [
			Math.min(...boxes.map(box => box[0])),
			Math.min(...boxes.map(box => box[1])),
			Math.max(...boxes.map(box => box[2])),
			Math.max(...boxes.map(box => box[3])),
		];
		const boxArea = Math.max(0, bounds[2] - bounds[0]) * Math.max(0, bounds[3] - bounds[1]);
		const partArea = boxes.reduce((sum, box) => sum + Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]), 0);
		return [{
			group: group.name,
			parts: parts.length,
			boundsMm: [mm(bounds[2] - bounds[0]), mm(bounds[3] - bounds[1])],
			bodyAreaUtilizationPercent: boxArea ? mm(100 * partArea / boxArea) : 100,
			sides: [...new Set(parts.map(part => part.side))],
		}];
	});
	const likeParts = groups.flatMap((group) => {
		const parts = group.refs.map(ref => physical.find(part => part.ref === ref)).filter((part): part is BoardComponent => !!part);
		const kinds = new Map<string, BoardComponent[]>();
		for (const part of parts) {
			const kind = topology.component(part.ref)?.kind;
			if (kind && ['resistor', 'capacitor', 'inductor', 'ferrite', 'led'].includes(kind))
				kinds.set(kind, [...kinds.get(kind) ?? [], part]);
		}
		return [...kinds].flatMap(([kind, peers]) => {
			if (peers.length < 2)
				return [];
			const centers = peers.map((part) => {
				const box = bodyOf(part);
				return { x: (box[0] + box[2]) / 2, y: (box[1] + box[3]) / 2 };
			});
			const nearest = centers.map((center, index) => Math.min(...centers.filter((_, i) => i !== index).map(other => Math.hypot(center.x - other.x, center.y - other.y))));
			const meanSpacing = nearest.reduce((sum, distance) => sum + distance, 0) / nearest.length;
			const angleCounts = new Map<number, number>();
			for (const part of peers) {
				const angle = ((part.angle % 360) + 360) % 360;
				angleCounts.set(angle, (angleCounts.get(angle) ?? 0) + 1);
			}
			const angleModeShare = 100 * Math.max(...angleCounts.values()) / peers.length;
			const rmsNearestAxisOffset = (axis: 'x' | 'y') => Math.sqrt(centers.reduce((sum, center, index) => {
				const delta = Math.min(...centers.filter((_, i) => i !== index).map(other => Math.abs(center[axis] - other[axis])));
				return sum + delta * delta;
			}, 0) / centers.length);
			const spacingCv = nearest.length > 2 && meanSpacing > 0
				? 100 * Math.sqrt(nearest.reduce((sum, distance) => sum + (distance - meanSpacing) ** 2, 0) / nearest.length) / meanSpacing
				: undefined;
			return [{
				group: group.name,
				kind,
				refs: peers.map(part => part.ref),
				dominantOrientationPercent: mm(angleModeShare),
				nearestXAlignmentRmsMm: mm(rmsNearestAxisOffset('x')),
				nearestYAlignmentRmsMm: mm(rmsNearestAxisOffset('y')),
				meanNearestSpacingMm: mm(meanSpacing),
				...spacingCv !== undefined && { nearestSpacingVariationPercent: mm(spacingCv) },
			}];
		});
	});
	return {
		bodyOccupancyPercent: {
			top: mm(100 * sideArea.top / boardArea),
			bottom: mm(100 * sideArea.bottom / boardArea),
		},
		inferredMultiPartGroups: groups.filter(group => group.refs.length > 1).length,
		groupCompactness,
		likePartAlignment: likeParts,
		metricBasis: 'Body-box measurements and electrical-topology groups; alignment and spacing are continuous descriptive heuristics, not pass/fail thresholds.',
	};
}

function list(v: unknown): string[] {
	return Array.isArray(v) ? v.map(String) : [];
}

function mil(v: number): number {
	return Math.round(v / 0.0254 * 1000) / 1000;
}

function layoutBox(v: unknown): [number, number, number, number] {
	const b = Array.isArray(v) ? v.map(Number) : [];
	if (b.length !== 4 || b.some(x => !Number.isFinite(x)) || b[0]! >= b[2]! || b[1]! >= b[3]!)
		throw new Error('box is [x1, y1, x2, y2] in mm with x1 < x2 and y1 < y2');
	return b as [number, number, number, number];
}

function layoutPolygon(v: unknown): Array<[number, number]> {
	if (!Array.isArray(v) || v.length < 3 || v.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(x => typeof x === 'number' && Number.isFinite(x))))
		throw new Error('polygon must be an array of at least 3 finite [x, y] points in mm');
	const pts = v.map(p => [Number(p[0]), Number(p[1])] as [number, number]);
	const xs = pts.map(p => p[0]);
	const ys = pts.map(p => p[1]);
	if (Math.max(...xs) <= Math.min(...xs) || Math.max(...ys) <= Math.min(...ys))
		throw new Error('polygon must span nonzero width and height');
	return pts;
}
