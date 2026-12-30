import type { LayoutOptions, LayoutPlan, Region, Side } from '@jlc-magpie/core';
import type { Board, Component } from '@jlc-magpie/model';
import type { PlaceRequest } from './board-view';
import type { Image } from './llm';
import type { Tool, ToolContext } from './tools';
import { bodyOf, createAnalysisContext, groupParts, placeLabels, planLayout, routingPlan, turnHints, withMoves } from '@jlc-magpie/core';
import { edgeReport } from './board-edge';
import { describeBoard, layoutSvg, placeAt, placementOverlaps, qualityChange, ratsnestQuality, rerouteHint } from './board-view';
import { WithImages } from './llm';
import { blocking, fatal } from './measure-tools';
import { toBoard } from './strategy';
import { draw, requireMethod } from './tools';
import { describeView, parseObj, place, shoot, VIEWS } from './view3d';

const REGIONS: Region[] = ['left', 'right', 'top', 'bottom', 'center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'];
const SIDES: Side[] = ['left', 'right', 'top', 'bottom'];
const mm = (v: number) => Number(v.toFixed(2));
const mil = (v: number) => Math.round(v / 0.0254 * 100) / 100;

export const layoutTools: Tool[] = [
	{
		name: 'choose_test_access',
		description: 'Record the user\'s test-access preference before selecting test-access parts. Ask in chat first, then pass their answer as preference. Omit preference only when intentionally using the choice dialog. Do not add test points just because a style was selected or replace existing test connectors.',
		input: { type: 'object', properties: {
			preference: { type: 'string', enum: ['pads', 'header', 'hook', 'none'], description: 'User-selected exposed pads, through-hole header, hook-style points, or no dedicated points' },
			again: { type: 'boolean', description: 'Ask again via dialog when no preference is supplied' },
		} },
		async run({ workspace, locale }, input) {
			await workspace.analysis();
			const answer = input.preference;
			if (answer !== undefined && answer !== 'pads' && answer !== 'header' && answer !== 'hook' && answer !== 'none')
				throw new Error('Invalid test-access preference');
			const preference = await workspace.chooseTestAccess(locale, input.again === true, answer);
			return preference ? { preference } : { cancelled: true };
		},
	},
	{
		name: 'choose_assembly',
		description: 'Record the user\'s choice of top-only or double-sided PCB assembly, even in automatic mode. Ask in chat first, then pass their answer as assembly. Omit assembly only when intentionally using the choice dialog. This does not change the fabrication copper layer count.',
		input: { type: 'object', properties: { assembly: { type: 'string', enum: ['single', 'double'], description: 'User-selected assembly sides' } } },
		async run({ workspace, locale }, input) {
			await workspace.analysis();
			if (input.assembly === 'single' || input.assembly === 'double') {
				workspace.assembly = input.assembly;
				return { assembly: workspace.assembly };
			}
			if (input.assembly !== undefined)
				throw new Error('Invalid assembly choice');
			const assembly = await workspace.chooseAssembly(locale, true);
			return assembly ? { assembly } : { cancelled: true };
		},
	},
	{
		name: 'update_pcb',
		description: 'Bring the schematic into the PCB (EasyEDA Design > Update PCB from schematic): new parts, changed designators, footprints and nets (not saved; remind the user to save when convenient). Do it yourself after the schematic is done or changed; do not ask the user to perform the sync. If a confirmed part replacement failed in this session, ask the user whether to keep the old part and sync the other changes or cancel; never silently treat the failed replacement as successful. Runs the EasyEDA schematic DRC first and refuses while it reports errors (fix them, see check_schematic); force: true goes ahead past plain errors you have checked are harmless, never past fatal ones. New parts land in a heap next to the board; plan_layout places them. The user is asked to confirm.',
		input: { type: 'object', properties: { force: { type: 'boolean', description: 'Go ahead despite non-fatal schematic DRC errors you have checked' } } },
		write: true,
		async run(ctx, input) {
			if (ctx.workspace.pendingPartReplacements.size) {
				const onSheet = new Map((await ctx.workspace.current()).snapshot.components.map(c => [c.ref, c]));
				for (const [ref, failure] of [...ctx.workspace.pendingPartReplacements]) {
					const now = onSheet.get(ref);
					if (!now || now.lcsc === failure.to)
						ctx.workspace.pendingPartReplacements.delete(ref);
				}
			}
			const pending = [...ctx.workspace.pendingPartReplacements];
			if (pending.length) {
				const zh = ctx.locale === 'zh';
				if (!ctx.workspace.host.ask || ctx.workspace.host.supports?.('ask') === false) {
					return {
						applied: false,
						reason: 'A schematic part replacement failed and needs an explicit decision before PCB sync.',
						pendingReplacements: pending.map(([ref, failure]) => ({ ref, ...failure })),
					};
				}
				const details = pending.map(([ref, failure]) => `${ref}: ${failure.from ?? '?'} → ${failure.to}; ${failure.error}`);
				const syncCurrent = zh ? '按当前原理图现状继续同步' : 'Sync the current schematic as-is';
				const cancel = zh ? '取消同步，先检查器件' : 'Cancel sync and inspect the parts first';
				const decision = await ctx.workspace.host.ask(
					zh
						? `有器件替换没有成功：${details.join('；')}。原件可能仍在，也可能已被后续操作删除。要按当前原理图现状同步到 PCB 吗？`
						: `Some part replacements failed: ${details.join('; ')}. The old parts may still be present or may have been removed later. Sync the schematic as it currently stands?`,
					[
						{ label: syncCurrent, description: zh ? 'PCB 将按当前原理图同步，包含已经发生的器件新增、删除和网络变更' : 'The PCB will reflect all current schematic additions, removals and net changes' },
						{ label: cancel, description: zh ? '不更新 PCB；先核对器件和引脚网络' : 'Do not update the PCB; inspect parts and pin-to-net mapping first' },
					],
				);
				if (decision !== syncCurrent)
					return { applied: false, reason: 'PCB sync cancelled; resolve the failed replacements first.', pendingReplacements: pending.map(([ref, failure]) => ({ ref, ...failure })) };
				ctx.workspace.pendingPartReplacements.clear();
			}
			const drc = await ctx.workspace.host.runSchematicDrc?.();
			if (drc) {
				const block = blocking(drc);
				if (block.length && (!input.force || fatal(drc).length))
					return { applied: false, reason: 'The schematic DRC reports errors; fix them first (check_schematic lists them).', ...drc, ...fatal(drc).length && { fatal: 'Fatal errors cannot be forced past' } };
			}
			let parts = 0;
			const line = ctx.locale === 'zh' ? '把原理图更新到 PCB（新器件、改过的位号和网络）' : 'Update the PCB from the schematic';
			const result = await draw(ctx, 'updatePcb', [line], async () => {
				({ parts } = await ctx.workspace.host.updatePcb!());
			});
			const next = ctx.workspace.made && 'New parts now lie beside the board. Do not place them by hand: call make_board again with the same arguments; it keeps everything already placed, finds room for the new parts and routes the board.';
			return result.applied ? { partsOnPcb: parts, ...result, ...drc && !drc.passed && { schematicDrc: drc }, ...next && { next } } : result;
		},
	},
	{
		name: 'compare_board_sizes',
		description: 'Compare compact rectangular PCB sizes without editing the board. Trial-place the real footprints with fixed parts and connector edges. Returns candidate relative placement coordinates for route_board with previewOutline and placement. Use explicit sizes for enclosure constraints.',
		input: {
			type: 'object',
			properties: {
				sizes: { type: 'array', items: { type: 'object' }, description: 'Up to six {width,height} candidates in mm. Omit for compact estimates based on footprint area.' },
				keep: { type: 'array', items: { type: 'string' }, description: 'Parts fixed by the enclosure or user' },
				edges: { type: 'object', description: 'Connector edge by designator, e.g. {"J1":"left","J2":"right"}' },
				bottom: { type: 'array', items: { type: 'string' }, description: 'Omit for automatic bottom grouping on unrouted double-sided boards; pass [] to keep current sides or list movable SMD refs to flip.' },
			},
		},
		async run({ workspace, locale }, input) {
			const analysis = await workspace.analysis();
			const board = analysis.snapshot.board;
			const currentParts = board?.components.filter(part => part.pads.length || part.body);
			if (!board || !currentParts?.length)
				throw new Error('Sync the schematic to a PCB with readable footprints first');
			const keep = list(input.keep);
			const edges = readEdges(input.edges);
			const bottom = new Set(list(input.bottom));
			const unknown = [...keep, ...Object.keys(edges), ...bottom].filter(ref => !currentParts.some(part => part.ref === ref));
			if (unknown.length)
				throw new Error(`Not on the PCB: ${unknown.join(', ')}`);
			const assembly = bottom.size ? await workspace.chooseAssembly(locale) : workspace.assembly;
			if (bottom.size && !assembly && workspace.canChooseAssembly)
				return { cancelled: true };
			if (bottom.size && assembly !== 'double')
				throw new Error('Choose double-sided assembly before previewing bottom parts');
			const flips = currentParts.filter(part => bottom.has(part.ref) && part.side !== 'bottom');
			const invalid = flips.filter(part => keep.includes(part.ref) || !part.pads.length || part.pads.some(pad => pad.drill || pad.layer === 'all'));
			if (invalid.length)
				throw new Error(`Only unfixed SMD footprints can be flipped in a board-size trial: ${invalid.map(part => part.ref).join(', ')}`);
			const assemblyBoard = withMoves(board, flips.map(part => ({ ref: part.ref, x: part.x, y: part.y, angle: part.angle, side: 'bottom' as const })));
			const parts = assemblyBoard.components.filter(part => part.pads.length || part.body);
			const bySide = { top: 0, bottom: 0 };
			let widest = 0;
			let tallest = 0;
			for (const part of parts) {
				const body = bodyOf(part);
				const width = body[2] - body[0] + 0.5;
				const height = body[3] - body[1] + 0.5;
				bySide[part.side] += width * height;
				widest = Math.max(widest, width);
				tallest = Math.max(tallest, height);
			}
			const occupied = Math.max(bySide.top, bySide.bottom);
			const automaticSides = assembly === 'double' && input.bottom === undefined
				&& !board.tracks.length && !board.vias.length && !board.pours.length;
			const sizes = candidateSizes(input.sizes, occupied, widest, tallest);
			const isConnector = (ref: string) => analysis.get('topology').component(ref)?.kind === 'connector';
			const [cx, cy] = (['x', 'y'] as const).map((axis) => {
				const coordinates = parts.map(part => part[axis]);
				return (Math.min(...coordinates) + Math.max(...coordinates)) / 2;
			}) as [number, number];
			const candidates = [];
			for (const { width, height } of sizes) {
				const outline: NonNullable<Board['outline']> = [cx - width / 2, cy - height / 2, cx + width / 2, cy + height / 2];
				const trial = { ...assemblyBoard, outline };
				const snapshot = { ...analysis.snapshot, board: trial };
				const options: LayoutOptions = { all: true, keep, edges, tidy: true, doubleSided: automaticSides };
				const plan = workspace.host.planLayout
					? await workspace.host.planLayout(snapshot, workspace.effectiveConfig(), options)
					: planLayout(createAnalysisContext(snapshot, analysis.config), options);
				const placed = withMoves(trial, plan.moves);
				const bodyOverlaps = placementOverlaps(placed);
				const edge = edgeReport(placed, isConnector);
				const padOutside = placed.components.filter(part => part.pads.some(pad =>
					pad.x - pad.width / 2 < outline[0] || pad.x + pad.width / 2 > outline[2]
					|| pad.y - pad.height / 2 < outline[1] || pad.y + pad.height / 2 > outline[3],
				)).map(part => part.ref);
				const bottomParts = assembly === 'single' ? parts.filter(part => part.side === 'bottom').map(part => part.ref) : [];
				const fits = !plan.unplaced.length && !bodyOverlaps.length && !edge.crossingEdge?.length && !padOutside.length && !bottomParts.length;
				const moved = new Set(plan.moves.map(move => move.ref));
				const areas = { top: 0, bottom: 0 };
				for (const part of placed.components.filter(part => part.pads.length || part.body)) {
					const [left, bottom, right, top] = bodyOf(part);
					areas[part.side] += (right - left + 0.5) * (top - bottom + 0.5);
				}
				candidates.push({
					width,
					height,
					fits,
					previewOutline: outline,
					occupiedPercent: Math.round(100 * Math.max(areas.top, areas.bottom) / (width * height)),
					...automaticSides && { automaticBottomGroup: plan.moves.filter(move => move.side === 'bottom').map(move => move.ref) },
					wirelengthMm: mm(plan.wirelength.after),
					...!fits && { unplaced: plan.unplaced, bodyOverlaps, padOutside, bottomParts },
					...edge,
					...fits && { placement: placed.components.filter(part => moved.has(part.ref)).map((part) => {
						const [left, bottom, right, top] = bodyOf(part);
						return { ref: part.ref, x: (left + right) / 2 - outline[0], y: (bottom + top) / 2 - outline[1], angle: part.angle, side: part.side };
					}) },
				});
			}
			return { assembly, candidates, next: 'Trial-route the smallest fitting candidates with route_board before choosing final size. Check connector access, mounting holes, and any required isolation corridor.' };
		},
	},
	{
		name: 'set_board_outline',
		description: 'Draw a board outline in mm, replacing the existing outline: rectangular (width & height), rounded-corner rectangular (width, height & cornerRadius), or custom polygon (polygon: [[x,y], ...] with 3+ vertices in mm). For a circle, heart or other curved shape use preview_shape and set_shape_outline instead: a hand-written polygon comes out visibly jagged. Keep enclosure dimensions the user supplied. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				width: { type: 'number', description: 'mm (required unless polygon is given)' },
				height: { type: 'number', description: 'mm (required unless polygon is given)' },
				cornerRadius: { type: 'number', description: 'Optional rounded corner radius in mm for a rectangular outline' },
				polygon: { type: 'array', items: { type: 'array' }, description: 'Optional custom outline polygon [[x,y], ...] in mm (3+ vertices, e.g. L-shape or notched board)' },
			},
		},
		write: true,
		async run(ctx, input) {
			let width: number;
			let height: number;
			let relativePolyMm: Array<[number, number]> | undefined;
			if (input.polygon !== undefined) {
				const pts = readPolygonMm(input.polygon, 'polygon');
				const xs = pts.map(p => p[0]);
				const ys = pts.map(p => p[1]);
				const minX = Math.min(...xs);
				const minY = Math.min(...ys);
				width = Math.max(...xs) - minX;
				height = Math.max(...ys) - minY;
				if (!(width > 0 && height > 0))
					throw new Error('polygon must span positive width and height in millimetres');
				relativePolyMm = pts.map(([x, y]) => [x - minX, y - minY]);
			}
			else {
				width = Number(input.width);
				height = Number(input.height);
				if (!(width > 0 && height > 0))
					throw new Error('width and height must be positive millimetres');
				if (input.cornerRadius !== undefined) {
					const radius = Number(input.cornerRadius);
					if (!Number.isFinite(radius) || radius < 0 || radius > Math.min(width, height) / 2)
						throw new Error('cornerRadius must be between 0 and half of min(width, height) in mm');
					if (radius > 0)
						relativePolyMm = roundedRectPolygon(width, height, radius);
				}
			}
			const shapeText = input.polygon !== undefined
				? (ctx.locale === 'zh' ? `${relativePolyMm!.length} 顶点多边形板框（外接 ${mm(width)}×${mm(height)}mm，替换原有板框）` : `a ${relativePolyMm!.length}-vertex polygon board outline (${mm(width)}×${mm(height)}mm bounds, replacing the old one)`)
				: relativePolyMm
					? (ctx.locale === 'zh' ? `${mm(width)}×${mm(height)}mm（圆角 R${mm(Number(input.cornerRadius))}mm）板框（替换原有板框）` : `a ${mm(width)}×${mm(height)}mm (R${mm(Number(input.cornerRadius))}mm rounded) board outline (replacing the old one)`)
					: (ctx.locale === 'zh' ? `${mm(width)}×${mm(height)}mm 的矩形板框（替换原有板框）` : `a ${mm(width)}×${mm(height)}mm board outline (replacing the old one)`);
			const line = ctx.locale === 'zh' ? `画 ${shapeText}` : `Draw ${shapeText}`;
			const result = await draw(ctx, 'drawOutline', [line], async () => {
				if (relativePolyMm)
					await ctx.workspace.host.drawOutline!(mil(width), mil(height), relativePolyMm.map(([x, y]) => [mil(x), mil(y)]));
				else
					await ctx.workspace.host.drawOutline!(mil(width), mil(height));
			});
			const board = ctx.workspace.snapshot?.board;
			if (!result.applied || !board)
				return result;
			const topo = (await ctx.workspace.analysis()).get('topology');
			const edges = edgeReport(board, ref => topo.component(ref)?.kind === 'connector');
			return { ...result, ...edges, ...edges.crossingEdge && { next: 'Parts no longer fit the new outline: move them with place_parts, place_by_pin and arrange, or make the outline bigger.' } };
		},
	},
	{
		name: 'get_layout',
		description: 'See the placement on the PCB: every part with its kind, body centre, angle and size; for chips and connectors which of their pins face which side (pin, name=net); a picture of the board when you can see images (bodies in yellow, pads red on top and blue on the bottom, white dot on pin 1, ratsnest in blue without ground, mm ruler on the edges; once there are tracks: top tracks red, bottom tracks blue, pads gold, vias grey, strategy keepouts magenta, waypoints green), otherwise a character map with a legend; how the parts sit against the edges. Coordinates are mm from the bottom-left corner of the outline, the same place_parts takes. quality gives ratsnest length, crossings between nets (on 2 layers each is likely a via pair) and the longest connections. Read it before deciding where key parts go, and after every placement step to judge it.',
		input: { type: 'object', properties: { refs: { type: 'array', items: { type: 'string' }, description: 'Only these parts (no map)' } } },
		async run({ workspace, vision }, input) {
			const ctx = await workspace.analysis();
			const board = ctx.snapshot.board;
			if (!board)
				throw new Error(`No PCB data (${workspace.boardStatus})`);
			const topo = ctx.get('topology');
			const refs = list(input.refs);
			const edges = { ...edgeReport(board, ref => topo.component(ref)?.kind === 'connector'), ...turnReport(board, topo.isGround), ...!refs.length && { quality: ratsnestQuality(board, topo.isGround) } };
			const rasterize = workspace.host.rasterize;
			if (refs.length || !rasterize || vision === false)
				return { ...describeBoard(board, ctx.snapshot.components, { refs }), ...edges };
			// 能看图就给图，字符图省掉
			const routed = board.tracks.length || board.vias.length ? { tracks: board.tracks, vias: board.vias, strategy: toBoard(workspace.strategy, board) } : undefined;
			const { svg, width, height } = layoutSvg(board, topo.isGround, 1024, routed);
			const { map: _, ...text } = describeBoard(board, ctx.snapshot.components, { columns: 1 });
			return new WithImages({ ...text, ...edges, picture: 'attached below' }, [{ mediaType: 'image/png', data: await rasterize(svg, width, height) }]);
		},
	},
	{
		name: 'get_layout_context',
		description: 'Read the evidence AI needs to plan PCB placement: electrical pin/net topology, physical pad and body geometry, inferred functional groups, existing route burden, routing classes, review findings, and known session constraints. Role hints are evidence with confidence, not hard rules. The PCB model may not contain every mechanical keepout or enclosure constraint; unknown constraints remain unknown.',
		input: { type: 'object', properties: { refs: { type: 'array', items: { type: 'string' }, description: 'Focus the part list on these references; connected net endpoints are still included' } } },
		async run({ workspace, locale }, input) {
			const analysis = await workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board)
				throw new Error(`No PCB data (${workspace.boardStatus})`);
			const topo = analysis.get('topology');
			const allMeta = new Map(analysis.snapshot.components.map(c => [c.ref, c]));
			const refs = list(input.refs);
			const byRef = new Map(board.components.map(c => [c.ref, c]));
			const unknown = refs.filter(ref => !byRef.has(ref));
			if (unknown.length)
				throw new Error(`Not on the PCB: ${unknown.join(', ')}`);
			const selected = refs.length ? new Set(refs) : undefined;
			const workflow = layoutWorkflow(board);
			const antennaParts = board.components.flatMap((part) => {
				const info = allMeta.get(part.ref);
				if (!info || !isRadioAntennaPart(info))
					return [];
				const body = bodyOf(part);
				return [{
					ref: part.ref,
					mpn: info.mpn,
					datasheet: info.datasheet,
					position: board.outline
						? [(body[0] + body[2]) / 2 - board.outline[0], (body[1] + body[3]) / 2 - board.outline[1]].map(mm)
						: undefined,
					bodySizeMm: [mm(body[2] - body[0]), mm(body[3] - body[1])],
					...board.outline && { bodyEdgeClearanceMm: edgeClearances(body, board.outline) },
					basis: `${info.mpn ?? ''} ${info.description ?? ''}`.trim(),
					confidence: 'library' as const,
					antennaEnd: 'unknown until exact module datasheet is inspected',
					next: 'Read the exact module datasheet figure to identify the antenna end and recommended keepout. Put that antenna end at a board edge, preferably extending beyond the PCB outline. If the full module must remain inside, place its antenna end flush to the edge and keep copper, tracks, vias and parts out only over the datasheet-defined antenna region on every layer. Do not center the module and hollow out a large arbitrary copper area.',
				}];
			});
			if (!board.outline) {
				return {
					workflow,
					board: { layers: board.copperLayers, partCount: board.components.length, trackCount: board.tracks.length, viaCount: board.vias.length },
					parts: board.components.filter(part => !selected || selected.has(part.ref)).map(part => ({ ref: part.ref, kind: topo.component(part.ref)?.kind ?? 'unknown', side: part.side })),
					...antennaParts.length && { antennaParts },
					limitations: ['No outline yet; outline-relative positions and placement previews are unavailable.'],
				};
			}
			const meta = allMeta;
			const groups = groupParts(analysis, board.components, []);
			const serves = new Map(groups.flatMap(group => Object.entries(group.serves ?? {})));
			const relative = (x: number, y: number): [number, number] => [mm(x - board.outline![0]), mm(y - board.outline![1])];
			const components = board.components.filter(c => !selected || selected.has(c.ref)).map((part) => {
				const info = meta.get(part.ref);
				const body = bodyOf(part);
				const pins = new Map(info?.pins.map(pin => [pin.number, pin.name]) ?? []);
				const roleHints: Array<{ role: string; basis: string; confidence: 'library' | 'heuristic'; related?: string }> = [];
				const servesRef = serves.get(part.ref);
				if (servesRef)
					roleHints.push({ role: 'supply-shunt capacitor candidate', basis: `two-pin capacitor on ${part.pads.find(p => p.net && topo.isGround(p.net))?.net ?? 'ground'} and a supply rail; assigned near a supply pin by topology analysis`, confidence: 'heuristic', related: servesRef });
				if (info && isRadioAntennaPart(info))
					roleHints.push({ role: 'RF module / antenna-sensitive device', basis: `Read the exact manufacturer guidance before placement: ${info.datasheet ?? info.mpn ?? info.description ?? 'no datasheet link in library metadata'}. Antenna end, board-edge offset and copper keepout are not encoded in the generic footprint.`, confidence: 'library' });
				if (info?.kind === 'crystal')
					roleHints.push({ role: 'timing reference', basis: info.description ?? info.kind, confidence: 'library' });
				if (info && ['inductor', 'ferrite', 'fuse'].includes(info.kind))
					roleHints.push({ role: 'series-path component', basis: `${info.kind}; inspect terminal nets and adjacent components before moving`, confidence: 'library' });
				if (info && /ESD|TVS|surge|transient/i.test(`${info.description ?? ''} ${Object.values(info.params).join(' ')}`))
					roleHints.push({ role: 'protection component', basis: info.description ?? 'library parameters', confidence: 'library' });
				if (info?.kind === 'connector')
					roleHints.push({ role: 'mechanical interface anchor', basis: 'component classification; verify actual connector opening and enclosure constraints', confidence: 'heuristic' });
				if (part.holes?.length)
					roleHints.push({ role: 'mechanical hole or slot', basis: 'non-copper footprint hole geometry', confidence: 'library' });
				return {
					ref: part.ref,
					kind: info?.kind ?? 'unknown',
					...info?.value && { value: info.value },
					...info?.mpn && { mpn: info.mpn },
					...info?.lcsc && { lcsc: info.lcsc },
					...info?.footprint && { footprint: info.footprint },
					...info?.description && { description: info.description },
					...info?.datasheet && { datasheet: info.datasheet },
					position: {
						center: relative((body[0] + body[2]) / 2, (body[1] + body[3]) / 2),
						size: [mm(body[2] - body[0]), mm(body[3] - body[1])],
						angle: part.angle,
						side: part.side,
					},
					...part.holes?.length && { holes: part.holes.map(hole => [
						mm(hole[0] - board.outline![0]),
						mm(hole[1] - board.outline![1]),
						mm(hole[2] - board.outline![0]),
						mm(hole[3] - board.outline![1]),
					]) },
					pads: part.pads.map(pad => ({
						number: pad.number,
						...pins.get(pad.number) && { name: pins.get(pad.number) },
						...pad.net && { net: pad.net },
						position: relative(pad.x, pad.y),
						layer: pad.layer,
					})),
					roleHints,
				};
			});
			const netNames = selected
				? [...new Set(board.components.filter(part => selected.has(part.ref)).flatMap(part => part.pads.map(pad => pad.net).filter((net): net is string => !!net)))]
				: [...topo.netNames];
			const nets = netNames.map((net) => {
				const endpoints = board.components.flatMap(part => part.pads
					.filter(pad => pad.net === net)
					.map(pad => ({
						ref: part.ref,
						pin: pad.number,
						...meta.get(part.ref)?.pins.find(pin => pin.number === pad.number)?.name && { name: meta.get(part.ref)!.pins.find(pin => pin.number === pad.number)!.name },
						position: relative(pad.x, pad.y),
						layer: pad.layer,
					})));
				const tracks = board.tracks.filter(track => track.net === net);
				const vias = board.vias.filter(via => via.net === net);
				const xs = endpoints.map(endpoint => endpoint.position[0]!);
				const ys = endpoints.map(endpoint => endpoint.position[1]!);
				return {
					net,
					ground: topo.isGround(net),
					pinCount: endpoints.length,
					endpoints,
					pourLayers: [...new Set(board.pours.filter(pour => pour.net === net).map(pour => pour.layer))],
					...endpoints.length > 1 && { hpwlEstimateMm: mm(Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys)) },
					existingRoute: {
						trackCount: tracks.length,
						lengthMm: mm(tracks.reduce((sum, track) => sum + Math.hypot(track.x2 - track.x1, track.y2 - track.y1), 0)),
						viaCount: vias.length,
						layers: [...new Set(tracks.map(track => track.layer))],
					},
				};
			});
			const routePlan = routingPlan(analysis, workspace.routing);
			return {
				coordinates: 'Part and pad positions are body-centre/pad-centre mm relative to the outline bottom-left. This matches get_layout, place_parts and route_board placement.',
				workflow,
				board: {
					size: [mm(board.outline[2] - board.outline[0]), mm(board.outline[3] - board.outline[1])],
					layers: board.copperLayers,
					thicknessMm: board.thickness,
					rules: board.rules,
					partCount: board.components.length,
					trackCount: board.tracks.length,
					viaCount: board.vias.length,
					pours: board.pours.map(pour => ({ net: pour.net, layer: pour.layer, box: pour.bbox.map((v, i) => mm(v - (i % 2 ? board.outline![1] : board.outline![0]))) })),
				},
				assembly: workspace.assembly,
				focusReferences: refs,
				mechanicalAnchors: board.components.filter(part => meta.get(part.ref)?.kind === 'connector' || !!part.holes?.length).map(part => ({
					ref: part.ref,
					...part.holes?.length && { holes: part.holes.length },
					basis: meta.get(part.ref)?.kind === 'connector' ? 'connector footprint; confirm user-facing edge and enclosure fit' : 'footprint hole geometry',
					confidence: meta.get(part.ref)?.kind === 'connector' ? 'heuristic' : 'library',
				})),
				userPreferences: {
					assembly: workspace.assembly,
					testAccess: workspace.testAccessPreference,
				},
				...antennaParts.length && { antennaParts },
				parts: components,
				functionalGroups: groups.map(group => ({
					name: group.name,
					refs: group.refs.filter(ref => !selected || selected.has(ref)),
					...group.serves && { serves: group.serves },
					basis: 'automatic topology grouping; review before treating as a fixed functional block',
					confidence: 'heuristic',
				})).filter(group => group.refs.length),
				nets,
				routingIntent: {
					nets: routePlan.nets.map(({ net, class: netClass, width, minWidth, order, why, pair }) => ({ net, class: netClass, widthMm: mm(width), ...minWidth && { minWidthMm: mm(minWidth) }, order, why, ...pair && { pair } })),
					pairs: routePlan.pairs,
					noisyNets: routePlan.noisy,
					sensitiveNets: routePlan.sensitive,
					assumptions: routePlan.assumed,
				},
				knownKeepouts: workspace.strategy.keepouts ?? [],
				reviewFindings: workspace.report?.findings.map(finding => ({
					rule: finding.ruleId,
					severity: finding.severity,
					confidence: finding.confidence,
					text: finding.text[locale],
					refs: finding.refs,
					nets: finding.nets,
				})) ?? [],
				limitations: [
					'Role hints and automatic groups are suggestions, not authoritative design intent.',
					'Only keepouts represented in the active routing strategy are listed; enclosure and unmodeled mechanical constraints are unknown.',
					'Existing route length excludes copper pours and does not certify signal integrity or impedance.',
					'Review findings are Magpie checks, not the native EasyEDA DRC result.',
				],
			};
		},
	},
	{
		name: 'place_parts',
		description: 'Put parts exactly where you decide, the main way to lay out a board: body centre in mm from the bottom-left corner of the outline (as get_layout reports) and the angle in degrees counter-clockwise (any angle; 90° steps unless there is a reason, e.g. 45° for a part on a diagonal path; default keeps the current angle). Move a whole block in one call: overlaps are checked against the final positions of everything in the request. Use it for the parts that fix the layout (connectors, the main chip turned so its pins face the blocks they serve, switches, LEDs, mounting holes) and to fix single parts afterwards. Refuses when a body would overlap another part or leave the outline unless force. check: true moves nothing and reports overlaps plus quality (ratsnest length and crossings before -> after), so try alternatives freely. The user is asked to confirm.',
		input: {
			type: 'object',
			properties: {
				parts: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"ref":"U2","x":17,"y":13.5,"angle":90,"side":"bottom"}]. Optional side is top or bottom; omit to keep the current side.' },
				check: { type: 'boolean', description: 'Only report overlaps and parts off the board, move nothing' },
				force: { type: 'boolean', description: 'Allow a body to extend beyond the PCB outline. Overlaps are always refused.' },
			},
			required: ['parts'],
		},
		write: true,
		async run(ctx, input) {
			const analysis = await ctx.workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board)
				throw new Error(`No PCB data (${ctx.workspace.boardStatus})`);
			const requests: PlaceRequest[] = (Array.isArray(input.parts) ? input.parts as Array<Record<string, unknown>> : []).map((p) => {
				if (p.side !== undefined && p.side !== 'top' && p.side !== 'bottom')
					throw new Error('side must be top or bottom');
				return { ref: String(p.ref ?? ''), x: Number(p.x), y: Number(p.y), ...p.angle !== undefined && { angle: Number(p.angle) }, side: p.side };
			});
			if (!requests.length || requests.some(r => !r.ref || !Number.isFinite(r.x) || !Number.isFinite(r.y)))
				throw new Error('parts needs ref, x and y (mm) for each part');
			return applyPlacement(ctx, board, requests, input);
		},
	},
	{
		name: 'place_designators',
		description: 'Put every designator on the silkscreen next to its part: above it if there is room, else below, right, left, turned 90°, slid along a side, and for big parts inside their own outline; never on pads, on other parts\' silkscreen, on other designators or off the board. Do it after the parts are where they will stay (after apply_layout, place_parts or apply_placement), then look with get_layout. Parts listed as noRoom need space: move parts apart or make the board bigger, then run it again. The user is asked to confirm.',
		input: { type: 'object', properties: {} },
		write: true,
		async run(ctx) {
			requireMethod(ctx, 'moveLabels');
			const board = (await ctx.workspace.analysis()).snapshot.board;
			if (!board?.outline)
				throw new Error(`No PCB data with an outline (${ctx.workspace.boardStatus})`);
			const { moves, unplaced } = placeLabels(board);
			if (!moves.length)
				return { applied: false, reason: 'No designators shown on the silkscreen', ...unplaced.length && { noRoom: unplaced } };
			const zh = ctx.locale === 'zh';
			const lines = [
				zh ? `把 ${moves.length} 个位号摆到各自器件旁边，不压焊盘、不压别的丝印` : `Put ${moves.length} designators next to their parts, clear of pads and other silkscreen`,
				...unplaced.length ? [zh ? `没地方放：${unplaced.join('、')}` : `No room for: ${unplaced.join(', ')}`] : [],
			];
			let missing: string[] = [];
			const result = await draw(ctx, 'moveLabels', lines, async () => {
				({ missing } = await ctx.workspace.host.moveLabels!(moves.map(m => ({ ref: m.ref, x: mil(m.x), y: mil(m.y), rotation: m.angle }))));
			});
			if (!result.applied)
				return result;
			return {
				applied: true,
				placed: moves.length - missing.length,
				...missing.length && { missing, warning: 'These designators were missing, ambiguous, or did not read back at the requested position. Inspect them in EasyEDA.' },
				...unplaced.length && { noRoom: unplaced },
			};
		},
	},
	{
		name: 'plan_layout',
		description: 'Optional packer: puts parts into blocks by connectivity (or by the blocks/regions you give) and returns positions without moving anything. Useful for a quick first pass on a board with many small parts, or to pack the parts you have not decided on around anchors you did decide. It does not know signal flow, hot loops, enclosure or datasheet layout rules: you do. By default only parts outside the outline are placed; all: true re-places every non-kept part (avoid on a board that is already laid out). Each placements entry is the body centre in mm from the outline bottom-left, ready for place_parts.parts or route_board.placement. quality shows ratsnest length and crossings before and after.',
		input: {
			type: 'object',
			properties: {
				blocks: { type: 'array', items: { type: 'object' }, description: 'e.g. [{"name":"Power","refs":["U2","L1","C5"],"region":"left"},{"name":"MCU","refs":["U1","Y1"],"region":"center"}]' },
				edges: { type: 'object', description: 'Board edge for parts that must sit on it: connectors are put with the plug side sticking out, other parts fully on the board against the edge. E.g. {"J1":"left","SW1":"bottom"}' },
				all: { type: 'boolean', description: 'Re-place every part, not only those outside the outline' },
				anchors: { type: 'array', items: { type: 'object' }, description: 'Unrouted boards only: hypothetical fixed [{ref,x,y,angle?}] body centers in board-relative mm. Pack around these anchors without writing them first. Use edges for connectors that overhang.' },
				bottom: { type: 'array', items: { type: 'string' }, description: 'Unrouted double-sided boards: omit to let the layout engine propose a bottom group, pass [] for a current-sides baseline, or list movable SMD refs to put on the bottom.' },
				tidy: { type: 'boolean', description: 'Align same-footprint resistors, capacitors, inductors or ferrites in compact rows when they serve the same endpoint block and route cost, pad escape and spacing allow it (default true)' },
				keep: { type: 'array', items: { type: 'string' }, description: 'Parts to leave where they are (mounting holes, connectors fixed by the enclosure)' },
				ignoreExistingCopper: { type: 'boolean', description: 'Explicitly allow anchor/bottom re-packing on a board that already contains copper tracks' },
			},
		},
		async run({ workspace, locale }, input) {
			const ctx = await workspace.analysis();
			const board = ctx.snapshot.board;
			if (!board)
				throw new Error(`No PCB data (${workspace.boardStatus})`);
			if (!board.outline)
				throw new Error('No board outline; establish the board boundary before packing parts');
			const anchors = Array.isArray(input.anchors) ? input.anchors as PlaceRequest[] : [];
			const bottom = new Set(list(input.bottom));
			const existingCopper = layoutWorkflow(board).stage === 'existing-copper' && input.ignoreExistingCopper !== true;
			if (bottom.size && existingCopper)
				throw new Error('Group side changes in plan_layout are for unrouted boards; use preview_layout for local changes on routed boards (or pass ignoreExistingCopper: true)');
			if (anchors.length && existingCopper)
				throw new Error('Hypothetical packing anchors are for unrouted boards; use preview_layout on an existing copper layout (or pass ignoreExistingCopper: true)');
			if (anchors.some(anchor => !anchor || typeof anchor.ref !== 'string'
				|| !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)
				|| (anchor.angle !== undefined && !Number.isFinite(anchor.angle)) || anchor.side !== undefined)) {
				throw new Error('anchors needs ref, finite x and y in mm, and an optional angle; sides stay unchanged');
			}
			const assembly = bottom.size ? await workspace.chooseAssembly(locale) : workspace.assembly;
			if (bottom.size && !assembly && workspace.canChooseAssembly)
				return { planned: false, reason: 'Assembly choice cancelled' };
			if (bottom.size && assembly !== 'double')
				throw new Error('Choose double-sided assembly before planning bottom parts');
			const refs = new Set(board.components.map(c => c.ref));
			const options: LayoutOptions = {
				all: !!input.all,
				tidy: input.tidy !== false,
				keep: list(input.keep),
				edges: {},
				blocks: Array.isArray(input.blocks)
					? (input.blocks as Array<Record<string, unknown>>).map((b) => {
							const region = b.region === undefined ? undefined : String(b.region) as Region;
							if (region && !REGIONS.includes(region))
								throw new Error(`region must be one of ${REGIONS.join(', ')}`);
							return { name: String(b.name ?? ''), refs: list(b.refs), region };
						})
					: [],
			};
			options.edges = readEdges(input.edges);
			const unknown = [...options.keep!, ...Object.keys(options.edges!), ...options.blocks!.flatMap(b => b.refs), ...bottom].filter(r => !refs.has(r));
			if (unknown.length)
				throw new Error(`Not on the PCB: ${[...new Set(unknown)].join(', ')}`);
			// AI 没分块就用原理图上画的块
			let from: 'given' | 'schematic' | 'circuit' = options.blocks!.length ? 'given' : 'circuit';
			const drawn = options.blocks!.length ? [] : await workspace.sheetBlocks();
			if (drawn.length) {
				options.blocks = drawn.map(b => ({ name: b.title, refs: b.refs.filter(r => refs.has(r)) })).filter(b => b.refs.length);
				from = 'schematic';
			}
			const flips = board.components.filter(part => bottom.has(part.ref) && part.side !== 'bottom');
			const invalid = flips.filter(part => options.keep!.includes(part.ref) || Object.hasOwn(options.edges!, part.ref)
				|| !part.pads.length || part.pads.some(pad => pad.drill || pad.layer === 'all'));
			if (invalid.length)
				throw new Error(`Only movable SMD parts without through-hole pads can be packed on the bottom: ${invalid.map(part => part.ref).join(', ')}`);
			const flipRefs = new Set(flips.map(part => part.ref));
			const trialBoard = withMoves(board, flips.map(part => ({ ref: part.ref, x: part.x, y: part.y, angle: part.angle, side: 'bottom' })));
			const anchored = anchors.length ? placeAt(trialBoard, anchors) : undefined;
			const anchorRefs = new Set(anchors.map(anchor => anchor.ref));
			if (anchored) {
				const clashes = anchored.clashes.filter(pair => pair.split('/').every(ref => anchorRefs.has(ref) || options.keep!.includes(ref)));
				if (clashes.length || anchored.outside.length)
					return { planned: false, anchorClashes: clashes, anchorsOutside: anchored.outside };
				options.keep = [...new Set([...options.keep!, ...anchorRefs])];
			}
			const snapshot = { ...ctx.snapshot, board: anchored?.board ?? trialBoard };
			const automaticSides = assembly === 'double' && input.bottom === undefined && layoutWorkflow(board).stage === 'unrouted';
			const packingOptions = {
				...options,
				doubleSided: automaticSides,
				repack: [...flipRefs].filter(ref => !anchorRefs.has(ref)),
			};
			const packing = workspace.host.planLayout
				? await workspace.host.planLayout(snapshot, workspace.effectiveConfig(), packingOptions)
				: planLayout(createAnalysisContext(snapshot, ctx.config), packingOptions);
			const plan: LayoutPlan = anchored
				? {
						...packing,
						moves: [...anchored.moves.map(move => ({ ...move, block: 'anchors' })), ...packing.moves],
						fixed: packing.fixed.filter(ref => !anchorRefs.has(ref)),
						wirelength: { after: packing.wirelength.after },
					}
				: packing;
			plan.moves = plan.moves.map(move => flipRefs.has(move.ref) ? { ...move, side: 'bottom' } : move);
			if (flips.length)
				plan.wirelength = { after: plan.wirelength.after };
			workspace.layout = plan;
			const topo = ctx.get('topology');
			return {
				assembly,
				...automaticSides && { automaticBottomGroup: plan.moves.filter(move => move.side === 'bottom').map(move => move.ref) },
				...assembly === 'single' && { bottomParts: board.components.filter(c => c.side === 'bottom').map(c => c.ref) },
				blocksFrom: from,
				...anchors.length > 0 && { hypotheticalAnchors: anchors },
				...radioPlacementReport(withMoves(board, plan.moves), ctx.snapshot.components).length > 0 && {
					antennaPlacementChecks: radioPlacementReport(withMoves(board, plan.moves), ctx.snapshot.components),
				},
				...radioPlacementReport(withMoves(board, plan.moves), ctx.snapshot.components),
				designatorRoom: plan.labels ? 'reserved above each part' : 'not reserved: the board is too tight for parts plus designators; make it bigger or accept designators placed where they fit',
				...describeLayout(plan, board, ref => topo.component(ref)?.kind === 'connector', topo.isGround),
			};
		},
	},
	{
		name: 'apply_layout',
		description: 'Move the parts to the positions from the last plan_layout as they are (the user is asked to confirm). Usually better: take the placements you agree with into place_parts and change the rest.',
		input: { type: 'object', properties: {} },
		write: true,
		async run(ctx) {
			requireMethod(ctx, 'moveParts');
			const plan = ctx.workspace.layout;
			if (!plan)
				throw new Error('Nothing planned yet: call plan_layout first');
			if (!plan.moves.length)
				return { applied: false, reason: 'The plan moves nothing' };
			await ctx.workspace.refresh({ pcbOnly: true });
			const before = ctx.workspace.snapshot?.board;
			if (!before?.outline)
				throw new Error('No current PCB outline; run plan_layout again');
			const current = new Set(before.components.map(c => c.ref));
			const missingRefs = plan.moves.filter(move => !current.has(move.ref)).map(move => move.ref);
			if (missingRefs.length)
				return { applied: false, reason: 'PCB parts changed after planning; run plan_layout again', missing: missingRefs };
			if (plan.moves.some(move => move.side === 'bottom') && layoutWorkflow(before).stage === 'existing-copper')
				return { applied: false, reason: 'Copper is now present; use preview_layout for targeted side changes on the current PCB.' };
			const needsBottom = plan.moves.some(move => move.side === 'bottom');
			const assembly = needsBottom ? await ctx.workspace.chooseAssembly(ctx.locale) : ctx.workspace.assembly;
			if (needsBottom && !assembly && ctx.workspace.canChooseAssembly)
				return { applied: false, reason: 'Assembly choice cancelled' };
			const proposed = withMoves(before, plan.moves);
			if (assembly !== 'double' && needsBottom)
				return { applied: false, reason: 'Choose double-sided assembly before applying bottom-side moves.' };
			if (assembly === 'single' && proposed.components.some(c => c.side === 'bottom'))
				return { applied: false, reason: 'Move existing bottom parts to the top before applying a single-sided layout.' };
			const overlaps = placementOverlaps(proposed);
			if (overlaps.length)
				return { applied: false, reason: 'The final placement overlaps; revise the plan before writing', overlaps };
			const zh = ctx.locale === 'zh';
			const blocks = plan.blocks.filter(b => b.box).map(b => `${b.name} ${b.refs.length}`);
			const lines = [
				zh ? `摆 ${plan.moves.length} 个器件，分 ${blocks.length} 块：${blocks.join('、')}` : `Place ${plan.moves.length} parts in ${blocks.length} blocks: ${blocks.join(', ')}`,
				...plan.moves.some(move => move.side === 'bottom') ? [zh ? `翻到底面：${plan.moves.filter(move => move.side === 'bottom').map(move => move.ref).join('、')}` : `Flip to bottom: ${plan.moves.filter(move => move.side === 'bottom').map(move => move.ref).join(', ')}`] : [],
				...plan.unplaced.length ? [zh ? `放不下、留在原处：${plan.unplaced.map(u => u.ref).join('、')}` : `No room, left where they are: ${plan.unplaced.map(u => u.ref).join(', ')}`] : [],
				...radioPlacementReport(withMoves(before, plan.moves), ctx.workspace.snapshot?.components ?? []).length
					? [zh ? '含射频/天线器件：确认天线端朝向板边，且按数据手册设置天线区净空后再继续' : 'RF/antenna parts included: verify the antenna end faces the board edge and add the datasheet keepout before proceeding']
					: [],
			];
			let missing: string[] = [];
			const result = await draw(ctx, 'moveParts', lines, async () => {
				({ missing } = await ctx.workspace.host.moveParts!(plan.moves.map(m => ({ ref: m.ref, x: mil(m.x), y: mil(m.y), rotation: m.angle, ...m.side && { side: m.side } }))));
			});
			if (!result.applied)
				return result;
			ctx.workspace.layout = undefined;
			// 读回来核对，导出的工程没跟上时如实说
			const actual = ctx.workspace.snapshot?.board;
			const now = new Map(actual?.components.map(c => [c.ref, c]));
			const actualOverlaps = actual ? placementOverlaps(actual) : [];
			const stale = plan.moves.filter(m => !missing.includes(m.ref)).filter((m) => {
				const c = now.get(m.ref);
				return !c || Math.hypot(c.x - m.x, c.y - m.y) > 0.01 || (m.side !== undefined && c.side !== m.side);
			}).map(m => m.ref);
			return {
				applied: true,
				moved: plan.moves.length - missing.length,
				...missing.length && { missing, verified: false },
				...actual && {
					assemblySides: {
						top: actual.components.filter(c => c.side === 'top').length,
						bottom: actual.components.filter(c => c.side === 'bottom').map(c => c.ref),
					},
				},
				...actualOverlaps.length && { overlaps: actualOverlaps, verified: false },
				...stale.length && { verified: false, warning: `The board read back does not show the requested position or side for ${stale.slice(0, 10).join(', ')}. Check the PCB before measuring.` },
				...rerouteHint(before, plan.moves.map(m => m.ref)),
				after: result.after,
			};
		},
	},
	{
		name: 'view_3d',
		description: `Look at the board in 3D, rendered from EasyEDA's own 3D models, from any side: ${VIEWS.map(v => `${v} (${describeView(v)})`).join('; ')}. Designators are written on the parts when the model lines up with the PCB. Use it to judge what a flat picture cannot show: which side a connector's plug opening faces and whether it reaches the board edge, tall parts shading others or blocking a plug, parts that will clash with an enclosure, how the board looks overall. focus zooms to some parts or a box (mm from the bottom-left corner of the outline). Needs a model that can see images.`,
		input: {
			type: 'object',
			properties: {
				views: { type: 'array', items: { type: 'string' }, description: `Default ["iso", "top"]; at most 4 per call; one of ${VIEWS.join(', ')}` },
				refs: { type: 'array', items: { type: 'string' }, description: 'Zoom to these parts (and what is around them)' },
				box: { type: 'array', items: { type: 'number' }, description: 'Zoom to [x1, y1, x2, y2] in mm' },
			},
		},
		async run(ctx, input) {
			requireMethod(ctx, 'export3d');
			const { workspace } = ctx;
			const rasterize = workspace.host.rasterize;
			if (!workspace.host.export3d || !rasterize || ctx.vision === false)
				throw new Error('view_3d needs pictures, and this model or host cannot show them; use get_layout');
			const analysis = await workspace.analysis();
			const board = analysis.snapshot.board;
			if (!board?.outline)
				throw new Error(`No PCB outline (${workspace.boardStatus})`);
			const views = list(input.views).length ? list(input.views) : ['iso', 'top'];
			const bad = views.filter(v => !(VIEWS as readonly string[]).includes(v));
			if (bad.length)
				throw new Error(`Unknown view ${bad.join(', ')}; views: ${VIEWS.join(', ')}`);
			if (views.length > 4)
				throw new Error('At most 4 views per call');
			const [ox, oy] = board.outline;
			const refs = list(input.refs);
			let focus: [number, number, number, number] | undefined;
			if (refs.length) {
				const parts = board.components.filter(c => refs.includes(c.ref));
				const missing = refs.filter(r => !parts.some(c => c.ref === r));
				if (missing.length)
					throw new Error(`No part ${missing.join(', ')} on the PCB`);
				const boxes = parts.map(bodyOf);
				const pad = Math.max(...boxes.map(b => Math.max(b[2] - b[0], b[3] - b[1]))) / 2;
				focus = [Math.min(...boxes.map(b => b[0])) - pad, Math.min(...boxes.map(b => b[1])) - pad, Math.max(...boxes.map(b => b[2])) + pad, Math.max(...boxes.map(b => b[3])) + pad];
			}
			else if (Array.isArray(input.box)) {
				const b = input.box.map(Number);
				if (b.length !== 4 || b.some(v => !Number.isFinite(v)) || b[0]! >= b[2]! || b[1]! >= b[3]!)
					throw new Error('box is [x1, y1, x2, y2] in mm with x1 < x2 and y1 < y2');
				focus = [b[0]! + ox, b[1]! + oy, b[2]! + ox, b[3]! + oy];
			}
			const { obj, mtl } = await workspace.host.export3d();
			const mesh = parseObj(obj, mtl);
			if (!mesh.tris.length)
				throw new Error('EasyEDA exported an empty 3D model');
			const placed = place(mesh, board);
			const images: Image[] = [];
			const shots: string[] = [];
			for (const view of views as Array<typeof VIEWS[number]>) {
				const shot = shoot(mesh, placed, board, view, [960, 720], placed.matched ? focus : undefined);
				images.push({ mediaType: 'image/png', data: await rasterize(shot.svg, shot.width, shot.height) });
				shots.push(`${view}: ${describeView(view)}, ${shot.labels} designators shown`);
			}
			return new WithImages({
				views: shots,
				designators: placed.matched ? `on (${placed.note})` : `off: ${placed.note}; tell parts apart with get_layout`,
				...focus && !placed.matched && { focus: 'Showing the whole model because its coordinates do not match the PCB.' },
				triangles: mesh.tris.length / 3,
				picture: 'attached below, one per view in this order',
			}, images);
		},
	},
];

function readEdges(value: unknown): Record<string, Side> {
	return Object.fromEntries(Object.entries(value && typeof value === 'object' ? value : {}).map(([ref, side]) => {
		if (!SIDES.includes(side as Side))
			throw new Error(`edge must be one of ${SIDES.join(', ')}`);
		return [ref, side as Side];
	}));
}

function candidateSizes(value: unknown, occupied: number, widest: number, tallest: number) {
	const sizes = value === undefined
		? [0.5, 0.38, 0.28].flatMap(density => [1.25, 1.6].map((aspect) => {
				const width = Math.sqrt(occupied / density * aspect);
				return { width: Math.ceil(Math.max(width, widest + 1)), height: Math.ceil(Math.max(width / aspect, tallest + 1)) };
			}))
		: value;
	if (!Array.isArray(sizes) || !sizes.length || sizes.length > 6 || sizes.some(size =>
		!size || ![size.width, size.height].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 1 && n <= 2000),
	)) {
		throw new Error('Give one to six PCB sizes, each width and height between 1 and 2000 mm');
	}
	const distinct = new Map(sizes.map(size => [`${size.width}x${size.height}`, { width: Number(size.width), height: Number(size.height) }]));
	return [...distinct.values()].sort((a, b) => a.width * a.height - b.width * b.height);
}

function layoutWorkflow(board: Board) {
	if (board.tracks.length || board.vias.length || board.pours.length) {
		return {
			stage: 'existing-copper',
			priorities: [
				'Preserve known-good copper and fixed mechanical, isolation and protection geometry.',
				'Identify exact supply and return paths around each local cluster. Compare a copper-only trial before moving parts. Keep known RF antenna ends and datasheet keepouts as hard placement constraints.',
				'Try small, coordinated moves on the same nets with the same critical endpoint checks; keep the existing layout if no candidate improves it.',
			],
		};
	}
	return {
		stage: !board.outline ? 'needs-outline' : board.components.length ? 'unrouted' : 'empty',
		priorities: [
			'Establish the outline, enclosure, connector faces, mounting points, assembly sides and isolation corridors first. Retrieve and read the selected module/sensor/regulator manufacturer design guide before placement. Locate each integrated antenna end from its exact datasheet; anchor it at or beyond the board edge before packing other parts.',
			'Partition by functional block and power/return domain; orient main parts by their pin banks, interfaces and preferred routing corridors.',
			'Place high-frequency decoupling, clocks, feedback and protection at the pads they serve. Locate both ends of supply and return loops; keep the two sides of filter parts distinct.',
			'Leave space for pad escape, wide copper, vias and a continuous return. Align remaining compatible passives within their block only after reserving that space.',
			'Compare two meaningful placement candidates using the same nets, layers and path checks. Use plan_layout for an initial packing proposal, not as placement approval.',
		],
	};
}

function isRadioAntennaPart(info: { kind: string; mpn?: string; description?: string; params: Record<string, string> }): boolean {
	return /antenna|Wi-?Fi|Bluetooth|wireless|radio|RF|ESP32|ESP8266/i.test([
		info.kind,
		info.mpn ?? '',
		info.description ?? '',
		...Object.values(info.params),
	].join(' '));
}

function edgeClearances(body: [number, number, number, number], outline: [number, number, number, number]) {
	return {
		left: mm(body[0] - outline[0]),
		bottom: mm(body[1] - outline[1]),
		right: mm(outline[2] - body[2]),
		top: mm(outline[3] - body[3]),
	};
}

function radioPlacementReport(board: Board, components: Component[]) {
	const outline = board.outline;
	if (!outline)
		return [];
	const meta = new Map(components.map(component => [component.ref, component]));
	return board.components.flatMap((part) => {
		const info = meta.get(part.ref);
		if (!info || !isRadioAntennaPart(info))
			return [];
		const body = bodyOf(part);
		return [{
			ref: part.ref,
			mpn: info.mpn,
			datasheet: info.datasheet,
			centerMm: [mm((body[0] + body[2]) / 2 - outline[0]), mm((body[1] + body[3]) / 2 - outline[1])],
			bodyEdgeClearanceMm: edgeClearances(body, outline),
			antennaEndVerified: false,
			note: 'This is only body-to-edge geometry. Identify the antenna end and keepout from the exact datasheet before approving placement.',
		}];
	});
}

function describeLayout(plan: LayoutPlan, board: Board, isConnector: (ref: string) => boolean, isGround: (net: string) => boolean) {
	const placed = withMoves(board, plan.moves);
	const clashes = placementOverlaps(placed);
	return {
		moves: plan.moves.length,
		assemblySides: {
			top: placed.components.filter(c => c.side === 'top').length,
			bottom: placed.components.filter(c => c.side === 'bottom').map(c => c.ref),
		},
		placements: plan.moves.map((move) => {
			const component = placed.components.find(c => c.ref === move.ref)!;
			const body = bodyOf(component);
			return {
				ref: move.ref,
				x: mm((body[0] + body[2]) / 2 - board.outline![0]),
				y: mm((body[1] + body[3]) / 2 - board.outline![1]),
				angle: move.angle,
				side: component.side,
			};
		}),
		parts: plan.moves.map((move) => {
			const component = placed.components.find(c => c.ref === move.ref)!;
			const body = bodyOf(component);
			return `${move.ref} (${mm((body[0] + body[2]) / 2 - board.outline![0])}, ${mm((body[1] + body[3]) / 2 - board.outline![1])}) ${move.angle}°`;
		}),
		quality: qualityChange(board, placed, isGround),
		check: {
			bodyOverlaps: clashes.length ? clashes : 'none',
			...edgeReport(placed, isConnector),
			note: 'Measured on the planned positions. Block boxes may overlap each other; only part bodies matter.',
		},
		blocks: plan.blocks.filter(b => b.box).map(b => ({
			name: b.name,
			parts: b.refs.length,
			...b.region && { region: b.region },
			at: `(${mm(b.box![0] - board.outline![0])}, ${mm(b.box![1] - board.outline![1])}) - (${mm(b.box![2] - board.outline![0])}, ${mm(b.box![3] - board.outline![1])}) mm`,
		})),
		...plan.fixed.length && { leftInPlace: plan.fixed.length },
		...plan.unplaced.length && { unplaced: plan.unplaced.map(u => `${u.ref}: ${u.why}`) },
		wirelength: `${plan.wirelength.before === undefined ? '' : `${Math.round(plan.wirelength.before)} -> `}${Math.round(plan.wirelength.after)} mm (sum of net bounding boxes, ground excluded)`,
		wirelengthCheck: {
			...plan.wirelength.before !== undefined && {
				beforeMm: mm(plan.wirelength.before),
				deltaMm: mm(plan.wirelength.after - plan.wirelength.before),
				regressed: plan.wirelength.after > plan.wirelength.before + 1e-6,
			},
			afterMm: mm(plan.wirelength.after),
			metric: 'HPWL estimate; ground excluded, not routed copper length',
		},
		next: clashes.length
			? 'The planned positions overlap. Inspect the reported pairs and revise the placement before applying.'
			: plan.unplaced.length
				? 'Some parts did not fit. Rework the floorplan and report any parts left outside.'
				: 'A packing proposal, not a design decision. Look at it against your floorplan: are the blocks where signal flow wants them, the hot loop tight, the crystal at its pins, the connectors facing out? Take what is right, overwrite what is not with place_parts (apply_layout takes it whole). A route_board trial is useful evidence, not the judge.',
	};
}

function turnReport(board: Board, isGround: (net: string) => boolean): { turnParts?: string[] } {
	const hints = turnHints(board, isGround).filter(h => h.gain >= 0.1);
	const shown = hints.slice(0, 15).map(h => `${h.ref} ${h.from}° → ${h.to}°: its pads end ${mm(h.gain)}mm closer to what they connect to`);
	return shown.length ? { turnParts: [...shown, ...hints.length > shown.length ? [`and ${hints.length - shown.length} more`] : []] } : {};
}

export async function applyPlacement(ctx: ToolContext, board: Board, requests: PlaceRequest[], input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	const { moves, clashes, outside, board: after } = placeAt(board, requests);
	const check = { ...clashes.length && { overlaps: clashes }, ...outside.length && { offBoard: outside } };
	const where = moves.map((move, index) => `${move.ref} (${mm(requests[index]!.x)}, ${mm(requests[index]!.y)}) ${move.angle}°${move.side ? ` ${move.side}` : ''}`);
	if (input.check) {
		const analysis = await ctx.workspace.analysis();
		return { ok: !clashes.length && !outside.length, positions: where, ...extra, ...check, quality: qualityChange(board, after, analysis.get('topology').isGround) };
	}
	if (clashes.length || (outside.length && !input.force))
		return { applied: false, reason: 'Would overlap or leave the board; choose other positions. Move related parts together in the same request.', positions: where, ...extra, ...check };
	requireMethod(ctx, 'moveParts');
	const touchesBottom = moves.some(move => (move.side ?? board.components.find(c => c.ref === move.ref)?.side) === 'bottom');
	if (touchesBottom) {
		const assembly = await ctx.workspace.chooseAssembly(ctx.locale);
		if (!assembly && ctx.workspace.canChooseAssembly)
			return { applied: false, reason: 'Assembly choice cancelled' };
		if (assembly !== 'double')
			return { applied: false, reason: 'Bottom-side placement requires choosing double-sided assembly. Use choose_assembly to change the choice.' };
	}
	const zh = ctx.locale === 'zh';
	const lines = requests.map(r => zh ? `${r.ref} 摆到 (${mm(r.x)}, ${mm(r.y)})mm${r.angle !== undefined ? `、${r.angle}°` : ''}${r.side ? (r.side === 'top' ? ' 顶面' : ' 底面') : ''}` : `Put ${r.ref} at (${mm(r.x)}, ${mm(r.y)})mm${r.angle !== undefined ? ` ${r.angle}°` : ''}${r.side ? ` on ${r.side}` : ''}`);
	let missing: string[] = [];
	const result = await draw(ctx, 'moveParts', lines, async () => {
		({ missing } = await ctx.workspace.host.moveParts!(moves.map(m => ({ ref: m.ref, x: mil(m.x), y: mil(m.y), rotation: m.angle, ...m.side && { side: m.side } }))));
	});
	if (!result.applied)
		return result;
	for (const move of moves) {
		if (move.side && ctx.workspace.snapshot?.board?.components.find(c => c.ref === move.ref)?.side !== move.side && !missing.includes(move.ref))
			missing.push(move.ref);
	}
	return { applied: true, moved: moves.length - missing.length, positions: where, ...extra, ...missing.length && { missing }, ...check, ...rerouteHint(board, moves.map(m => m.ref)), after: result.after, next: 'get_layout (or view_3d) to look at it.' };
}

function list(v: unknown): string[] {
	return Array.isArray(v) ? v.map(String) : [];
}

function readPolygonMm(value: unknown, label: string): Array<[number, number]> {
	if (!Array.isArray(value) || value.length < 3 || value.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(v => typeof v === 'number' && Number.isFinite(v))))
		throw new Error(`${label} must be an array of at least 3 finite [x, y] points in mm`);
	return value.map(p => [Number(p[0]), Number(p[1])]);
}

function roundedRectPolygon(width: number, height: number, radius: number, segmentsPerCorner = 6): Array<[number, number]> {
	const r = Math.min(radius, width / 2, height / 2);
	const corners: Array<{ cx: number; cy: number; startDeg: number }> = [
		{ cx: width - r, cy: r, startDeg: -90 },
		{ cx: width - r, cy: height - r, startDeg: 0 },
		{ cx: r, cy: height - r, startDeg: 90 },
		{ cx: r, cy: r, startDeg: 180 },
	];
	const points: Array<[number, number]> = [];
	for (const { cx, cy, startDeg } of corners) {
		for (let i = 0; i <= segmentsPerCorner; i++) {
			const rad = ((startDeg + (90 * i) / segmentsPerCorner) * Math.PI) / 180;
			const pt: [number, number] = [Number((cx + r * Math.cos(rad)).toFixed(4)), Number((cy + r * Math.sin(rad)).toFixed(4))];
			const prev = points.at(-1);
			if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4)
				points.push(pt);
		}
	}
	return points;
}
