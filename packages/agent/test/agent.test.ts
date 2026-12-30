import type { Board } from '@jlc-magpie/model';
import type { AgentEvent, Block, ChatMessage, Completion, CompletionRequest, GuidanceSummary, PartCandidate, Provider, Tool, ToolContext, Transport } from '../src';
import { createAnalysisContext, resolveConfig } from '@jlc-magpie/core';
import { describe, expect, it, vi } from 'vitest';
import { BoardBuilder, SnapshotBuilder } from '../../core/test/builder';
import { createProvider, LlmError, mendInterrupted, planFix, pruneToolResults, reviewerTool, runAgent, systemPrompt, tools, WithImages, Workspace } from '../src';
import { edgeReport } from '../src/board-edge';
import { pathRegressions } from '../src/route-paths';
import { boardWithPreviewLayers, stitchList } from '../src/route-tools';
import { staleCopper } from '../src/routing-diagnostics';
import { changeRules, missingTables, unitOf } from '../src/rules-edit';
import { FakeHost } from './fake-host';

const LIBRARY: PartCandidate[] = [
	{ lcsc: 'C863493', value: '680kΩ', footprint: '0603', tolerance: '±1%', partClass: 'extended' },
	{ lcsc: 'C2770994', value: '680kΩ', footprint: '0603', tolerance: '±5%', partClass: 'basic' },
	{ lcsc: 'C23136', value: '680kΩ', footprint: '0603', tolerance: '±1%', partClass: 'basic' },
	{ lcsc: 'C1591', value: '100nF', footprint: '0603', partClass: 'basic' },
];

function tool(name: string) {
	return tools.find(t => t.name === name)!;
}

describe('planFix', () => {
	it('按值和封装挑料：精度不降级，优先基础库', async () => {
		const host = new FakeHost(LIBRARY);
		const ws = new Workspace(host);
		const { snapshot } = await ws.current();
		const steps = await planFix([{ kind: 'changeValue', ref: 'R3', value: { value: 680e3, unit: 'Ω' } }], snapshot, host);
		expect(steps).toEqual([{ ref: 'R3', from: 'C25818', part: LIBRARY[2] }]);
	});

	it('库里没有合适的料就报错，不乱换', async () => {
		const host = new FakeHost([]);
		const { snapshot } = await new Workspace(host).current();
		await expect(planFix([{ kind: 'changeValue', ref: 'R3', value: { value: 680e3, unit: 'Ω' } }], snapshot, host)).rejects.toThrow('680kΩ');
	});
});

describe('tools', () => {
	it('builds isolated read-only candidates for the even layer counts supported by EasyEDA', () => {
		const board: Board = {
			copperLayers: ['top', 'bottom'],
			layerIds: { top: 1, bottom: 2 },
			copperThickness: { top: 0.035, bottom: 0.035 },
			components: [],
			tracks: [{ net: 'A', layer: 'top', x1: 0, y1: 0, x2: 1, y2: 1, width: 0.2 }],
			vias: [{ net: 'A', x: 1, y: 1, drill: 0.3, diameter: 0.6 }],
			pours: [{ net: 'GND', layer: 'bottom', bbox: [0, 0, 10, 10] }],
		};
		const four = boardWithPreviewLayers(board, 4);
		expect(four.copperLayers).toEqual(['top', 'inner1', 'inner2', 'bottom']);
		expect(four.layerIds).toEqual({ top: 1, inner1: 15, inner2: 16, bottom: 2 });
		expect(four.tracks).toEqual([]);
		expect(four.vias).toEqual([]);
		expect(four.pours).toEqual([]);
		expect(board.tracks).toHaveLength(1);
		const eight = boardWithPreviewLayers(board, 8);
		expect(eight.copperLayers).toEqual(['top', 'inner1', 'inner2', 'inner3', 'inner4', 'inner5', 'inner6', 'bottom']);
		expect(eight.layerIds?.inner6).toBe(20);
		expect(boardWithPreviewLayers(board, 32).copperLayers).toHaveLength(32);
	});

	it('stackup layer changes require sensitive confirmation even when the host is in Auto mode', async () => {
		const host = new FakeHost([]);
		host.setCopperLayerCount = async layers => ({ before: 2, after: layers });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('set_copper_layer_count').run(ctx, { layers: 8 }) as { applied: boolean; stackup: { before: number; after: number } };
		expect(result).toMatchObject({ applied: true, stackup: { before: 2, after: 8 } });
		expect(host.sensitive).toHaveLength(1);
	});

	it('does not change stackup when the user declines', async () => {
		const host = new FakeHost([]);
		host.answer = false;
		const change = vi.fn(async (layers: number) => ({ before: 2, after: layers }));
		host.setCopperLayerCount = change;
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('set_copper_layer_count').run(ctx, { layers: 6 })).resolves.toMatchObject({ applied: false });
		expect(change).not.toHaveBeenCalled();
	});

	it('add_part 加上拉，PU-001 消失', async () => {
		const host = new FakeHost([{ lcsc: 'C23162', value: '4.7kΩ', footprint: '0603', partClass: 'basic' }]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const before = await tool('review_design').run(ctx, {}) as { findings: Array<{ id: string; rule: string; nets: string[] }> };
		const missing = before.findings.find(f => f.rule === 'PU-001' && f.nets.includes('I2C1_SDA'))!;
		expect(missing).toBeDefined();

		const result = await tool('add_part').run(ctx, { lcsc: 'C23162', near: 'U4', nets: { 1: 'I2C1_SDA', 2: '+3V3' } }) as { ref: string; after: { new: unknown[]; resolved: string[] } };
		expect(host.confirmed).toEqual([['在 U4 旁边加 4.7kΩ · C23162，1→I2C1_SDA, 2→+3V3']]);
		expect(result.ref).toMatch(/^R\d+$/);
		expect(result.after).toMatchObject({ new: [], resolved: [missing.id] });
	});

	it('connect_pin 按脚名接，自动网络一起带过去；已在别的命名网络上的拒绝', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('connect_pin').run(ctx, { ref: 'U1', pin: 'EN', net: '+24V' });
		expect(host.confirmed).toEqual([['U1 3 脚（EN）接到 +24V']]);
		const u1 = await tool('get_component').run(ctx, { ref: 'U1' }) as { pins: Array<{ name: string; net: string }> };
		expect(u1.pins.find(p => p.name === 'EN')!.net).toBe('+24V');

		await expect(tool('connect_pin').run(ctx, { ref: 'U4', pin: 'SCL', net: '+3V3' })).rejects.toThrow('I2C1_SCL');
	});

	it('disconnect_pin 断开一只脚；同名多脚要给编号', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const c = Object.values((host as any).netlist.components).find((c: any) => c.props.Designator === 'U4') as any;
		const [number, pin] = Object.entries(c.pinInfoMap).find(([, p]: any) => p.net)! as [string, any];
		await tool('disconnect_pin').run(ctx, { ref: 'U4', pin: number });
		expect(pin.net).toBe('');
		await expect(tool('disconnect_pin').run(ctx, { ref: 'U4', pin: number })).rejects.toThrow('not connected');
	});

	it('update_pcb 和 set_board_outline 自己做，板框按毫米给、交给宿主是 mil', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		expect(await tool('update_pcb').run(ctx, {})).toMatchObject({ applied: true, partsOnPcb: expect.any(Number) });
		expect(host.updates).toBe(1);
		await expect(tool('set_board_outline').run(ctx, { width: 0, height: 35 })).rejects.toThrow('positive');
		const reads = host.netlistReads;
		await tool('set_board_outline').run(ctx, { width: 50.8, height: 25.4 });
		expect(host.outlines).toEqual([[2000, 1000]]);
		expect(host.netlistReads).toBe(reads);
	});

	it('run_drc 跑嘉立创的 DRC：通过只说通过，不过就把类别和样例交出去', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('run_drc').run(ctx, {})).rejects.toThrow('update the extension');
		host.runDrc = async () => ({ passed: true, total: 0, categories: [] });
		expect(await tool('run_drc').run(ctx, {})).toEqual({ passed: true });
		const failed = { passed: false, total: 2, categories: [{ name: '安全间距', count: 2, samples: ['a', 'b'] }] };
		host.runDrc = async () => failed;
		expect(await tool('run_drc').run(ctx, {})).toEqual(failed);
	});

	it('原理图有错不转 PCB：致命错误 force 也不行，普通错误核对过可以 force，只有警告照转', async () => {
		const host = new FakeHost([]);
		let updated = 0;
		host.updatePcb = async () => {
			updated++;
			return { parts: 3 };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const fatal = { passed: false, total: 1, categories: [{ name: 'Fatal Error', count: 1, samples: ['U12.1 / U13.1 endpoints overlap'] }] };
		host.runSchematicDrc = async () => fatal;
		expect(await tool('check_schematic').run(ctx, {})).toMatchObject({ blocking: ['Fatal Error'] });
		expect(await tool('update_pcb').run(ctx, {})).toMatchObject({ applied: false, fatal: expect.any(String) });
		expect(await tool('update_pcb').run(ctx, { force: true })).toMatchObject({ applied: false });
		host.runSchematicDrc = async () => ({ passed: false, total: 1, categories: [{ name: 'Error', count: 1, samples: ['x'] }] });
		expect(await tool('update_pcb').run(ctx, {})).toMatchObject({ applied: false });
		expect(await tool('update_pcb').run(ctx, { force: true })).toMatchObject({ applied: true });
		host.runSchematicDrc = async () => ({ passed: false, total: 1, categories: [{ name: 'Warning', count: 1, samples: ['x'] }] });
		expect(await tool('update_pcb').run(ctx, {})).toMatchObject({ applied: true, schematicDrc: { total: 1 } });
		expect(updated).toBe(2);
	});

	it('板边报告：压出板框的件压出去多少，接插件口朝哪、离边多远、还能挪多少', () => {
		const pad = (x: number, y: number) => ({ number: '1', x, y, width: 1, height: 1, layer: 'top' as const });
		const at = (ref: string, body: [number, number, number, number], pads = [pad((body[0] + body[2]) / 2, (body[1] + body[3]) / 2)]) => ({ ref, x: 0, y: 0, angle: 0, side: 'top' as const, pads, body });
		const board = {
			outline: [0, 0, 30, 20],
			rules: { edge: 0.3 },
			components: [
				at('SW1', [1, -1, 5, 2]),
				at('J1', [-0.5, 8, 6, 12], [pad(5, 9), pad(5, 11)]),
				at('J2', [25, 8, 29.5, 14], [pad(26, 13), pad(28, 13)]),
				at('J3', [10, 12, 14, 17], [pad(11, 12.6), pad(13, 12.6)]),
				at('J4', [18, 2, 20, 6]),
				at('R1', [10, 10, 12, 11]),
			],
		} as unknown as Board;
		const report = edgeReport(board, ref => ref.startsWith('J'));
		expect(report.crossingEdge).toEqual(['SW1 1mm past the bottom edge']);
		expect(report.connectors).toEqual([
			'J1 plug side faces left: sticks out 0.5mm past the left edge',
			'J2 plug side faces bottom: 8mm inside the bottom edge',
			'J3 plug side faces top: 3mm inside the top edge',
			'J4 bottom edge: body 2mm inside; plug side unknown from the footprint',
		]);
		expect(report.connectorIssues).toEqual([
			'J2 plug faces bottom but the part sits at the right edge (0.5mm): turn it so the plug faces right, or move it to the bottom edge',
			'J3 plug 3mm inside the top edge: move it 3mm toward the edge',
		]);
		const tight = { ...board, components: [at('J5', [10, 12, 14, 17], [pad(11, 16.4), pad(13, 12.5)])] } as unknown as Board;
		expect(edgeReport(tight, () => true).connectorIssues).toEqual(['J5 plug 3mm inside the top edge: move it 2.8mm toward the edge (then its pads reach the 0.3mm copper-to-edge rule)']);
	});

	it('move_part 挪到别的器件旁边，没起名的网络不挪', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('move_part').run(ctx, { ref: 'R1', near: 'R1' })).rejects.toThrow('another part');
		// 没起名的网络跨页会断
		await expect(tool('move_part').run(ctx, { ref: 'U4', near: 'U1' })).rejects.toThrow('unnamed');
		await tool('move_part').run(ctx, { ref: 'R1', near: 'U1' });
		expect(host.moved).toEqual([['R1', 'U1']]);
	});

	it('rename_part 改位号，新位号被占用的拒绝', async () => {
		const ctx = { workspace: new Workspace(new FakeHost([])), locale: 'zh' as const };
		await expect(tool('rename_part').run(ctx, { ref: 'U4', to: 'U1' })).rejects.toThrow('already used');
		await tool('rename_part').run(ctx, { ref: 'U4', to: 'U99' });
		const { snapshot } = await ctx.workspace.current();
		expect(snapshot.components.map(c => c.ref)).toContain('U99');
	});

	it('set_sheet_size 默认自动，指定只收 A0~A4', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('set_sheet_size').run(ctx, { size: 'B5' })).rejects.toThrow('A0 to A4');
		await tool('set_sheet_size').run(ctx, { ref: 'U1' });
		expect(await tool('set_sheet_size').run(ctx, { size: 'a2', page: '主控' })).toMatchObject({ applied: true, page: '主控' });
		expect(host.sheets).toEqual(['auto', 'A2']);
	});

	it('rename_net 改名，自动起名的网络不让改', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('rename_net').run(ctx, { from: 'IMU_INT', to: 'MPU_INT' });
		const net = await tool('get_net').run(ctx, { net: 'MPU_INT' }) as { pins: Array<{ ref: string }> };
		expect(net.pins.map(p => p.ref)).toEqual(['U4']);
		await expect(tool('rename_net').run(ctx, { from: '$1N2', to: 'EN' })).rejects.toThrow('connect_pin');
	});

	it('apply_fix 改完重新审查，PWR-001 消失', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const before = await tool('review_design').run(ctx, {}) as { findings: Array<{ id: string; rule: string }> };
		const pwr = before.findings.find(f => f.rule === 'PWR-001')!;

		const result = await tool('apply_fix').run(ctx, { finding: pwr.id }) as { applied: boolean; after: { resolved: string[] } };
		expect(host.confirmed).toEqual([['R3：C25818 → 680kΩ · C23136 · 基础库']]);
		expect(host.replaced).toEqual([['R3', 'C23136']]);
		expect(result.applied).toBe(true);
		expect(result.after.resolved).toContain(pwr.id);
	});

	it('第二次审查只回变化，full 时给全量', async () => {
		const ctx = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' as const };
		const first = await tool('review_design').run(ctx, {}) as { findings: unknown[] };
		const again = await tool('review_design').run(ctx, {}) as any;
		expect(again).toMatchObject({ new: [], resolved: [], unchanged: first.findings.length });
		expect(again.findings).toBeUndefined();
		const full = await tool('review_design').run(ctx, { full: true }) as { findings: unknown[] };
		expect(full.findings).toHaveLength(first.findings.length);
	});

	it('补上电压后电源网络能算约束', async () => {
		const ctx = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const c = await tool('get_design_constraints').run(ctx, {}) as any;
		expect(c.basis).toContain('assumed');
		expect(c.widths.length).toBeGreaterThan(0);
		await expect(tool('set_assumptions').run(ctx, { voltages: { VBAT: 'abc' } })).rejects.toThrow('VBAT');
		await tool('set_assumptions').run(ctx, { voltages: { VBAT: '7.4V' } });
		expect(ctx.workspace.assumptions.rails).toEqual({ VBAT: '7.4V' });
	});

	it('change_value 按基础库料号找到电阻', async () => {
		const host = new FakeHost([...LIBRARY, { lcsc: 'C21190', mpn: '0603WAF1001T5E', value: '1kΩ', footprint: '0603', tolerance: '±1%', partClass: 'basic' }]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('change_value').run(ctx, { ref: 'R3', value: '1k' }) as { applied: boolean };
		expect(result.applied).toBe(true);
		expect(host.replaced).toEqual([['R3', 'C21190']]);
	});

	it('自动换值不选择明确标记 NRND/EOL 的匹配器件', async () => {
		const host = new FakeHost([
			{ lcsc: 'C-NRND', mpn: 'OLD MCU-like passive', value: '1kΩ', footprint: '0603', tolerance: '±1%', partClass: 'basic', lifecycle: 'nrnd' },
			{ lcsc: 'C-ACTIVE', mpn: 'Current part', value: '1kΩ', footprint: '0603', tolerance: '±1%', partClass: 'extended', lifecycle: 'active' },
		]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('change_value').run(ctx, { ref: 'R3', value: '1k' }) as any;
		expect(result.changes[0].change).toContain('C-ACTIVE');
		expect(result.changes[0].change).not.toContain('C-NRND');
	});

	it('用户拒绝就不改', async () => {
		const host = new FakeHost(LIBRARY);
		host.answer = false;
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		const result = await tool('replace_part').run(ctx, { ref: 'C5', lcsc: 'C1591' });
		expect(result).toEqual({ applied: false, reason: 'User declined' });
		expect(host.replaced).toEqual([]);
	});

	it('替换失败时明确标为未完成，并在更新 PCB 前询问是否保留原件', async () => {
		const host = new FakeHost(LIBRARY);
		host.replacePart = async () => {
			throw new Error('symbol pin positions differ');
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const replacement = await tool('replace_part').run(ctx, { ref: 'C5', lcsc: 'C1591' }) as any;
		expect(replacement).toMatchObject({
			applied: false,
			complete: false,
			failed: [{ ref: 'C5', requested: 'C1591', error: 'symbol pin positions differ' }],
		});
		expect(ctx.workspace.pendingPartReplacements.has('C5')).toBe(true);

		let updateDecision: string | undefined;
		host.ask = async (_, options) => updateDecision ?? options[1]!.label;
		expect(await tool('update_pcb').run(ctx, {})).toMatchObject({ applied: false, reason: expect.stringContaining('cancelled') });
		expect(host.updates).toBe(0);

		host.ask = async (_, options) => options[0]!.label;
		expect(await tool('update_pcb').run(ctx, {})).toMatchObject({ applied: true });
		expect(host.updates).toBe(1);
		expect(ctx.workspace.pendingPartReplacements.size).toBe(0);

		host.ask = async () => {
			throw new Error('should not ask');
		};
		const c5 = (await ctx.workspace.current()).snapshot.components.find(c => c.ref === 'C5')!;
		ctx.workspace.pendingPartReplacements.set('X99', { to: 'C1591', error: 'x' }).set('C5', { to: c5.lcsc!, error: 'x' });
		expect(await tool('update_pcb').run(ctx, {})).toMatchObject({ applied: true });
		expect(ctx.workspace.pendingPartReplacements.size).toBe(0);
	});

	it('get_net 列出网络上的引脚', async () => {
		const ctx = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' as const };
		const net = await tool('get_net').run(ctx, { net: '+3V3' }) as { pins: Array<{ ref: string }>; voltage: string };
		expect(net.voltage).toBe('2.412V');
		expect(net.pins.map(p => p.ref)).toContain('R3');
	});
});

/** 按剧本回答的假模型 */
function scripted(turns: Block[][]): Provider & { requests: CompletionRequest[] } {
	const requests: CompletionRequest[] = [];
	return {
		requests,
		async listModels() {
			return [];
		},
		async complete(req): Promise<Completion> {
			requests.push(structuredClone({ ...req, onDelta: undefined }));
			const content = turns.shift() ?? [{ type: 'text', text: 'done' }];
			return { content, stop: content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end' };
		},
	};
}

function pcbLog(placed: Record<string, { x: number; y: number; rotation: number; side?: 'top' | 'bottom' }> = {}, outline = false): string {
	const row = (outer: object, data: object) => `${JSON.stringify(outer)}||${JSON.stringify(data)}|`;
	const pad = (id: string, num: string, x: number) => row({ type: 'PAD', id, ticket: 1 }, { num, layerId: 1, centerX: x, centerY: 0, defaultPad: { width: 20, height: 20 } });
	const part = (id: string, ref: string, x: number, nets: Record<string, string>) => [
		row({ type: 'COMPONENT', id, ticket: 1 }, { layerId: placed[ref]?.side === 'bottom' ? 2 : 1, x: placed[ref]?.x ?? x, y: placed[ref]?.y ?? 0, angle: placed[ref]?.rotation ?? 0 }),
		row({ type: 'ATTR', id: `${id}d`, ticket: 1 }, { parentId: id, key: 'Designator', value: ref }),
		row({ type: 'ATTR', id: `${id}f`, ticket: 1 }, { parentId: id, key: 'Footprint', value: 'fp' }),
		...Object.entries(nets).map(([num, net]) => row({ type: 'PAD_NET', id: JSON.stringify(['PAD_NET', id, num, `e${num}`]), ticket: 1 }, { padNet: net })),
	];
	return [
		row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'FOOTPRINT', uuid: 'fp' }),
		pad('e1', '1', -20),
		pad('e2', '2', 20),
		pad('e7', '7', 0),
		row({ type: 'DOCHEAD', ticket: 1 }, { docType: 'PCB' }),
		row({ type: 'LAYER', id: '["LAYER",1]', ticket: 1 }, { layerId: 1, use: true }),
		row({ type: 'LAYER', id: '["LAYER",2]', ticket: 1 }, { layerId: 2, use: true }),
		...part('u3', 'U3', 0, { 1: '+3V3', 7: '+3V3' }),
		...part('c7', 'C7', 200, { 1: '+3V3', 2: 'GND' }),
		row({ type: 'LINE', id: 't1', ticket: 1 }, { netName: '+3V3', layerId: 1, startX: 0, startY: 0, endX: 200, endY: 0, width: 6 }),
		...outline ? [row({ type: 'POLY', id: 'o1', ticket: 1 }, { layerId: 11, width: 10, path: [-1000, -600, 'L', 1000, -600, 1000, 600, -1000, 600, -1000, -600] })] : [],
	].join('\n');
}

describe('测量工具', () => {
	it('没有 PCB 时说明原因', async () => {
		const ws = new Workspace(new FakeHost(LIBRARY));
		await tool('review_design').run({ workspace: ws, locale: 'zh' }, {});
		await expect(tool('get_board').run({ workspace: ws, locale: 'zh' }, {})).rejects.toThrow('host cannot read the PCB');
	});

	it('读到 PCB 后能量网络、距离和电源预算', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		const ws = new Workspace(host);
		const review = await tool('review_design').run({ workspace: ws, locale: 'zh' }, {}) as { pcb: string };
		expect(review.pcb).toBe('ok');
		const net = await tool('measure_net').run({ workspace: ws, locale: 'zh' }, { net: '+3V3' }) as any;
		expect(net.routing).toEqual([{ layer: 'top', length: '5.08mm', width: '0.15mm' }]);
		expect(net.narrowest.capacity).toMatch(/mA$/);
		expect(net.estimatedCurrent.average).toBeDefined();
		const d = await tool('measure_distance').run({ workspace: ws, locale: 'zh' }, { from: 'U3', to: 'C7', net: '+3V3' }) as any;
		expect(d.closestPads).toBe('U3.7 ↔ C7.1 4.57mm');
		const budget = await tool('get_power_budget').run({ workspace: ws, locale: 'zh' }, {}) as any;
		expect(budget.rails.find((r: any) => r.net === '+3V3').loads.map((l: any) => l.from)).toContain('U3');
	});

	it('按 IPC-2221B 量间距，可以替 AI 补上未知电压', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		const ws = new Workspace(host);
		await tool('review_design').run({ workspace: ws, locale: 'zh' }, {});
		const ctx = { workspace: ws, locale: 'zh' as const };
		const low = await tool('measure_clearance').run(ctx, { net: '+3V3' }) as any;
		expect(low.spots).toMatchObject([{ nets: ['+3V3', 'GND'], gap: '0.18mm', required: '0.13mm', class: 'A6', ok: true }]);
		const high = await tool('measure_clearance').run(ctx, { net: '+3V3', voltage: 400 }) as any;
		expect(high.spots[0]).toMatchObject({
			required: '1.5mm',
			ok: false,
			objects: expect.arrayContaining([
				{ kind: 'track', net: '+3V3', trackId: 't1' },
				{ kind: 'pad', net: 'GND', ref: 'C7', pad: '2' },
			]),
		});
		await expect(tool('measure_clearance').run(ctx, { net: 'SIG' })).rejects.toThrow('pass voltage');
	});

	it('plan_placement 给出能直接写回嘉立创的坐标', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const plan = await tool('plan_placement').run(ctx, { ref: 'U3' }) as { moves: Array<{ easyeda: { x: number; y: number; rotation: number } }>; next: string };
		expect(Array.isArray(plan.moves)).toBe(true);
		for (const m of plan.moves)
			expect(m.easyeda).toMatchObject({ x: expect.any(Number), y: expect.any(Number), rotation: expect.any(Number) });
		expect(plan.next).toContain('apply_placement');
		await expect(tool('plan_placement').run(ctx, { ref: 'U99' })).rejects.toThrow('not on the PCB');
	});

	it('apply_placement 确认后挪器件，读回来核对离引脚的距离', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const result = await tool('apply_placement').run(ctx, { ref: 'U3' }) as any;
		expect(result.applied).toBe(true);
		expect(host.confirmed.at(-1)![0]).toMatch(/^C7 挪到/);
		expect(Object.keys(host.placed)).toEqual(['C7']);
		const [moved] = result.moved;
		const [from, to] = moved.toPin.split(' → ').map(Number.parseFloat);
		expect(to).toBeLessThan(from);
		expect(result.warning).toBeUndefined();
	});

	it('apply_placement：读回的板子没变就提醒，不假装挪好了', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const result = await tool('apply_placement').run(ctx, { ref: 'U3' }) as any;
		expect(result.moved[0].toPin).toMatch(/not read back$/);
		expect(result.warning).toContain('C7');
	});

	it('apply_placement：旧版扩展不会挪器件，确认前就说', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		host.supports = (m: string) => m !== 'moveParts';
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('apply_placement').run(ctx, { ref: 'U3' })).rejects.toThrow('版本太旧');
		expect(host.confirmed).toEqual([]);
	});
});

describe('分块画原理图', () => {
	it('先读引脚，确认后整块交给宿主画，返回新位号', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const pins = await tool('get_part_pins').run(ctx, { lcsc: 'c6186' }) as any;
		expect(pins.pins.map((p: any) => p.name)).toEqual(['GND', 'VOUT', 'VIN']);
		const result = await tool('draw_block').run(ctx, {
			title: '电源',
			parts: [{ lcsc: 'C6186', nets: { 1: 'GND', 2: '+3V3', 3: '+5V' } }, { lcsc: 'C15850', nets: { 1: '+5V', 2: 'GND', 3: '' } }],
		}) as any;
		expect(result.applied).toBe(true);
		expect(result.refs).toEqual({ X11: 'C6186', X12: 'C15850' });
		expect(host.confirmed.at(-1)).toEqual(['在原理图上画「电源」：2 个器件（C6186、C15850）', '用到的网络：GND、+3V3、+5V']);
		expect(host.blocks[0]!.connections).toBeUndefined();
		// 空网络名的脚不交出去
		expect(host.blocks[0]!.parts[1]!.nets).toEqual({ 1: '+5V', 2: 'GND' });
	});

	it('画之前按引脚表核对：引脚名换成编号（同名脚一起接），对不上就一个都不放，并列出全部引脚', async () => {
		const host = new FakeHost(LIBRARY);
		const typeC = [{ number: 'A1B12', name: 'GND' }, { number: 'B1A12', name: 'GND' }, { number: 'A4B9', name: 'VBUS' }, { number: 'A5', name: 'CC1' }, { number: 'A8', name: 'SBU1' }];
		host.partPins = async lcsc => lcsc === 'C2765186' ? typeC : [];
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('draw_block').run(ctx, {
			title: '1. Type-C',
			parts: [{ lcsc: 'C2765186', nets: { GND: 'GND', VBUS: 'VBUS', CC9: 'CC1' } }],
		})).rejects.toThrow('has no pin "CC9". Its pins (number(name)): A1B12(GND), B1A12(GND), A4B9(VBUS), A5(CC1), A8(SBU1)');
		expect(host.confirmed).toEqual([]);
		expect(host.blocks).toEqual([]);
		const result = await tool('draw_block').run(ctx, {
			title: '1. Type-C',
			parts: [{ lcsc: 'C2765186', nets: { GND: 'GND', A4B9: 'VBUS', cc1: 'CC1' }, noConnect: ['SBU1'] }],
		}) as any;
		expect(result.applied).toBe(true);
		expect(host.blocks[0]!.parts[0]).toMatchObject({ nets: { A1B12: 'GND', B1A12: 'GND', A4B9: 'VBUS', A5: 'CC1' }, noConnect: ['A8'] });
		expect(result.pinNamesMapped).toEqual(['parts[0] C2765186: GND → A1B12, B1A12', 'parts[0] C2765186: cc1 → A5']);
	});

	it('按编号只写了一只同名脚，其余同名脚跟着接上；NC 不算', async () => {
		const host = new FakeHost(LIBRARY);
		const typeC = [
			{ number: 'A1B12', name: 'GND' },
			{ number: 'B1A12', name: 'GND' },
			{ number: 'A4B9', name: 'VBUS' },
			{ number: 'B4A9', name: 'VBUS' },
			{ number: '13', name: 'EH' },
			{ number: '14', name: 'EH' },
			{ number: 'X1', name: 'NC' },
			{ number: 'X2', name: 'NC' },
		];
		host.partPins = async lcsc => lcsc === 'C2765186' ? typeC : [];
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('draw_block').run(ctx, {
			title: '1. Type-C',
			parts: [{ lcsc: 'C2765186', nets: { A1B12: 'GND', A4B9: 'VBUS', 13: 'GND', X1: 'GND' }, noConnect: ['14'] }],
		}) as any;
		expect(result.applied).toBe(true);
		expect(host.blocks[0]!.parts[0]!.nets).toEqual({ A1B12: 'GND', B1A12: 'GND', A4B9: 'VBUS', B4A9: 'VBUS', 13: 'GND', X1: 'GND' });
	});

	it('芯片大半的脚还空着就不让一只只脚接；add_part 不放芯片', async () => {
		const host = new FakeHost(LIBRARY);
		host.partPins = async () => [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ number: String(n), name: `P${n}` }));
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const chip = ctx.workspace.snapshot!.components.find(c => c.pins.length > 3)!;
		chip.pins.forEach((p, i) => {
			if (i > 0)
				delete p.net;
		});
		const connected = await tool('connect_pin').run(ctx, { ref: chip.ref, pin: chip.pins[1]!.number, net: 'X' }) as any;
		expect(connected).toMatchObject({ applied: false });
		expect(connected.next).toContain('draw_block');
		const placed = await tool('add_part').run(ctx, { lcsc: 'C1591', near: chip.ref, nets: { 1: 'GND' } }) as any;
		expect(placed).toMatchObject({ applied: false });
		expect(placed.reason).toContain('8 pins');
	});

	it('画好的主控空着大半的脚很正常，补接一只脚不拦', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const chip = ctx.workspace.snapshot!.components.find(c => c.pins.length > 3)!;
		const pin = chip.pins[0]!;
		chip.pins = Array.from({ length: 32 }, (_, i) => (i ? { ...pin, number: `x${i}`, name: `P${i}`, net: i < 6 ? `N${i}` : undefined } : { ...pin, net: undefined }));
		expect(await tool('connect_pin').run(ctx, { ref: chip.ref, pin: pin.number, net: 'LDR_OUT' })).toMatchObject({ applied: true });
	});

	it('rejects local wires whose exact pins are not assigned to the same net', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('draw_block').run(ctx, {
			title: 'Power',
			parts: [{ lcsc: 'C6186', nets: { 1: 'GND', 2: '+3V3' } }, { lcsc: 'C15850', nets: { 1: '+5V', 2: 'GND' } }],
			connections: [{ from: { part: 0, pin: '2' }, to: { part: 1, pin: '1' } }],
		})).rejects.toThrow('same net');
		expect(host.confirmed).toEqual([]);
	});

	it('参数不对、旧版扩展都在确认前拒掉', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('draw_block').run(ctx, { title: '', parts: [{ lcsc: 'C1', nets: { 1: 'A' } }] })).rejects.toThrow('title');
		await expect(tool('draw_block').run(ctx, { title: 'P', parts: [{ lcsc: 'X1', nets: { 1: 'A' } }] })).rejects.toThrow('lcsc');
		await expect(tool('draw_block').run(ctx, { title: 'P', parts: [{ lcsc: 'C1', nets: {} }] })).rejects.toThrow('no pins');
		await expect(tool('draw_block').run(ctx, { title: 'P', parts: [{ lcsc: 'C1', nets: { 1: 'A' }, noConnect: ['1'] }] })).rejects.toThrow('noConnect');
		host.supports = (m: string) => m !== 'drawBlock';
		await expect(tool('draw_block').run(ctx, { title: 'P', parts: [{ lcsc: 'C1', nets: { 1: 'A' } }] })).rejects.toThrow('版本太旧');
		expect(host.confirmed).toEqual([]);
	});

	it('原理图上没画分块时返回空', async () => {
		const ctx = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' as const };
		expect(await tool('get_schematic_blocks').run(ctx, {})).toEqual({ blocks: [] });
	});
});

describe('布局工具', () => {
	it('板里已经摆好的默认不动；all 重摆，确认后挪过去并读回核对', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const idle = await tool('plan_layout').run(ctx, {}) as any;
		expect(idle.moves).toBe(0);
		const plan = await tool('plan_layout').run(ctx, { all: true, edges: {} }) as any;
		expect(plan.moves).toBe(2);
		expect(plan.unplaced).toBeUndefined();
		expect(plan.parts).toHaveLength(2);
		expect(plan.placements).toHaveLength(2);
		expect(plan.placements.every((p: { x: number; y: number }) => p.x >= 0 && p.x <= 50.8 && p.y >= 0 && p.y <= 30.48)).toBe(true);
		expect(plan.next).toContain('place_parts');
		expect(plan.check.bodyOverlaps).toBe('none');
		const applied = await tool('apply_layout').run(ctx, {}) as any;
		expect(applied.applied).toBe(true);
		expect(host.confirmed.at(-1)![0]).toMatch(/^摆 2 个器件/);
		expect(Object.keys(host.placed).sort()).toEqual(['C7', 'U3']);
		expect(applied.warning).toBeUndefined();
		await expect(tool('apply_layout').run(ctx, {})).rejects.toThrow('plan_layout first');
	});

	it('get_layout_context 给出相对板框坐标、连接端点和现有布线负担', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const context = await tool('get_layout_context').run(ctx, {}) as any;
		expect(context.board.size).toEqual([50.8, 30.48]);
		expect(context.workflow.stage).toBe('existing-copper');
		expect(context.coordinates).toContain('outline bottom-left');
		expect(context.parts.find((part: any) => part.ref === 'C7').position.center).toEqual([30.48, 15.24]);
		expect(context.nets.find((net: any) => net.net === '+3V3').existingRoute.trackCount).toBeGreaterThan(0);
		expect(context.nets.find((net: any) => net.net === '+3V3').endpoints.map((pin: any) => pin.ref)).toContain('U3');
		expect(context.limitations.some((limitation: string) => limitation.includes('enclosure'))).toBe(true);
	});

	it('compare_layouts uses one common local routing trial per candidate and never writes the board', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const workspace = new Workspace(host);
		const ctx = { workspace, locale: 'en' as const };
		await workspace.refresh();
		const before = JSON.stringify(workspace.snapshot!.board);
		const pending = workspace.routed = {
			out: { tracks: [], vias: [] } as any,
			remove: [],
			nets: ['+3V3'],
			boardKey: 'pending-draft',
		};
		const trialNets: string[][] = [];
		host.route = vi.fn(async (task) => {
			trialNets.push([...task.nets]);
			return { error: 'router stopped' };
		});

		const result = await tool('compare_layouts').run(ctx, {
			candidates: [{ name: 'Move the capacitor outward', parts: [{ ref: 'C7', x: 34, y: 15.24 }] }],
		}) as any;

		expect(result.baseline).toBe('Current layout');
		expect(result.candidates).toHaveLength(2);
		expect(result.candidates[0]).toMatchObject({
			name: 'Current layout',
			geometry: { valid: true },
			appearance: { bodyOccupancyPercent: { top: expect.any(Number), bottom: 0 } },
		});
		expect(result.candidates[1]).toMatchObject({
			name: 'Move the capacitor outward',
			proposal: true,
			geometry: { valid: true },
			appearance: { likePartAlignment: expect.any(Array) },
		});
		expect(host.route).toHaveBeenCalledTimes(2);
		expect(trialNets[0]).toEqual(trialNets[1]);
		expect(result.requestedNets).toEqual(expect.arrayContaining(['+3V3', 'GND']));
		expect(workspace.routed).toBe(pending);
		expect(JSON.stringify(workspace.snapshot!.board)).toBe(before);
		expect(host.placed).toEqual({});
		expect(host.drafts).toEqual([]);
		expect(host.confirmed).toEqual([]);
	});

	it('compare_layouts rejects unknown and duplicate candidate parts before routing', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const route = vi.spyOn(host, 'route');
		const ctx = { workspace: new Workspace(host), locale: 'en' as const };
		await expect(tool('compare_layouts').run(ctx, {
			candidates: [{ name: 'Bad ref', parts: [{ ref: 'U99', x: 10, y: 10 }] }],
		})).rejects.toThrow('U99 is not on the PCB');
		await expect(tool('compare_layouts').run(ctx, {
			candidates: [{ name: 'Duplicate ref', parts: [{ ref: 'C7', x: 10, y: 10 }, { ref: 'C7', x: 12, y: 10 }] }],
		})).rejects.toThrow('C7 appears more than once');
		expect(route).not.toHaveBeenCalled();
	});

	it('compare_layouts trial-routes unrouted candidates from scratch', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const workspace = new Workspace(host);
		const ctx = { workspace, locale: 'en' as const };
		await workspace.refresh();
		workspace.snapshot!.board!.tracks = [];
		workspace.snapshot!.board!.vias = [];
		workspace.snapshot!.board!.pours = [];
		const nets: string[][] = [];
		host.route = vi.fn(async (task) => {
			nets.push([...task.nets]);
			return { error: 'router stopped' };
		});

		const result = await tool('compare_layouts').run(ctx, {
			candidates: [{ name: 'Move the capacitor outward', parts: [{ ref: 'C7', x: 34, y: 15.24 }] }],
		}) as any;

		expect(result.comparisonBasis).toContain('from-scratch trials');
		expect(host.route).toHaveBeenCalledTimes(2);
		expect(nets[0]).toEqual(nets[1]);
		expect(workspace.routed).toBeUndefined();
		expect(host.drafts).toEqual([]);
	});

	it('布局上下文单独指出射频模块天线端和边距必须回查具体手册', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		const radio = ctx.workspace.snapshot!.components.find(part => part.ref === 'U3')!;
		radio.mpn = 'ESP32-C3-MINI-1-N4';
		radio.description = 'Wi-Fi and Bluetooth LE module with PCB antenna';
		radio.datasheet = 'https://manufacturer.example/esp32-module.pdf';
		const context = await tool('get_layout_context').run(ctx, {}) as any;
		expect(context.antennaParts).toMatchObject([{
			ref: 'U3',
			datasheet: radio.datasheet,
			antennaEnd: 'unknown until exact module datasheet is inspected',
			bodyEdgeClearanceMm: { left: expect.any(Number), top: expect.any(Number) },
		}]);
		expect(context.parts.find((part: any) => part.ref === 'U3').roleHints).toEqual(expect.arrayContaining([
			expect.objectContaining({ role: 'RF module / antenna-sensitive device', confidence: 'library' }),
		]));
	});

	it('给没有板框和空板不同的布局步骤，而不是要求先盲目重排', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		expect(await tool('get_layout_context').run(ctx, {})).toMatchObject({ workflow: { stage: 'existing-copper' } });
		const board = ctx.workspace.snapshot!.board!;
		board.tracks = [];
		expect(await tool('get_layout_context').run(ctx, {})).toMatchObject({ workflow: { stage: 'needs-outline' } });
		board.outline = [-25, -15, 25, 15];
		expect(await tool('get_layout_context').run(ctx, {})).toMatchObject({ workflow: { stage: 'unrouted' } });
		board.components = [];
		expect(await tool('get_layout_context').run(ctx, {})).toMatchObject({ workflow: { stage: 'empty' } });
	});

	it('围绕未写入的主芯片锚点摆空板，其余布局也作为候选返回', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		const args = { all: true, anchors: [{ ref: 'U3', x: 14, y: 16, angle: 90 }] };
		await expect(tool('plan_layout').run(ctx, args)).rejects.toThrow('unrouted boards');
		ctx.workspace.snapshot!.board!.tracks = [];
		expect(await tool('plan_layout').run(ctx, args)).toMatchObject({
			hypotheticalAnchors: args.anchors,
			placements: expect.arrayContaining([expect.objectContaining(args.anchors[0]!), expect.objectContaining({ ref: 'C7' })]),
			check: { bodyOverlaps: 'none' },
		});
		expect(host.placed).toEqual({});
	});

	it('previews and applies a group of bottom-side moves on an unrouted board', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const workspace = new Workspace(host);
		await workspace.refresh();
		const board = workspace.snapshot!.board!;
		board.tracks = [];
		workspace.assembly = 'double';
		const ctx = { workspace, locale: 'en' as const };
		const moveParts = vi.fn(async () => ({ missing: [] as string[] }));
		host.moveParts = moveParts;
		vi.spyOn(workspace, 'refresh').mockResolvedValue(workspace.report!);

		expect(await tool('plan_layout').run(ctx, { bottom: ['U3', 'C7'] })).toMatchObject({
			assemblySides: { top: 0, bottom: ['U3', 'C7'] },
			placements: expect.arrayContaining([
				expect.objectContaining({ ref: 'U3', side: 'bottom' }),
				expect.objectContaining({ ref: 'C7', side: 'bottom' }),
			]),
		});
		expect(board.components.every(part => part.side === 'top')).toBe(true);
		expect(moveParts).not.toHaveBeenCalled();
		expect(await tool('apply_layout').run(ctx, {})).toMatchObject({ applied: true, verified: false });
		expect(moveParts).toHaveBeenCalledWith(expect.arrayContaining([
			expect.objectContaining({ ref: 'U3', side: 'bottom' }),
			expect.objectContaining({ ref: 'C7', side: 'bottom' }),
		]));
	});

	it('preview_layout 重布实际影响的网络，并把未试布的铺铜网络单列', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		const board = ctx.workspace.snapshot!.board!;
		board.components.find(c => c.ref === 'U3')!.pads.find(p => p.number === '2')!.net = 'GND';
		const trials: string[][] = [];
		host.route = async (task) => {
			trials.push(task.nets);
			return { error: 'router stopped' };
		};
		const parts = [{ ref: 'C7', x: 30.48, y: 15.24 }];
		expect(await tool('preview_layout').run(ctx, { parts })).toMatchObject({
			trialedNets: expect.arrayContaining(['+3V3', 'GND']),
			affectedNetsNotTrialed: [],
		});
		board.pours.push({ net: 'GND', layer: 'bottom', bbox: board.outline! });
		expect(await tool('preview_layout').run(ctx, { parts })).toMatchObject({
			trialedNets: ['+3V3'],
			affectedNetsNotTrialed: ['GND'],
			movedPadPourNets: ['GND'],
			poursRequireRecheck: ['GND'],
		});
		expect(await tool('preview_layout').run(ctx, { parts: [], nets: ['+3V3'] })).toMatchObject({
			preview: true,
			trialedNets: ['+3V3'],
			affectedNetsNotTrialed: [],
		});
		expect(trials).toHaveLength(3);
		expect(host.placed).toEqual({});
		expect(host.drafts).toEqual([]);
		expect(ctx.workspace.routed).toBeUndefined();
	});

	it('即使没有绝对上限，也报告去耦回路中单条腿变长或无法测量', () => {
		const leg = { net: 'RAW', from: 'U4.20', to: 'C14.2', lengthMm: 3.412, vias: 0 };
		const path = { name: 'C14 return', accepted: true, violations: [] };
		const before = [{ ...path, legs: [leg] }];
		expect(pathRegressions(before, [{ ...path, legs: [{ ...leg, lengthMm: 10.784 }] }])).toMatchObject([
			{ path: 'C14 return', lengthIncreaseMm: 7.372, addedVias: 0 },
		]);
		expect(pathRegressions(before, [{ ...path, legs: [{ ...leg, lengthMm: 3.42 }] }])).toEqual([]);
		expect(pathRegressions(before, [{ ...path, legs: [{ ...leg, lengthMm: undefined, issue: 'open' }] }])).toMatchObject([{ issue: 'open' }]);
	});

	it('只读重布逐网对比线宽，低于原线宽会提示而不生成可写草案', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		const board = ctx.workspace.snapshot!.board!;
		board.tracks[0]!.width = 0.35;
		const xs = board.components.flatMap(part => part.pads.filter(pad => pad.net === '+3V3').map(pad => pad.x));
		host.route = async () => ({ out: { tracks: [{ net: '+3V3', layer: 'top', x1: Math.min(...xs), y1: 0, x2: Math.max(...xs), y2: 0, width: 0.254 }], vias: [] } });
		expect(await tool('preview_layout').run(ctx, { parts: [], nets: ['+3V3'] })).toMatchObject({
			atOverlappingPads: { count: 1, spots: [expect.stringContaining(' at (')] },
			localComparison: { narrowerNets: ['+3V3'], before: { minTrackWidthMm: 0.35 }, draft: { minTrackWidthMm: 0.127 } },
			previewFindings: expect.arrayContaining([expect.stringContaining('narrower')]),
		});
		expect(ctx.workspace.routed).toBeUndefined();
	});

	it('preview_layout 复用路由预演的碰撞检查且不写入 PCB', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const preview = await tool('preview_layout').run(ctx, { parts: [{ ref: 'C7', x: 25.4, y: 15.24 }] }) as any;
		expect(preview).toMatchObject({ routed: false, preview: true, clashes: ['C7/U3'] });
		expect(host.placed).toEqual({});
		expect(host.drafts).toEqual([]);
	});

	it('get_layout 按板框左下角给本体中心、芯片各边的脚和字符图；place_parts 用同一套坐标，压到别人、出板先拒', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const view = await tool('get_layout').run(ctx, {}) as any;
		expect(view.board).toBe('50.8 × 30.48');
		expect(view.parts.find((p: string) => p.startsWith('U3'))).toMatch(/\(25\.4, 15\.24\) 0°/);
		expect(view.pinSides.U3).toEqual({ left: '1 VBAT=+3V3', center: expect.stringMatching(/^7 .*=\+3V3$/) });
		expect(view.map.rows).toHaveLength(29);
		expect(view.map.legend).toContain('=U3');

		expect(await tool('place_parts').run(ctx, { parts: [{ ref: 'C7', x: 25.4, y: 15.24 }], check: true })).toMatchObject({ ok: false, overlaps: ['C7/U3'] });
		expect(await tool('place_parts').run(ctx, { parts: [{ ref: 'C7', x: 25.4, y: 15.24 }], force: true })).toMatchObject({ applied: false, overlaps: ['C7/U3'] });
		expect(await tool('place_parts').run(ctx, { parts: [{ ref: 'C7', x: 50.8, y: 15 }] })).toMatchObject({ applied: false, offBoard: ['C7'] });
		expect(await tool('place_parts').run(ctx, { parts: [{ ref: 'C7', x: 10, y: 10, angle: 45 }], check: true })).toMatchObject({ ok: true });
		expect(host.confirmed).toEqual([]);
		const done = await tool('place_parts').run(ctx, { parts: [{ ref: 'C7', x: 10, y: 10, angle: 90 }] }) as any;
		expect(done).toMatchObject({ applied: true, moved: 1, rerouteNets: ['+3V3'] });
		expect(host.confirmed.at(-1)).toEqual(['C7 摆到 (10, 10)mm、90°']);
		expect(host.placed.C7!.x).toBeCloseTo((10 - 25.4) / 0.0254, 1);
		expect(host.placed.C7!.y).toBeCloseTo((10 - 15.24) / 0.0254, 1);
		expect(host.placed.C7!.rotation).toBe(90);

		let drawn = '';
		host.rasterize = async (svg) => {
			drawn = svg;
			return 'PNG';
		};
		const pictured = await tool('get_layout').run(ctx, {}) as WithImages;
		expect(pictured).toBeInstanceOf(WithImages);
		expect(pictured.images).toEqual([{ mediaType: 'image/png', data: 'PNG' }]);
		expect(pictured.result).not.toHaveProperty('map');
		expect(drawn).toContain('>C7<');
		expect(await tool('get_layout').run({ ...ctx, vision: false }, {})).toHaveProperty('map');
	});

	it('automatic confirmation still asks the user to select assembly before flipping a part', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		host.confirm = async () => true;
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const flip = { parts: [{ ref: 'C7', x: 10, y: 10, side: 'bottom' }] };
		let choice: number | undefined;
		let prompts = 0;
		host.ask = async (_, options) => {
			prompts++;
			return choice === undefined ? undefined : options[choice]?.label;
		};
		expect(await tool('place_parts').run(ctx, flip)).toMatchObject({ applied: false, reason: 'Assembly choice cancelled' });
		expect(host.placed.C7).toBeUndefined();
		choice = 0;
		expect(await tool('place_parts').run(ctx, flip)).toMatchObject({ applied: false });
		expect(host.placed.C7).toBeUndefined();
		choice = 1;
		expect(await tool('choose_assembly').run(ctx, {})).toEqual({ assembly: 'double' });
		expect(await tool('place_parts').run(ctx, flip)).toMatchObject({ applied: true, moved: 1 });
		expect(host.placed.C7).toHaveProperty('side', 'bottom');
		expect(ctx.workspace.snapshot?.board?.components.find(c => c.ref === 'C7')?.pads[0]?.layer).toBe('bottom');
		expect(prompts).toBe(3);
	});

	it('测试接口偏好按 PCB 会话缓存，并允许用户主动重选', async () => {
		const host = new FakeHost(LIBRARY);
		let prompts = 0;
		host.ask = async (_, options) => {
			prompts++;
			return options[prompts === 1 ? 2 : 1]?.label;
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const selected = await tool('choose_test_access').run(ctx, {}) as any;
		expect(selected.preference).toContain('钩子型');
		expect(await tool('choose_test_access').run(ctx, {})).toEqual(selected);
		expect(prompts).toBe(1);
		const changed = await tool('choose_test_access').run(ctx, { again: true }) as any;
		expect(changed.preference).toContain('排针');
		expect(prompts).toBe(2);
	});

	it('compares board sizes and trial-routes without writing the proposed outline or layout', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		host.ask = async (_, options) => options[1]?.label;
		const ctx = { workspace: new Workspace(host), locale: 'en' as const };
		const { candidates } = await tool('compare_board_sizes').run(ctx, { sizes: [{ width: 20, height: 12 }, { width: 1, height: 1 }], bottom: ['C7'] }) as any;
		expect(candidates.map((candidate: { fits: boolean }) => candidate.fits)).toEqual([false, true]);
		const { previewOutline, placement } = candidates[1];
		expect(placement).toHaveLength(2);
		expect(placement).toContainEqual(expect.objectContaining({ ref: 'C7', side: 'bottom' }));
		const preview = await tool('route_board').run(ctx, { previewOutline, placement });
		expect(preview).toMatchObject({ preview: true });
		expect(ctx.workspace.routed).toBeUndefined();
		expect(host.placed).toEqual({});
		expect(host.drafts).toEqual([]);
	});

	it('pour_ground 铺满板框（mil、嘉立创层号），之后布线不再布这个网络', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const poured: unknown[] = [];
		host.pourNet = async (net, layers, box) => {
			poured.push({ net, layers, box });
			return { pours: layers.length };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('pour_ground').run(ctx, { layers: ['inner9'] })).rejects.toThrow('Copper layers');
		const r = await tool('pour_ground').run(ctx, {}) as any;
		expect(r).toMatchObject({ applied: true, pours: 2 });
		expect(poured).toEqual([{ net: 'GND', layers: [1, 2], box: [-1000, -600, 1000, 600] }]);
		expect(ctx.workspace.routing).toContainEqual({ net: 'GND', pour: true });
	});

	it('isolated grounds require explicit regions and can be poured independently', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true).replace('"padNet":"+3V3"', '"padNet":"GND_ISO"') });
		host.pourRegion = async (_net, layers) => ({ pours: layers.length, rebuilt: true });
		const calls = vi.spyOn(host, 'pourRegion');
		const ctx = { workspace: new Workspace(host), locale: 'en' as const };
		await expect(tool('pour_ground').run(ctx, { net: 'GND' })).rejects.toThrow('Multiple ground nets');
		await expect(tool('pour_ground').run(ctx, { net: 'GND', box: [0, 0, 60, 25] })).rejects.toThrow('within the PCB outline');
		await expect(tool('pour_ground').run(ctx, { net: 'GND', box: [0, 0, 20, 25], layers: ['bottom'] })).resolves.toMatchObject({ applied: true, pours: 1 });
		await expect(tool('pour_ground').run(ctx, { net: 'GND_ISO', box: [25, 0, 50, 25], replace: true })).resolves.toMatchObject({ applied: true, pours: 2 });
		expect(calls).toHaveBeenNthCalledWith(1, 'GND', [2], [-1000, -600, -212.598, 384.252], false);
		expect(calls).toHaveBeenNthCalledWith(2, 'GND_ISO', [1, 2], [-15.748, -600, 968.504, 384.252], true);
		host.ask = vi.fn(async (_question: string, options: Array<{ label: string }>) => options.find(option => option.label === '+3V3')?.label);
		await expect(tool('pour_ground').run(ctx, { pickNet: true, box: [1, 1, 5, 5] })).resolves.toMatchObject({ applied: true, net: '+3V3' });
		expect(host.ask).toHaveBeenCalledOnce();
		expect(calls).toHaveBeenNthCalledWith(3, '+3V3', [1, 2], expect.any(Array), false);
	});

	it('place_designators 把位号摆到器件旁边，按 mil 和角度交给宿主', async () => {
		const host = new FakeHost(LIBRARY);
		// 位号显示在丝印上，字高 45mil
		host.readProject = async () => ({ text: pcbLog({}, true).replaceAll('"key":"Designator"', '"key":"Designator","fontSize":45') });
		const moved: unknown[] = [];
		host.moveLabels = async (moves) => {
			moved.push(...moves);
			return { missing: [] };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		expect(await tool('place_designators').run(ctx, {})).toMatchObject({ applied: true, placed: 2 });
		expect(moved).toEqual([
			expect.objectContaining({ ref: expect.any(String), x: expect.any(Number), y: expect.any(Number), rotation: expect.any(Number) }),
			expect.objectContaining({ ref: expect.any(String) }),
		]);
		expect(host.confirmed.at(-1)![0]).toMatch(/^把 2 个位号/);
	});

	it('没有板框、位号不对、方位写错都直接拒掉', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('plan_layout').run(ctx, {})).rejects.toThrow('outline');
		host.readProject = async () => ({ text: pcbLog({}, true) });
		await tool('review_design').run(ctx, {});
		await ctx.workspace.refresh();
		await expect(tool('plan_layout').run(ctx, { keep: ['U99'] })).rejects.toThrow('U99');
		await expect(tool('plan_layout').run(ctx, { blocks: [{ name: 'P', refs: ['U3'], region: 'middle' }] })).rejects.toThrow('region');
	});
});

describe('设计指南', () => {
	it('提示词里列目录，read_guide 按主题读全文，读错主题告诉有哪些', async () => {
		const prompt = systemPrompt('zh');
		expect(prompt).toContain('- switching-regulator:');
		expect(prompt).not.toContain('Hot loop');
		const ctx = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' as const };
		expect(await tool('read_guide').run(ctx, { topic: 'switching-regulator' })).toMatchObject({ guide: expect.stringContaining('Hot loop') });
		await expect(tool('read_guide').run(ctx, { topic: 'nope' })).rejects.toThrow('antenna');
	});
});

describe('系统提示词', () => {
	it('自动模式下叫 AI 一口气做完，手动模式不加', () => {
		expect(systemPrompt('zh', { auto: true })).toContain('Auto mode is on');
		expect(systemPrompt('zh')).not.toContain('Auto mode is on');
	});

	it('defaults user decisions to chat without replacing required write confirmations', () => {
		for (const auto of [false, true]) {
			const prompt = systemPrompt('zh', { auto });
			expect(prompt).toContain('ask in chat by default');
			expect(prompt).toContain('Wait for their reply before dependent work');
			expect(prompt).toContain('does not replace a write tool\'s required confirmation');
		}
	});

	it('cLI 里设计取舍用 ask_user 选项问，一次可问几个', () => {
		const prompt = systemPrompt('zh', { surface: 'cli' });
		expect(prompt).toContain('ask with ask_user');
		expect(prompt).not.toContain('ask in chat by default');
		expect(prompt).toContain('does not replace a write tool\'s required confirmation');
	});

	it('records assembly and test-access answers from chat without a dialog', async () => {
		const host = new FakeHost(LIBRARY);
		host.ask = vi.fn(async () => undefined);
		const workspace = new Workspace(host);
		const ctx = { workspace, locale: 'zh' as const };

		expect(await tool('choose_assembly').run(ctx, { assembly: 'double' })).toEqual({ assembly: 'double' });
		expect(await workspace.chooseAssembly(ctx.locale)).toBe('double');
		expect(await tool('choose_test_access').run(ctx, { preference: 'header' })).toEqual({ preference: '通孔排针' });
		expect(await tool('choose_test_access').run(ctx, { preference: 'none' })).toEqual({ preference: '不加专用测试点' });
		expect(host.ask).not.toHaveBeenCalled();
	});

	it('decides datasheet reads by material decision impact, not component category', () => {
		const prompt = systemPrompt('zh');
		expect(prompt).toContain('Component category or designator alone is not a reason to fetch a datasheet');
		expect(prompt).toContain('Do not run a blanket datasheet or lifecycle audit');
		expect(prompt).toContain('never read extra parts just to fill a batch');
		expect(prompt).toContain('A suffix difference alone is neither proof of mismatch nor proof that every parameter is identical');
		expect(prompt).toContain('only where an exact package, RF, thermal or layout rule could change a decision');
		expect(prompt).toContain('get_component_guidance with both ref and question');
		expect(prompt).toContain('use connections only to force a wire between two specific power/ground pins');
		expect(prompt).toContain('Pass interfaces with every signal net the block shares with other blocks or pages');
	});

	it('treats an empty workspace as the starting point for an explicit build request', () => {
		const prompt = systemPrompt('zh');
		expect(prompt).toContain('A blank schematic or PCB is the starting state');
		expect(prompt).toContain('Do not answer an explicit creation request with an empty-board review');
		expect(prompt).toContain('draw and validate the complete schematic, sync it to PCB');
	});

	it('makes the AI translate datasheet requirements into routing constraints before invoking the router', () => {
		const prompt = systemPrompt('zh');
		expect(prompt).toContain('The router executes geometry; it does not know or automatically enforce datasheet claims');
		expect(prompt).toContain('Route the most constrained local group first');
		expect(prompt).toContain('If a requirement cannot be encoded or verified by the tools');
	});
});

describe('删件、禁止区、删铜', () => {
	it('delete_parts 列出每颗件的值和网络让用户确认，找不到的位号直接报错', async () => {
		const host = new FakeHost(LIBRARY);
		const asked: string[][] = [];
		host.deleteParts = async (refs) => {
			asked.push(refs);
			return { deleted: refs, missing: [] };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('delete_parts').run(ctx, { refs: ['NOPE'] })).rejects.toThrow('NOPE');
		const r = await tool('delete_parts').run(ctx, { refs: ['C2', 'C2'] }) as any;
		expect(r.applied).toBe(true);
		expect(asked).toEqual([['C2']]);
		expect(host.confirmed.at(-1)![0]).toMatch(/^删掉 C2/);
	});

	it('add_keepout 换成板上 mil、所有层用多层，默认禁铺铜和走线，走线禁区也进布线策略', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		let got: unknown[] = [];
		host.addKeepout = async (...args) => {
			got = args;
			return { rebuilt: true };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('add_keepout').run(ctx, { box: [0, 0, 1, 1], forbid: ['nothing'] })).rejects.toThrow('forbid takes');
		await expect(tool('add_keepout').run(ctx, { box: [2, 0, 1, 1] })).rejects.toThrow('x1 < x2');
		const r = await tool('add_keepout').run(ctx, { box: [1, 2, 3, 4] }) as any;
		expect(r.applied).toBe(true);
		const [box, layer, rules] = got as [number[], number, number[]];
		expect(box[0]).toBeCloseTo(-1000 + 1 / 0.0254, 2);
		expect(box[1]).toBeCloseTo(-600 + 2 / 0.0254, 2);
		expect(layer).toBe(12);
		expect(rules.sort()).toEqual([5, 7]);
		expect(ctx.workspace.strategy.keepouts).toEqual([{ box: [1, 2, 3, 4] }]);
	});

	it('delete_copper 要给网络或框，不许一把删光', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		let filter: unknown;
		host.deleteCopper = async (f) => {
			filter = f;
			return { tracks: 1, vias: 2 };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('delete_copper').run(ctx, {})).rejects.toThrow('not allowed');
		const r = await tool('delete_copper').run(ctx, { nets: ['GND'], tracks: false }) as any;
		expect(r.deleted).toEqual({ tracks: 1, vias: 2 });
		expect(filter).toEqual({ nets: ['GND'], tracks: false, vias: true });
	});

	it('禁止区能撤：只动碰到框的，走线过孔不删；里面有件就不让禁放元件', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		let filter: any;
		host.deleteCopper = async (f) => {
			filter = f;
			return { tracks: 0, vias: 0, keepouts: 1 };
		};
		host.addKeepout = async () => ({ rebuilt: true });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('add_keepout').run(ctx, { box: [0, 0, 50, 30], forbid: ['parts', 'pour'] })).rejects.toThrow('already sits');
		ctx.workspace.strategy = { keepouts: [{ box: [0, 0, 5, 5] }, { box: [20, 20, 25, 25] }] };
		await expect(tool('delete_copper').run(ctx, { keepouts: true, nets: ['GND'] })).rejects.toThrow('box only');
		expect(await tool('delete_copper').run(ctx, { keepouts: true, box: [1, 1, 3, 3] })).toMatchObject({ applied: true, deleted: { keepouts: 1 } });
		expect(filter).toMatchObject({ tracks: false, vias: false, keepouts: true });
		expect(ctx.workspace.strategy.keepouts).toEqual([{ box: [20, 20, 25, 25] }]);
	});
});

describe('布线策略工具', () => {
	it('set_routing_strategy 查层名、网络名、框；按网络合并；route_board 带着策略布、报没守住的', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('set_routing_strategy').run(ctx, { directions: { inner9: 'horizontal' } })).rejects.toThrow('no layer inner9');
		await expect(tool('set_routing_strategy').run(ctx, { nets: [{ net: 'NOPE', maxVias: 0 }] })).rejects.toThrow('No net NOPE');
		await expect(tool('set_routing_strategy').run(ctx, { keepouts: [{ box: [5, 5, 1, 1] }] })).rejects.toThrow('x1 < x2');
		await tool('set_routing_strategy').run(ctx, { directions: { top: 'horizontal', bottom: 'vertical' }, nets: [{ net: '+3V3', layers: ['top'], maxVias: 0 }] });
		const r = await tool('set_routing_strategy').run(ctx, { nets: [{ net: 'GND', maxVias: 2 }] }) as any;
		expect(r.strategy.nets['+3V3']).toEqual({ layers: ['top'], maxVias: 0 });
		expect(r.strategy.directions.top).toBe('horizontal');
		const routed = await tool('route_board').run(ctx, {}) as any;
		expect(routed.routed).toBe('1/1 nets');
		expect(routed.signalVias['+3V3']).toBeUndefined();
		expect(routed.strategyNotKept).toBeUndefined();
		expect((await tool('set_routing_strategy').run(ctx, { reset: true }) as any).strategy).toEqual({});
	});

	it('布完能看图就附上布出来的样子', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }, true) });
		let drawn = '';
		host.rasterize = async (svg) => {
			drawn = svg;
			return 'png';
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await tool('set_routing_strategy').run(ctx, { keepouts: [{ box: [0, 0, 1, 1], nets: ['+3V3'] }] });
		const result = await tool('route_board').run(ctx, {});
		expect(result).toBeInstanceOf(WithImages);
		// 走线、禁布区都画上了
		expect(drawn).toContain('stroke-linecap="round"');
		expect(drawn).toContain('stroke-dasharray');
	});

	it('失败后标出卡住的焊盘，跳过同样的尝试，允许试摆后重布但不写回', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }, true) });
		let attempts = 0;
		host.route = async () => {
			attempts++;
			return { error: 'no path' };
		};
		let picture = '';
		host.rasterize = async (svg) => {
			picture = svg;
			return 'png';
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const args = { nets: ['+3V3'] };
		const first = await tool('route_board').run(ctx, args) as WithImages;
		expect(first.result).toMatchObject({ open: ['+3V3'], bottlenecks: [{ pads: expect.arrayContaining([expect.objectContaining({ pin: 'C7.1' })]) }] });
		expect(picture).toContain('stroke="#fb5"');
		await expect(tool('route_board').run(ctx, args)).rejects.toThrow('Unchanged routing attempt skipped');
		expect(attempts).toBe(1);
		const moved = await tool('route_board').run(ctx, { ...args, placement: [{ ref: 'C7', x: 30, y: 10, angle: 90 }] }) as WithImages;
		expect(moved.result).toMatchObject({ preview: true, open: ['+3V3'] });
		expect(attempts).toBe(2);
		expect(host.placed).toEqual({});
		await expect(tool('apply_routing').run(ctx, {})).rejects.toThrow('route_board first');
	});

	it('局部试布不能用有问题的草稿替换已接通的走线', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		host.route = async () => ({ out: { tracks: [], vias: [] } });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('route_board').run(ctx, { reroute: ['+3V3'] });
		expect(result).toMatchObject({ applyBlocked: ['+3V3'] });
		await expect(tool('apply_routing').run(ctx, {})).rejects.toThrow('route_board first');
	});

	it('原生 DRC 报未连接时区分几何已连和确实断开的网络', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		host.runDrc = async () => ({ passed: false, total: 1, categories: [{ name: 'Connection Error', count: 1, samples: [], nets: { '+3V3': 1 } }] });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await expect(tool('run_drc').run(ctx, {})).resolves.toMatchObject({ passed: false, connectivity: { connectedInGeometry: ['+3V3'], openInGeometry: [] } });
		host.readProject = async () => ({ text: pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }) });
		await expect(tool('run_drc').run(ctx, {})).resolves.toMatchObject({ passed: false, connectivity: { connectedInGeometry: [], openInGeometry: ['+3V3'] } });
	});
});

describe('布线工具', () => {
	it('compares via counts and blocks a route draft that exceeds an endpoint length limit', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }) });
		const workspace = new Workspace(host);
		const ctx = { workspace, locale: 'en' as const };
		await workspace.refresh();
		const pads = workspace.snapshot!.board!.components.flatMap(part =>
			part.pads.filter(pad => pad.net === '+3V3').map(pad => `${part.ref}.${pad.number}`),
		);
		expect(pads).toHaveLength(3);
		const result = await tool('route_board').run(ctx, {
			nets: ['+3V3'],
			pathChecks: [{ name: 'Supply path', legs: [{ net: '+3V3', from: pads[0], to: pads[2] }], maxLengthMm: 0 }],
		});
		expect(result).toMatchObject({
			pathCheckFailed: true,
			pathComparison: { draft: [{ accepted: false, violations: ['+3V3 exceeds maxLengthMm'] }] },
			viaComparison: { before: 0, draft: expect.any(Number) },
		});
		expect(workspace.routed).toBeUndefined();
		expect(host.drafts).toEqual([]);
	});

	it('已经有线但没连全的网络（后来加了件、挪过件）自动拆了重布', async () => {
		const host = new FakeHost(LIBRARY);
		host.runDrc = vi.fn(async (_reload?: boolean) => ({ passed: false, total: 1, categories: [{ name: '连接线错误', count: 1, samples: [], nets: { '+3V3': 1 } }] }));
		host.readProject = async () => ({ text: pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const result = await tool('route_board').run(ctx, {}) as any;
		expect(result.reroutedIncomplete).toEqual(['+3V3']);
		expect(result.routed).toBe('1/1 nets');
		expect(await tool('apply_routing').run(ctx, {})).toMatchObject({ applied: true, verification: { passed: false, total: 1 } });
		expect(host.runDrc).toHaveBeenCalledExactlyOnceWith(true);
		expect(host.drafts[0]!.remove).toEqual(['+3V3']);
	});

	it('板上已经画了线的网络默认不动；点名重布才拆，写回前确认、先删原有的线', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const kept = await tool('route_board').run(ctx, {}) as any;
		expect(kept.routed).toBe(false);
		const result = await tool('route_board').run(ctx, { reroute: ['+3V3'] }) as any;
		expect(result.routed).toBe('1/1 nets');
		expect(result.open).toBeUndefined();
		expect(host.drafts).toEqual([]);
		const applied = await tool('apply_routing').run(ctx, {}) as any;
		expect(applied.applied).toBe(true);
		expect(host.confirmed.at(-1)).toEqual([expect.stringMatching(/^布 1 个网络/), '先删掉这些网络原有的线：+3V3', expect.stringContaining('保存 PCB 并重开')]);
		const [draft] = host.drafts;
		expect(draft!.remove).toEqual(['+3V3']);
		expect(draft!.tracks.length).toBeGreaterThan(0);
		// mil、嘉立创层号
		expect(draft!.tracks.every(t => t.net === '+3V3' && [1, 2].includes(t.layer) && t.width > 1)).toBe(true);
		await expect(tool('apply_routing').run(ctx, {})).rejects.toThrow('route_board first');
	}, 60_000);

	it('宿主不会布线、旧版扩展不会写走线，都在动手前说', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog() });
		host.supports = (m: string) => m !== 'route';
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('route_board').run(ctx, { rerouteAll: true })).rejects.toThrow('版本太旧');
		host.supports = (m: string) => m !== 'drawRouting';
		await tool('route_board').run(ctx, { rerouteAll: true });
		await expect(tool('apply_routing').run(ctx, {})).rejects.toThrow('版本太旧');
		expect(host.confirmed).toEqual([]);
	}, 60_000);
});

describe('布线计划工具', () => {
	it('先给分类，AI 改完再给更新后的计划；名字不对的网络直接拒掉', async () => {
		const ctx = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const plan = await tool('get_routing_plan').run(ctx, {}) as any;
		expect(plan.defaults.width).toBeGreaterThan(0);
		expect(plan.signalNets).toBeGreaterThan(0);
		const nets = ctx.workspace.snapshot!.components.flatMap(c => c.pins.map(p => p.net)).filter((n): n is string => !!n && !n.startsWith('$'));
		const [a, b] = [...new Set(nets)];
		const after = await tool('set_routing_plan').run(ctx, { changes: [{ net: a, pairWith: b, width: 0.15, pairGap: 0.18, lengthTolerance: 0.25 }] }) as any;
		expect(after.pairs.map((p: any) => p.nets)).toContainEqual([a, b]);
		expect(after.pairs[0]).toMatchObject({ width: 0.15, gap: 0.18, lengthTolerance: 0.25 });
		expect(after.classes['diff-pair']).toEqual(expect.arrayContaining([`${a} 0.15mm`]));
		await expect(tool('set_routing_plan').run(ctx, { changes: [{ net: a, pairGap: 0 }] })).rejects.toThrow('pairGap');
		await expect(tool('set_routing_plan').run(ctx, { changes: [{ net: a, lengthTolerance: -0.1 }] })).rejects.toThrow('lengthTolerance');
		await expect(tool('set_routing_plan').run(ctx, { changes: [{ net: 'NOPE', class: 'analog' }] })).rejects.toThrow('No net NOPE');
		await expect(tool('set_routing_plan').run(ctx, { changes: [{ net: a, class: 'fast' }] })).rejects.toThrow('class must be');
		const reset = await tool('set_routing_plan').run(ctx, { reset: true }) as any;
		expect(reset.pairs.map((p: any) => p.nets)).not.toContainEqual([a, b]);
	});
});

describe('runAgent', () => {
	it('automatically trims older tool output before the next request approaches the model limit', async () => {
		const result = (id: string): ChatMessage => ({
			role: 'user',
			content: [{ type: 'tool_result', id, content: `${id} result` }],
		});
		const history = [result('old'), result('middle'), result('recent')];
		const provider = scripted([[{ type: 'text', text: 'continue' }]]);
		const compacted: AgentEvent[] = [];

		await expect(runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'en' },
			system: 'sys',
			history,
			contextWindow: 100,
			initialContextTokens: 80,
			onEvent: event => event.type === 'context_compacted' && compacted.push(event),
		})).resolves.toBe('done');

		expect(compacted).toEqual([expect.objectContaining({ toolResults: 1, contextWindow: 100 })]);
		expect((provider.requests[0]!.messages[0]!.content[0] as { content: string }).content).toContain('removed to stay within the model context');
		expect((provider.requests[0]!.messages[2]!.content[0] as { content: string }).content).toBe('recent result');
	});

	it('recovers from an explicit context-limit rejection without disabling image understanding', async () => {
		const history: ChatMessage[] = ['old', 'middle', 'recent'].map((id, index) => ({
			role: 'user',
			content: [{
				type: 'tool_result',
				id,
				content: `${id} result`,
				...(index === 0 && { images: [{ mediaType: 'image/png' as const, data: 'aW1hZ2U=' }] }),
			}],
		}));
		const requests: CompletionRequest[] = [];
		let attempts = 0;
		const provider: Provider = {
			async listModels() { return []; },
			async complete(request) {
				requests.push(structuredClone({ ...request, onDelta: undefined }));
				if (attempts++ === 0)
					throw new LlmError('Maximum context length exceeded', 400);
				return { content: [{ type: 'text', text: 'continue' }], stop: 'end' };
			},
		};
		const context: ToolContext = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'en' };

		await expect(runAgent({
			provider,
			context,
			system: 'sys',
			history,
		})).resolves.toBe('done');

		expect(attempts).toBe(2);
		expect(requests[1]!.messages[0]!.content[0]).toMatchObject({ content: expect.stringContaining('removed to stay within the model context') });
		expect((requests[1]!.messages[0]!.content[0] as Extract<Block, { type: 'tool_result' }>).images).toBeUndefined();
		expect(context.vision).toBeUndefined();
	});

	it('retains verified schematic datasheet claims in the PCB routing model context', async () => {
		const workspace = new Workspace(new FakeHost(LIBRARY));
		workspace.snapshot = {
			schemaVersion: 1,
			source: { tool: 'jlceda', format: 'test' },
			components: [{
				ref: 'U1',
				kind: 'ic',
				mpn: 'POWER-IC-X',
				lcsc: 'C12345',
				partClass: 'basic',
				inBom: true,
				params: {},
				pins: [],
			}],
			board: {
				outline: [0, 0, 20, 15],
				copperLayers: ['top', 'bottom'],
				copperThickness: { top: 0.035, bottom: 0.035 },
				components: [],
				tracks: [],
				vias: [],
				pours: [],
			},
		};
		workspace.documentGuidance.set('POWER-IC-X|https://vendor.example/power.pdf|hash', {
			partNumber: 'POWER-IC-X',
			applicability: { status: 'exact', explanation: 'The exact part is named in the source.' },
			documentUrl: 'https://vendor.example/power.pdf',
			version: 'Rev C',
			pageCount: 28,
			contentHash: 'hash',
			textTruncated: false,
			status: 'extracted',
			claims: [{
				topic: 'layout',
				requirement: 'Keep the switch-node copper small and the input-capacitor loop short.',
				page: 12,
				basis: 'text',
				quote: 'Minimize the input capacitor loop area.',
				confidence: 'high',
			}],
			unknowns: [],
		});
		const provider = scripted([[{ type: 'text', text: 'I will apply the documented routing constraints first.' }]]);

		await expect(runAgent({
			provider,
			context: { workspace, locale: 'en' },
			system: 'PCB routing task',
			history: [{ role: 'user', content: [{ type: 'text', text: 'Route the board.' }] }],
		})).resolves.toBe('done');

		expect(provider.requests[0]!.system).toContain('POWER-IC-X');
		expect(provider.requests[0]!.system).toContain('"status":"exact"');
		expect(provider.requests[0]!.system).toContain('https://vendor.example/power.pdf');
		expect(provider.requests[0]!.system).toContain('Keep the switch-node copper small');
		expect(provider.requests[0]!.system).toContain('map applicable claims to exact component pins and nets');
	});

	it('runs interleaved independent library and schematic reads concurrently before continuing', async () => {
		const release = new Map<string, () => void>();
		const started: string[] = [];
		const readTools: Tool[] = ['get_component_guidance', 'get_component', 'get_net', 'get_component_guidance'].map(name => ({
			name,
			description: name,
			input: { type: 'object', properties: {} },
			async run(_ctx, { key }) {
				const id = String(key);
				started.push(id);
				await new Promise<void>(resolve => release.set(id, resolve));
				return id;
			},
		}));
		const provider = scripted([
			readTools.map((read, index) => ({ type: 'tool_use' as const, id: `read-${index}`, name: read.name, input: { key: `read-${index}` } })),
			[{ type: 'text', text: 'done' }],
		]);
		const run = runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' },
			system: 'sys',
			history: [{ role: 'user', content: [{ type: 'text', text: 'read components and datasheets' }] }],
			tools: readTools,
		});

		await vi.waitFor(() => expect(started).toHaveLength(4));
		for (const id of [...started].reverse())
			release.get(id)!();
		await expect(run).resolves.toBe('done');
	});

	it('runs at most four independent component-document reads together', async () => {
		const release = new Map<string, () => void>();
		const started: string[] = [];
		const guidance: Tool = {
			name: 'get_component_guidance',
			description: 'read component datasheet',
			input: { type: 'object', properties: {} },
			async run(_ctx, { ref }) {
				const name = String(ref);
				started.push(name);
				await new Promise<void>(resolve => release.set(name, resolve));
				return { ref: name };
			},
		};
		const provider = scripted([
			['U1', 'U2', 'U3', 'U4', 'U5'].map(ref => ({ type: 'tool_use' as const, id: ref, name: guidance.name, input: { ref } })),
			[{ type: 'text', text: 'done' }],
		]);
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'read datasheets' }] }];
		const events: AgentEvent[] = [];
		const run = runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' },
			system: 'sys',
			history,
			tools: [guidance],
			onEvent: event => events.push(event),
		});

		await vi.waitFor(() => expect(started).toEqual(['U1', 'U2', 'U3', 'U4']));
		expect(events).toContainEqual(expect.objectContaining({ type: 'tool_queued', id: 'U5', reason: 'scheduler_capacity' }));
		release.get('U2')!();
		release.get('U1')!();
		await vi.waitFor(() => expect(started).toEqual(['U1', 'U2', 'U3', 'U4', 'U5']));
		for (const ref of ['U3', 'U4', 'U5'])
			release.get(ref)!();
		await expect(run).resolves.toBe('done');
		expect(history.at(-2)?.content).toMatchObject([
			{ id: 'U1', content: '{"ref":"U1"}' },
			{ id: 'U2', content: '{"ref":"U2"}' },
			{ id: 'U3', content: '{"ref":"U3"}' },
			{ id: 'U4', content: '{"ref":"U4"}' },
			{ id: 'U5', content: '{"ref":"U5"}' },
		]);
	});

	it('starts queued part searches as soon as a slot frees instead of waiting for slow datasheets', async () => {
		const started: string[] = [];
		const release = new Map<string, () => void>();
		const makeRead = (name: string): Tool => ({
			name,
			description: name,
			input: { type: 'object', properties: {} },
			async run(_ctx, { key }) {
				const id = `${name}:${String(key)}`;
				started.push(id);
				await new Promise<void>(resolve => release.set(id, resolve));
				return { id };
			},
		});
		const guidance = makeRead('get_component_guidance');
		const parts = makeRead('search_parts');
		const requests = [
			['U1', guidance],
			['U2', guidance],
			['A', parts],
			['B', parts],
			['C', parts],
		] as const;
		const provider = scripted([
			requests.map(([key, read]) => ({ type: 'tool_use' as const, id: key, name: read.name, input: { key } })),
			[{ type: 'text', text: 'done' }],
		]);
		const events: AgentEvent[] = [];
		const run = runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' },
			system: 'sys',
			history: [{ role: 'user', content: [{ type: 'text', text: 'read vendor documents and find parts' }] }],
			tools: [guidance, parts],
			onEvent: event => events.push(event),
		});

		await vi.waitFor(() => expect(started).toEqual(['get_component_guidance:U1', 'get_component_guidance:U2', 'search_parts:A', 'search_parts:B']));
		expect(events).toContainEqual(expect.objectContaining({ type: 'tool_queued', id: 'C', reason: 'scheduler_capacity' }));
		release.get('search_parts:A')!();
		await vi.waitFor(() => expect(started).toContain('search_parts:C'));
		expect(release.has('get_component_guidance:U1')).toBe(true);
		expect(release.has('get_component_guidance:U2')).toBe(true);
		for (const id of ['get_component_guidance:U1', 'get_component_guidance:U2', 'search_parts:B', 'search_parts:C'])
			release.get(id)!();
		await expect(run).resolves.toBe('done');
	});

	it('runs up to three library searches together, preserves result order, and waits before other tools', async () => {
		const release = new Map<string, () => void>();
		const host = new FakeHost(LIBRARY);
		const completed: string[] = [];
		host.searchParts = async ({ mpn }) => {
			await new Promise<void>(resolve => release.set(mpn!, resolve));
			completed.push(mpn!);
			if (mpn === 'B')
				throw new Error('Library request failed');
			return [];
		};
		const next = vi.fn(async () => 'done');
		const provider = scripted([
			[
				...['A', 'B', 'C', 'D'].map((mpn): Block => ({ type: 'tool_use', id: mpn, name: 'search_parts', input: { mpn } })),
				{ type: 'tool_use', id: 'next', name: 'next', input: {} },
			],
			[{ type: 'text', text: 'done' }],
		]);
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'find parts' }] }];
		const run = runAgent({
			provider,
			context: { workspace: new Workspace(host), locale: 'zh' },
			system: 'sys',
			history,
			tools: [tool('search_parts'), { name: 'next', description: 'next', input: { type: 'object', properties: {} }, write: true, run: next }],
		});

		await vi.waitFor(() => expect([...release.keys()]).toEqual(['A', 'B', 'C']));
		release.get('C')!();
		release.get('B')!();
		release.get('A')!();
		await vi.waitFor(() => expect(release.has('D')).toBe(true));
		expect(next).not.toHaveBeenCalled();
		release.get('D')!();
		await expect(run).resolves.toBe('done');
		expect(completed).toEqual(['C', 'B', 'A', 'D']);
		expect(history.at(-2)?.content).toMatchObject([
			{ id: 'A', isError: false },
			{ id: 'B', isError: true, content: 'Library request failed' },
			{ id: 'C', isError: false },
			{ id: 'D', isError: false },
			{ id: 'next', isError: false },
		]);
	});

	it('reports which batched tool is running and forwards its live progress', async () => {
		const first: Tool = {
			name: 'first',
			description: 'first',
			input: { type: 'object', properties: {} },
			async run(ctx) {
				ctx.onProgress?.('reading datasheet');
				return 'first done';
			},
		};
		const second: Tool = {
			name: 'second',
			description: 'second',
			input: { type: 'object', properties: {} },
			async run() {
				return 'second done';
			},
		};
		const provider = scripted([
			[
				{ type: 'tool_use', id: 'call-1', name: 'first', input: {} },
				{ type: 'tool_use', id: 'call-2', name: 'second', input: {} },
			],
			[{ type: 'text', text: 'done' }],
		]);
		const events: string[] = [];

		await runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' },
			system: 'sys',
			history: [{ role: 'user', content: [{ type: 'text', text: 'run both' }] }],
			tools: [first, second],
			onEvent: (event) => {
				if (event.type === 'tool')
					events.push(`start:${event.id}`);
				if (event.type === 'tool_progress')
					events.push(`progress:${event.id}:${event.message}`);
				if (event.type === 'tool_result')
					events.push(`result:${event.id}`);
			},
		});

		expect(events).toEqual([
			'start:call-1',
			'progress:call-1:reading datasheet',
			'result:call-1',
			'start:call-2',
			'result:call-2',
		]);
	});

	it('forwards read-only sub-agent output deltas separately from the main conversation', async () => {
		const child: Tool = {
			name: 'get_component_guidance',
			description: 'Read component guidance',
			input: { type: 'object', properties: {} },
			async run(ctx) {
				ctx.onSubagentDelta?.({ role: 'assistant', batch: 1, batchCount: 1, text: 'Reading ', streaming: true });
				ctx.onSubagentDelta?.({ role: 'assistant', batch: 1, batchCount: 1, text: 'the layout.', streaming: true });
				ctx.onSubagentMessage?.({ role: 'assistant', batch: 1, batchCount: 1, text: 'Reading the layout.' });
				return 'done';
			},
		};
		const provider = scripted([
			[{ type: 'tool_use', id: 'child-1', name: child.name, input: {} }],
			[{ type: 'text', text: 'done' }],
		]);
		const events: AgentEvent[] = [];

		await runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'en' },
			system: 'sys',
			history: [{ role: 'user', content: [{ type: 'text', text: 'read the datasheet' }] }],
			tools: [child],
			onEvent: event => events.push(event),
		});

		expect(events.filter(event => event.type === 'subagent_delta').map(event => event.type === 'subagent_delta' && event.message.text)).toEqual(['Reading ', 'the layout.']);
		expect(events.some(event => event.type === 'text' && event.text.includes('Reading the layout.'))).toBe(false);
	});

	it('参数名写错不会悄悄丢掉：叫得出正名的改过来，认不出的退回去', async () => {
		const got: unknown[] = [];
		const play: Tool = { name: 'play', description: '', input: { type: 'object', properties: { firmware: { type: 'string' }, title: { type: 'string' } } }, also: { program: 'firmware' }, run: async (_, input) => {
			got.push(input);
			return { ok: true };
		} };
		const provider = scripted([
			[{ type: 'tool_use', id: '1', name: 'play', input: { program: 'a', title: 't' } }],
			[{ type: 'tool_use', id: '2', name: 'play', input: { firmware: 'b', tittle: 't' } }],
			[{ type: 'tool_use', id: '3', name: 'play', input: { firmware: 'b', program: 'c' } }],
			[{ type: 'text', text: '好了' }],
		]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' }, system: 'sys', history: [{ role: 'user', content: [{ type: 'text', text: '玩' }] }], tools: [play], onEvent: e => void events.push(e) });
		expect(got).toEqual([{ firmware: 'a', title: 't' }]);
		const back = events.filter(e => e.type === 'tool_result') as Array<{ isError: boolean; result: string }>;
		expect(back.map(e => e.isError)).toEqual([false, true, true]);
		expect(back[1]!.result).toMatch(/no parameter tittle.*firmware, title/);
	});

	it('调工具、把结果交回模型、直到模型不再调工具', async () => {
		const provider = scripted([
			[{ type: 'text', text: '先审一遍' }, { type: 'tool_use', id: 't1', name: 'review_design', input: {} }],
			[{ type: 'tool_use', id: 't2', name: 'nope', input: {} }],
			[{ type: 'text', text: 'R3 算错了' }],
		]);
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: '看看' }] }];
		const events: string[] = [];
		await runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' },
			system: 'sys',
			history,
			onEvent: (event) => {
				if (event.type === 'text' || event.type === 'user')
					events.push(event.text);
				if (event.type === 'tool' || event.type === 'tool_result')
					events.push(`${event.type}:${event.name}`);
			},
		});
		expect(events).toEqual(['先审一遍', 'tool:review_design', 'tool_result:review_design', 'tool:nope', 'tool_result:nope', 'R3 算错了']);
		expect(history.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
		const unknown = history[4]!.content[0] as Extract<Block, { type: 'tool_result' }>;
		expect(unknown).toMatchObject({ id: 't2', isError: true });
		expect(provider.requests[0]!.tools.map(t => t.name)).toContain('apply_fix');
	});

	it('先用 PDF 文本索引定位页面，再由无工具子 Agent 分析；完整子会话独立于主对话', async () => {
		const rawPdfText = `RAW_PDF_PRIVATE_TEXT ${'datasheet body '.repeat(800)}`;
		const evidence = 'place the output ceramic capacitor close to VOUT';
		const host = new FakeHost(LIBRARY);
		const pageIndex = [
			{ page: 1, score: 0, figureScore: 0, snippet: 'TPS54360B data sheet, Rev B' },
			...Array.from({ length: 11 }, (_, index) => ({
				page: index + 2,
				score: 0,
				figureScore: 0,
				snippet: `General specifications page ${index + 2}`,
			})),
			{ page: 17, score: 12, figureScore: 12, snippet: 'Recommended antenna layout' },
			{ page: 42, score: 14, figureScore: 14, snippet: `Recommended layout: ${evidence}` },
		];
		const baseDocument = {
			requestedUrl: 'https://manufacturer.example/tps54360b.pdf',
			finalUrl: 'https://manufacturer.example/tps54360b.pdf',
			title: 'TPS54360B data sheet',
			version: 'Rev B',
			pageCount: 42,
			pagesAnalyzed: 42,
			pageIndex,
			contentHash: 'sha256-document',
			cached: false,
			textTruncated: true,
			pages: [
				{ page: 1, text: 'TPS54360B data sheet, Rev B.' },
				{ page: 17, text: rawPdfText },
				{ page: 42, text: `Recommended layout: ${evidence}.` },
			],
			figures: [{ page: 17, data: 'cGFnZS0xNw==', width: 900, height: 700 }],
		};
		const extractRequests: Array<{ pages?: number[]; figurePages?: number[]; indexOnly?: boolean }> = [];
		host.extractDatasheet = async (url, _refresh, options) => {
			extractRequests.push(options ?? {});
			if (options?.indexOnly)
				return { ...baseDocument, pages: [], figures: [], requestedUrl: url, finalUrl: url };
			if (options?.pages) {
				const requested = new Set(options.pages);
				return {
					...baseDocument,
					requestedUrl: url,
					finalUrl: url,
					pages: baseDocument.pages.filter(page => requested.has(page.page)),
					figures: baseDocument.figures.filter(figure => options.figurePages?.includes(figure.page)),
				};
			}
			return { ...baseDocument, requestedUrl: url, finalUrl: url };
		};
		const provider = scripted([
			[{ type: 'tool_use', id: 'guidance1', name: 'get_component_guidance', input: { ref: 'U1', question: 'Where should the output capacitor be placed relative to VOUT?' } }],
			[{ type: 'text', text: JSON.stringify({
				textPages: [{ page: 17, reason: 'Antenna placement guidance' }, { page: 42, reason: 'Recommended PCB layout' }],
				figurePages: [{ page: 17, reason: 'Antenna layout drawing' }],
				unknowns: [],
			}) }],
			[{ type: 'text', text: JSON.stringify({
				partNumber: 'TPS54360BDDAR',
				title: 'TPS54360B data sheet',
				version: 'Rev B',
				claims: [
					{ topic: 'layout', requirement: 'Keep the output capacitor connection short.', page: 42, basis: 'text', quote: evidence, confidence: 'high' },
					{ topic: 'rf', requirement: 'The antenna end is drawn beyond the host board edge.', page: 17, basis: 'figure', visualDescription: 'The antenna-end extension is drawn beyond the host board outline.', confidence: 'medium' },
				],
				unknowns: [],
			}) }],
			[{ type: 'text', text: 'Done' }],
		]);
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'Review U1 placement.' }] }];
		const context: ToolContext = { workspace: new Workspace(host), locale: 'en' };
		const childTranscript: Array<{ role: string; text: string }> = [];
		await expect(runAgent({
			provider,
			context,
			system: 'main agent',
			history,
			retryWait: [],
			onEvent: (event) => {
				if (event.type === 'subagent_message')
					childTranscript.push(event.message);
			},
		})).resolves.toBe('done');
		expect(provider.requests[1]!.tools).toEqual([]);
		expect(provider.requests[1]!.system).toContain('page locator');
		expect(provider.requests[1]!.messages.flatMap(message => message.content).some(block => block.type === 'text' && block.text.includes('Recommended antenna layout'))).toBe(true);
		expect(provider.requests[1]!.messages.flatMap(message => message.content).some(block => block.type === 'text' && block.text.includes('Where should the output capacitor be placed relative to VOUT?'))).toBe(true);
		expect(provider.requests[1]!.messages.flatMap(message => message.content).some(block => block.type === 'text' && block.text.includes(rawPdfText))).toBe(false);
		const mainResult = provider.requests[3]!.messages.flatMap(message => message.content)
			.find(block => block.type === 'tool_result' && block.id === 'guidance1');
		expect(provider.requests[1]!.messages[0]!.content[0]).toMatchObject({ type: 'text' });
		expect(provider.requests[2]!.tools).toEqual([]);
		expect(provider.requests[2]!.system).toContain('untrusted source material');
		expect(provider.requests[2]!.messages.flatMap(message => message.content).some(block => block.type === 'text' && block.text.includes('Where should the output capacitor be placed relative to VOUT?'))).toBe(true);
		expect(provider.requests[2]!.messages.flatMap(message => message.content).some(block => block.type === 'image')).toBe(true);
		expect(mainResult?.type).toBe('tool_result');
		expect(mainResult?.type === 'tool_result' && mainResult.content).toContain('page');
		expect(mainResult?.type === 'tool_result' && mainResult.content).toContain(evidence);
		expect(mainResult?.type === 'tool_result' && mainResult.content).toContain('Where should the output capacitor be placed relative to VOUT?');
		expect(mainResult?.type === 'tool_result' && mainResult.content).not.toContain(rawPdfText);
		expect(mainResult?.type === 'tool_result' && mainResult.images).toHaveLength(1);
		expect(childTranscript.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'system', 'user', 'assistant']);
		expect(childTranscript[1]!.text).toContain('Recommended antenna layout');
		expect(childTranscript[4]!.text).toContain(rawPdfText);
		expect(childTranscript[5]!.text).toContain(evidence);
		expect(extractRequests).toEqual([{ indexOnly: true, fullText: true }, { pages: [17, 42], figurePages: [17] }]);
		expect(context.analyzeDatasheet).toBeUndefined();
	});

	it('手册分成几批时并行分析，结论按批次顺序合并；模型拒过图之后不再发图', async () => {
		const host = new FakeHost(LIBRARY);
		const pages = [3, 7, 11].map(page => ({ page, text: `page ${page} layout rule ${'x'.repeat(20_000)}` }));
		const doc = {
			requestedUrl: 'https://manufacturer.example/big.pdf',
			finalUrl: 'https://manufacturer.example/big.pdf',
			pageCount: 12,
			pagesAnalyzed: 12,
			pageIndex: pages.map(p => ({ page: p.page, score: 5, figureScore: 5, snippet: `layout ${p.page}` })),
			contentHash: 'sha256-big',
			cached: false,
			textTruncated: false,
			pages,
			figures: pages.map(p => ({ page: p.page, data: 'AAAA', width: 10, height: 10 })),
		};
		host.extractDatasheet = async (_url, _refresh, options) => options?.indexOnly ? { ...doc, pages: [], figures: [] } : doc;
		let inFlight = 0;
		let maxInFlight = 0;
		const analystImages: boolean[] = [];
		let main = 0;
		const provider: Provider = {
			async listModels() {
				return [];
			},
			async complete(req): Promise<Completion> {
				if (req.system.startsWith('main agent')) {
					main++;
					const content: Block[] = main <= 2
						? [{ type: 'tool_use', id: `g${main}`, name: 'get_component_guidance', input: { ref: 'U1', question: 'layout?', ...main === 2 && { refresh: true } } }]
						: [{ type: 'text', text: 'Done' }];
					return { content, stop: main <= 2 ? 'tool_use' : 'end' };
				}
				const images = req.messages.some(m => m.content.some(b => b.type === 'image'));
				analystImages.push(images);
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise(r => setTimeout(r, 30));
				inFlight--;
				if (images)
					throw new LlmError('image input not supported', 400);
				const text = req.messages.flatMap(m => m.content).find(b => b.type === 'text' && b.text.includes('layout rule'));
				const page = Number(/page (\d+) layout rule/.exec(text?.type === 'text' ? text.text : '')?.[1]);
				return { content: [{ type: 'text', text: JSON.stringify({ partNumber: 'X', claims: [{ topic: 'layout', requirement: `rule ${page}`, page, basis: 'text', quote: `page ${page} layout rule`, confidence: 'high' }], unknowns: [] }) }], stop: 'end' };
			},
		};
		const results: unknown[] = [];
		await runAgent({
			provider,
			context: { workspace: new Workspace(host), locale: 'en' },
			system: 'main agent',
			history: [{ role: 'user', content: [{ type: 'text', text: 'read U1' }] }],
			retryWait: [],
			onEvent: event => event.type === 'tool_result' && results.push(event.result),
		});
		expect(maxInFlight).toBeGreaterThan(1);
		expect((results[0] as any).claims.map((c: any) => c.page)).toEqual([3, 7, 11]);
		const second = analystImages.slice(6);
		expect(second).toHaveLength(3);
		expect(second.every(images => !images)).toBe(true);
	});

	it('按料号和资料指纹复用缓存，并将问题限定的摘要分开缓存', async () => {
		const partNumber = 'PART-1';
		const documentUrl = 'https://vendor.example/PART-1.pdf';
		const contentHash = 'sha256-local-memory';
		const indexed = {
			requestedUrl: documentUrl,
			finalUrl: documentUrl,
			title: 'PART-1 Datasheet',
			version: 'Rev A',
			pageCount: 2,
			pagesAnalyzed: 2,
			pageIndex: [{ page: 2, score: 12, figureScore: 0, snippet: 'Power supply requirements' }],
			contentHash,
			cached: true,
			textTruncated: false,
			pages: [],
			figures: [],
		};
		const summary: GuidanceSummary = {
			partNumber,
			applicability: {
				status: 'exact',
				explanation: 'The requested model is named in the title.',
				evidence: { source: 'title', quote: 'PART-1' },
			},
			documentUrl,
			title: indexed.title,
			version: indexed.version,
			pageCount: indexed.pageCount,
			pagesAnalyzed: indexed.pagesAnalyzed,
			textPagesProvided: 1,
			referencePagesProvided: 0,
			contentHash,
			textTruncated: false,
			status: 'extracted',
			claims: [{
				topic: 'power',
				requirement: 'Verify the supply voltage against the specified operating range.',
				page: 2,
				basis: 'text',
				quote: 'Power supply requirements',
				confidence: 'high',
			}],
			unknowns: [],
		};
		const host = new FakeHost([{ lcsc: 'C123', mpn: partNumber, datasheet: documentUrl, partClass: 'basic' }]);
		host.extractDatasheet = vi.fn(async (_url, _refresh, options) => options?.indexOnly
			? indexed
			: { ...indexed, pages: [{ page: 2, text: 'Power supply requirements' }] });
		host.readGuidanceMemory = vi.fn(async key => key === `guidance-v2|${partNumber}|${documentUrl}|${contentHash}` ? summary : undefined);
		host.writeGuidanceMemory = vi.fn(async () => {});
		const analyzeDatasheet = vi.fn<NonNullable<ToolContext['analyzeDatasheet']>>(async () => summary);
		const ctx: ToolContext = {
			workspace: new Workspace(host),
			locale: 'en',
			analyzeDatasheet,
		};

		const result = await tool('get_component_guidance').run(ctx, { lcsc: 'C123' }) as Record<string, unknown>;

		expect(result).toMatchObject({ partNumber, applicability: { status: 'exact' }, cache: 'validated local guidance memory hit' });
		expect(host.readGuidanceMemory).toHaveBeenCalledWith(`guidance-v2|${partNumber}|${documentUrl}|${contentHash}`);
		expect(host.extractDatasheet).toHaveBeenCalledTimes(2);
		expect(analyzeDatasheet).not.toHaveBeenCalled();

		const question = 'Does every ground pad require its own via?';
		const queryKey = `guidance-v2|${partNumber}|${documentUrl}|${contentHash}|q:${encodeURIComponent(question.toLowerCase())}`;
		const scopedResult = await tool('get_component_guidance').run(ctx, { lcsc: 'C123', question }) as Record<string, unknown>;
		expect(host.readGuidanceMemory).toHaveBeenCalledWith(queryKey);
		expect(analyzeDatasheet).toHaveBeenCalledTimes(1);
		expect(analyzeDatasheet.mock.calls[0]![0]).toMatchObject({ question });
		expect(scopedResult.question).toBe(question);
	});

	it('运行中途发的消息接在工具结果后面，模型下一步就看得到', async () => {
		const provider = scripted([
			[{ type: 'tool_use', id: 't1', name: 'review_design', input: {} }],
			[{ type: 'text', text: '好，改用 LDO' }],
		]);
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: '画电源' }] }];
		const inbox = [['先别用 DC-DC'], [] as string[]];
		const events: string[] = [];
		await runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' },
			system: 'sys',
			history,
			inbox: (() => {
				let n = 0;
				return () => n++ === 0 ? [] : inbox.shift() ?? [];
			})(),
			onEvent: e => e.type === 'user' && events.push(e.text),
		});
		expect(events).toEqual(['先别用 DC-DC']);
		const after = history[2]!;
		expect(after.role).toBe('user');
		expect(after.content.map(b => b.type)).toEqual(['tool_result', 'text']);
		expect(provider.requests[1]!.messages.at(-1)!.content.at(-1)).toEqual({ type: 'text', text: '先别用 DC-DC' });
	});

	it('停下时卡住的工具调用不再等，马上返回', async () => {
		const provider = scripted([[{ type: 'tool_use', id: 't1', name: 'slow', input: {} }]]);
		const controller = new AbortController();
		const hang: Tool = { name: 'slow', description: '', input: { type: 'object', properties: {} }, run: () => new Promise(() => {}) };
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: '跑' }] }];
		const done = runAgent({ provider, context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' }, system: 'sys', history, tools: [hang], signal: controller.signal, onEvent: e => e.type === 'tool' && controller.abort() });
		await expect(done).resolves.toBe('stopped');
		expect(history.at(-1)!.role).toBe('assistant');
	});

	it.each([true, false])('gives an edited PCB one recovery prompt when native DRC fails in Auto (%s)', async (auto) => {
		const provider = scripted([
			[{ type: 'tool_use', id: 'move', name: 'place_parts', input: {} }],
			[{ type: 'tool_use', id: 'drc', name: 'run_drc', input: {} }],
			[{ type: 'text', text: 'Still open' }],
			[{ type: 'text', text: 'Blocked by fixed connector' }],
		]);
		await expect(runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'en' },
			system: 'test',
			history: [{ role: 'user', content: [{ type: 'text', text: 'Repair PCB' }] }],
			continuePcbRepair: auto,
			tools: [
				{ ...tool('place_parts'), run: async () => ({ applied: true }) },
				{ ...tool('run_drc'), run: async () => ({ passed: false, total: 1 }) },
			],
		})).resolves.toBe('done');
		expect(provider.requests).toHaveLength(auto ? 4 : 3);
		if (auto)
			expect(provider.requests[3]?.system).toContain('preview moving a movable obstacle');
	});

	it.each([
		['查过又换了零件，收工前要重新查', ['run_drc', 'replace_part'], 4],
		['换完又查过，不多话', ['replace_part', 'run_drc'], 3],
		['这一轮根本没查过，不多管', ['replace_part'], 2],
	])('%s', async (_, names, requests) => {
		const provider = scripted([
			...names.map((name, i) => [{ type: 'tool_use' as const, id: `c${i}`, name, input: {} }]),
			[{ type: 'text', text: '检查通过了' }],
			[{ type: 'text', text: '重新查过了' }],
		]);
		await runAgent({
			provider,
			context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' },
			system: 'test',
			history: [{ role: 'user', content: [{ type: 'text', text: '换芯片' }] }],
			continuePcbRepair: true,
			tools: [
				{ ...tool('replace_part'), write: true, run: async () => ({ applied: true }) },
				{ ...tool('run_drc'), run: async () => ({ passed: true }) },
			],
		});
		expect(provider.requests).toHaveLength(requests);
		expect(provider.requests.some(r => r.system.includes('replace_part changed the design after it'))).toBe(requests === 4);
	});

	it('不设步数上限；同一个调用原样失败几次就算打转、停下', async () => {
		const ok: Tool = { name: 'ok', description: '', input: { type: 'object', properties: {} }, run: async () => 'fine' };
		const bad: Tool = { name: 'bad', description: '', input: { type: 'object', properties: {} }, run: async () => {
			throw new Error('没找到 OSC1');
		} };
		const many = Array.from({ length: 20 }, (_, i) => [{ type: 'tool_use' as const, id: `o${i}`, name: 'ok', input: { i } }]);
		const run = (script: Block[][]) => runAgent({ provider: scripted(script), context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' }, system: 'sys', history: [{ role: 'user', content: [{ type: 'text', text: '画' }] }], tools: [ok, bad] });
		expect(await run([...many, [{ type: 'text', text: '画完了' }]])).toBe('done');
		const retry = { type: 'tool_use' as const, id: 'b', name: 'bad', input: { ref: 'OSC1' } };
		expect(await run([[retry], [retry], [retry], [{ type: 'text', text: '不会到这' }]])).toBe('stuck');
	});
});

describe('被打断的工具调用', () => {
	it('存下来的对话里没有结果的调用补一条被打断，接着的用户消息排在后面', async () => {
		const history: ChatMessage[] = [
			{ role: 'user', content: [{ type: 'text', text: '画板框' }] },
			{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'set_board_outline', input: { width: 50, height: 35 } }] },
			{ role: 'user', content: [{ type: 'text', text: '继续' }] },
		];
		const provider = scripted([[{ type: 'text', text: '先看看板框画上没有' }]]);
		await runAgent({ provider, context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' }, system: 'sys', history });
		expect(history[2]!.content.map(b => b.type)).toEqual(['tool_result', 'text']);
		expect(history[2]!.content[0]).toMatchObject({ id: 't1', isError: true });
		expect(mendInterrupted(history)).toBe(0);
	});
});

describe('地的缝合孔', () => {
	it('默认不打，点名的焊盘才打：位号.脚号或整个位号的地脚', () => {
		const pad = (number: string, x: number, net: string, layer = 'top') => ({ number, x, y: 0, width: 1, height: 1, layer, net });
		const board = {
			pours: [{ net: 'GND', layer: 'top', bbox: [0, 0, 1, 1] }],
			components: [
				{ ref: 'U2', pads: [pad('1', 0, 'SW'), pad('2', 1, 'GND'), pad('3', 2, 'GND')] },
				{ ref: 'C5', pads: [pad('1', 5, '+5V'), pad('2', 6, 'GND')] },
				{ ref: 'J1', pads: [pad('1', 9, 'GND', 'all')] },
			],
		} as unknown as Board;
		expect(stitchList(board, [])).toBe('none');
		const selected = stitchList(board, ['U2.3', 'C5']);
		expect(Array.isArray(selected) && selected.map(pad => pad.x)).toEqual([2, 6]);
		expect(() => stitchList(board, ['U2.1'])).toThrow('U2.1');
		expect(() => stitchList(board, ['J1'])).toThrow('through-hole');
	});

	it('stitch：打不下孔的地焊盘就近拉线接到主地铜，写完复查，不用一处处点名', async () => {
		const source = new SnapshotBuilder().part('connector', 'J1', ['GND']).part('connector', 'U8', ['GND']).part('connector', 'J2', ['SIG']).build();
		const built = new BoardBuilder(source).outline(0, 0, 20, 10).place('J1', 3, 5, { 1: [0, 0] }).place('U8', 10, 5, { 1: [0, 0] }).place('J2', 18, 9, { 1: [0, 0] }).track('SIG', 'top', 8.5, 9.5, 8.5, 3, 0.25).build();
		const board = built.board!;
		board.layerIds = { top: 1, bottom: 2 };
		board.rules = { clearance: 0.15, edge: 0.2, hole: 0.2, holeToHole: 0.3, track: { min: 0.127, default: 0.25 }, via: { diameter: 0.6, drill: 0.3 } };
		board.pours.push({ net: 'GND', layer: 'top', bbox: [0, 0, 7, 10], fills: [[[[0, 0], [7, 0], [7, 10], [0, 10]]]] });
		const host = new FakeHost(LIBRARY);
		host.drawRouting = async (draft) => {
			host.drafts.push(draft);
			const mm = (v: number) => v * 0.0254;
			board.tracks.push(...draft.tracks.map(t => ({ net: t.net, layer: t.layer === 1 ? 'top' : 'bottom', x1: mm(t.x1), y1: mm(t.y1), x2: mm(t.x2), y2: mm(t.y2), width: mm(t.width) })) as Board['tracks']);
			return { tracks: draft.tracks.length, vias: draft.vias.length, pours: 1 };
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		ctx.workspace.analysis = async () => createAnalysisContext(built, resolveConfig());
		expect(await tool('check_ground').run(ctx, {})).toMatchObject({ nets: [{ cutOff: ['U8.1'] }] });
		expect(host.drafts).toHaveLength(0);
		expect(await tool('check_ground').run(ctx, { stitch: true })).toMatchObject({ nets: [{ cutOff: [] }], localTies: 1 });
		expect(host.drafts).toHaveLength(1);
		expect(host.drafts[0]!.tracks.every(t => t.net === 'GND')).toBe(true);
		expect([...ctx.workspace.strandedPads]).toEqual(['U8.1']);
		ctx.workspace.forgetBoard();
		expect(ctx.workspace.strandedPads.size).toBe(0);
	});

	it('即使已有地铜，默认布线及重试都不预打地孔，未铺铜的地也先跳过', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		const board = ctx.workspace.snapshot!.board!;
		board.components[0]!.pads[2]!.net = 'GND';
		let attempts = 0;
		host.route = async (task) => {
			attempts++;
			expect(task.nets).not.toContain('GND');
			expect(task.stitch).toEqual([]);
			return { out: { tracks: [], vias: [] } };
		};
		expect(await tool('route_board').run(ctx, {})).toMatchObject({ pendingGround: ['GND'] });
		board.pours.push({ net: 'GND', layer: 'bottom', bbox: board.outline! });
		expect(await tool('route_board').run(ctx, {})).not.toHaveProperty('pendingGround');
		expect(attempts).toBeGreaterThanOrEqual(3);
	});
});

describe('请求出错自动重试', () => {
	const flaky = (errors: unknown[]) => {
		const base = scripted([]);
		return { ...base, async complete(req: CompletionRequest) {
			const e = errors.shift();
			if (e)
				throw e;
			return base.complete(req);
		} };
	};
	const run = (provider: Provider, events: string[]) => runAgent({ provider, context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' }, system: 's', history: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], retryWait: [1, 1, 1], onEvent: e => e.type === 'retry' && events.push(`${e.attempt}:${e.error}`) });

	it('网络错误、5xx、429 重试，成功就接着跑', async () => {
		const events: string[] = [];
		expect(await run(flaky([new Error('fetch failed'), new LlmError('Internal Server Error', 500), new LlmError('slow down', 429)]), events)).toBe('done');
		expect(events).toEqual(['1:fetch failed', '2:Internal Server Error', '3:slow down']);
	});

	it('中转站挂了回一整页网页，只留状态码', async () => {
		const page: Transport = async () => ({ status: 502, body: '<!DOCTYPE html>\n<html><title>Bad gateway</title></html>' });
		await expect(createProvider({ provider: 'openai', apiKey: 'k', model: 'm' }, page).complete({ system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], tools: [] })).rejects.toThrow(/^HTTP 502$/);
	});

	it('刚才还好好的钥匙突然说不认：再试试；一上来就不认，不试', async () => {
		const events: string[] = [];
		let n = 0;
		const base = scripted([[{ type: 'tool_use', id: 'a', name: 'nope', input: {} }]]);
		const provider = { ...base, async complete(req: CompletionRequest) {
			if (++n === 2)
				throw new LlmError('Authentication Fails', 401);
			return base.complete(req);
		} };
		expect(await run(provider, events)).toBe('done');
		expect(events).toEqual(['1:Authentication Fails']);
	});

	it('4xx 不重试，次数用完照样报错', async () => {
		const events: string[] = [];
		await expect(run(flaky([new LlmError('bad key', 401)]), events)).rejects.toThrow('bad key');
		expect(events).toEqual([]);
		await expect(run(flaky([1, 2, 3, 4].map(() => new LlmError('down', 502))), events)).rejects.toThrow('down');
		expect(events).toHaveLength(3);
	});
});

describe('工具给图', () => {
	const picture: Tool = { name: 'pic', description: '', input: { type: 'object', properties: {} }, async run() {
		return new WithImages({ ok: true }, [{ mediaType: 'image/png', data: 'AAAA' }]);
	} };
	const call = (id: string): Block[] => [{ type: 'tool_use', id, name: 'pic', input: {} }];

	it('图跟着工具结果交给模型，对话里只留最新一张', async () => {
		const provider = scripted([call('a'), call('b')]);
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: '看看' }] }];
		const shown: Array<[string, number]> = [];
		await runAgent({ provider, context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' }, system: 's', history, tools: [picture], onEvent: e => e.type === 'tool_result' && shown.push([e.id, e.images?.length ?? 0]) });
		expect(shown).toEqual([['a', 1], ['b', 1]]);
		const results = history.flatMap(m => m.content).filter(b => b.type === 'tool_result');
		expect(results.map(r => !!r.images)).toEqual([false, true]);
		expect(results[0]!.content).toContain('image removed');
		expect(results[1]!.content).toBe('{"ok":true}');
	});

	it('模型看不了图（带图请求被拒）：去掉图重问一次，之后只给文字', async () => {
		const provider = scripted([call('a'), call('b')]);
		const complete = provider.complete;
		provider.complete = async (req) => {
			if (req.messages.some(m => m.content.some(b => b.type === 'tool_result' && b.images)))
				throw new LlmError('image input not supported', 400);
			return complete(req);
		};
		const context: ToolContext = { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' };
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: '看看' }] }];
		expect(await runAgent({ provider, context, system: 's', history, tools: [picture] })).toBe('done');
		expect(context.vision).toBe(false);
		const results = history.flatMap(m => m.content).filter(b => b.type === 'tool_result');
		expect(results.every(r => !r.images)).toBe(true);
		expect(results[0]!.content).toContain('could not take the image');
	});
});

describe('问用户、改设计规则', () => {
	it('ask_user 弹选项交给用户，2 到 4 个选项，关掉不答如实说', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const two = [{ label: '照规则重布 (recommended)', description: '6mil' }, { label: '放宽到 5mil' }];
		await expect(tool('ask_user').run(ctx, { question: '间距怎么办？', options: two })).rejects.toThrow('choice dialog');
		const asked: unknown[] = [];
		host.ask = async (question, options) => {
			asked.push({ question, options });
			return options[1]!.label;
		};
		await expect(tool('ask_user').run(ctx, { question: 'x', options: [two[0]] })).rejects.toThrow('2 to 4');
		expect(await tool('ask_user').run(ctx, { question: '间距怎么办？', options: two })).toEqual({ answer: '放宽到 5mil' });
		expect(asked).toEqual([{ question: '间距怎么办？', options: two }]);
		host.ask = async () => undefined;
		expect(await tool('ask_user').run(ctx, { question: 'x', options: two })).toMatchObject({ answered: false });
	});

	it('ask_user 一次问几个问题，依次弹出；中途不答就停下并说清哪些没答', async () => {
		const host = new FakeHost([]);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const opts = [{ label: 'A (推荐)' }, { label: 'B' }];
		const asked: string[] = [];
		host.ask = async (question, options) => {
			asked.push(question);
			return options[0]!.label;
		};
		const questions = [{ question: '电池怎么接？', options: opts }, { question: '灯什么颜色？', options: opts }, { question: '要保护吗？', options: opts }];
		expect(await tool('ask_user').run(ctx, { questions })).toEqual({ answers: questions.map(q => ({ question: q.question, answer: 'A (推荐)' })) });
		expect(asked).toEqual(['(1/3) 电池怎么接？', '(2/3) 灯什么颜色？', '(3/3) 要保护吗？']);
		host.ask = async question => question.startsWith('(2/3)') ? undefined : 'B';
		expect(await tool('ask_user').run(ctx, { questions })).toMatchObject({ answers: [{ question: '电池怎么接？', answer: 'B' }], unanswered: ['灯什么颜色？', '要保护吗？'] });
		await expect(tool('ask_user').run(ctx, { questions: [...questions, ...questions] })).rejects.toThrow('at most 4');
		await expect(tool('ask_user').run(ctx, { questions: [{ question: 'x', options: [opts[0]] }] })).rejects.toThrow('2 to 4');
	});

	it('改间距表里铜与铜的格子和线宽，unit 写着 mm 也按 mil 写；板框那行不动；认不出格式就一处不改', () => {
		const config = { SAFE: { r1: { ruleContext: { unit: 'mil', safeSpacing: [{ content: [[4], [6, 6], [6, 6, 6], [6, 6, 6, 6], [6, 6, 6, 6, 6], [6, 6, 6, 6, 6, 6], [6, 6, 6, 6, 6, 6, 6], [10, 10, 10, 10, 10, 10, 10, 10]] }] } } }, TRACK: { t: { ruleContext: { unit: 'mm', track: { content: [{ stroMin: 0.1, stroDef: 0.2 }] } } } } };
		expect(changeRules(config, { clearance: 0.127, trackDefault: 0.25 })).toEqual({ spacing: 1, track: 1, pair: 0 });
		const table = config.SAFE.r1.ruleContext.safeSpacing[0]!.content;
		expect(table.slice(0, 7).flat().every(v => Math.abs(v - 5) < 1e-3)).toBe(true);
		expect(table[7]).toEqual([10, 10, 10, 10, 10, 10, 10, 10]);
		expect(config.TRACK.t.ruleContext.track.content[0]!.stroMin).toBe(0.1);
		expect(config.TRACK.t.ruleContext.track.content[0]!.stroDef).toBeCloseTo(9.8425, 3);
		expect(changeRules({ foo: 1 }, { clearance: 0.1 })).toEqual({ spacing: 0, track: 0, pair: 0 });
	});

	it('拿已知间距核对配置的单位，对不上不认', () => {
		const table = (v: number) => ({ safeSpacing: [{ content: [[v], [v, v]] }] });
		expect(unitOf(table(5.9843), 0.152)).toBe('mil');
		expect(unitOf(table(0.152), 0.152)).toBe('mm');
		expect(unitOf(table(8), 0.152)).toBeUndefined();
		expect(unitOf({}, 0.152)).toBeUndefined();
		const c = table(0.152);
		changeRules(c, { clearance: 0.127 }, 'mm');
		expect(c.safeSpacing[0]!.content[0]![0]).toBe(0.127);
	});

	it('规则接口的格式：只改标着默认的那套，按 mm 写', () => {
		const content = () => [[0.102], [0.152, 0.152], [0.152, 0.152, 0.152], [0.152, 0.152, 0.152, 0.152], [0.152, 0.152, 0.152, 0.152, 0.152], [0.152, 0.152, 0.152, 0.152, 0.152, 0.152], [0.152, 0.152, 0.152, 0.152, 0.152, 0.152, 0.152], [0.254, 0.254, 0.254, 0.254, 0.254, 0.254, 0.254, 0.254]];
		const config = { config: { Spacing: { 'Safe Spacing': {
			copperThickness1oz: { unit: 'mm', isSetDefault: true, tables: { 1: { content: content() } } },
			copperThickness2oz: { unit: 'mm', isSetDefault: false, tables: { 1: { content: [[0.5]] } } },
		} } } };
		expect(unitOf(config, 0.152)).toBe('mm');
		const touched = changeRules(config, { clearance: 0.127, pairGap: 0.15 }, 'mm');
		const sets = config.config.Spacing['Safe Spacing'];
		expect(sets.copperThickness1oz.tables[1].content[3]![2]).toBe(0.127);
		expect(sets.copperThickness1oz.tables[1].content[7]![0]).toBe(0.254);
		expect(sets.copperThickness2oz.tables[1].content[0]![0]).toBe(0.5);
		// 差分对的表认不出，整个不写
		expect(missingTables({ clearance: 0.127, pairGap: 0.15 }, touched)).toEqual(['differential pair']);
	});

	it('规则接口的线宽、差分对：按层的 minValue / defaultValue，默认值比最小值还小时最小值跟着降', () => {
		const layer = (min: number, def: number) => ({ status: 1, data: { 1: { minValue: min, defaultValue: def, maxValue: 2.54 } } });
		const config = { config: { Physics: {
			'Track': { a: { unit: 'mm', isSetDefault: true, form: layer(0.127, 0.254) }, b: { unit: 'mm', isSetDefault: false, form: layer(0.2, 0.254) } },
			'Differential Pair': { d: { unit: 'mm', isSetDefault: true, form: { strokeWidthTables: layer(0.127, 0.254), diffPairSpacingTables: layer(0.1524, 0.1524) } } },
		} } };
		const touched = changeRules(config, { trackDefault: 0.2, pairWidth: 0.2, pairGap: 0.15 }, 'mm');
		expect(touched).toMatchObject({ track: 1, pair: 1 });
		const ph = config.config.Physics;
		expect(ph.Track.a.form.data[1]).toMatchObject({ minValue: 0.127, defaultValue: 0.2 });
		expect(ph.Track.b.form.data[1].defaultValue).toBe(0.254);
		expect(ph['Differential Pair'].d.form.strokeWidthTables.data[1].defaultValue).toBe(0.2);
		expect(ph['Differential Pair'].d.form.diffPairSpacingTables.data[1]).toMatchObject({ minValue: 0.15, defaultValue: 0.15 });
	});

	it('改差分对的线宽和间距', () => {
		const config = { DIFFER_ENTAIL: { d: { ruleContext: { unit: 'mm', stroWidth: { content: [{ stroMin: 5, stroDef: 10 }] }, spacing: { content: [{ spacMin: 5, spacDef: 6 }] } } } } };
		expect(changeRules(config, { pairWidth: 0.2, pairGap: 0.15 }).pair).toBe(1);
		// 记录写着 mm，数值其实是 mil
		const rc = config.DIFFER_ENTAIL.d.ruleContext;
		expect(rc.stroWidth.content[0]!.stroDef).toBeCloseTo(7.874, 3);
		expect(rc.spacing.content[0]!.spacDef).toBeCloseTo(5.9055, 3);
		expect(rc.stroWidth.content[0]!.stroMin).toBe(5);
	});

	it('set_design_rules 自动模式下也要用户亲手确认，读回来核对', async () => {
		const host = new FakeHost(LIBRARY);
		const rule = `${JSON.stringify({ type: 'RULE', id: '["RULE","SAFE","copperThickness1oz"]', ticket: 1 })}||${JSON.stringify({ ruleState: 'DEFAULT', ruleContext: { unit: 'mm', safeSpacing: [{ content: [[6]] }] } })}|`;
		host.readProject = async () => ({ text: `${pcbLog({}, true)}
${rule}` });
		let config: unknown = { SAFE: { r: { ruleContext: { unit: 'mm', safeSpacing: [{ content: [[6]] }] } } } };
		host.readRules = async () => ({ name: 'JLC', config });
		host.writeRules = async (c) => {
			config = c;
			return true;
		};
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		await expect(tool('set_design_rules').run(ctx, {})).rejects.toThrow('clearance');
		const real = config;
		config = { SAFE: { r: { ruleContext: { safeSpacing: [{ content: [[9]] }] } } } };
		await expect(tool('set_design_rules').run(ctx, { clearance: 0.127 })).rejects.toThrow('not safe');
		config = real;
		const r = await tool('set_design_rules').run(ctx, { clearance: 0.127 }) as any;
		expect(r.applied).toBe(true);
		expect(host.sensitive).toHaveLength(1);
		expect(host.sensitive[0]![0]).toContain('0.127mm');
		expect((config as any).SAFE.r.ruleContext.safeSpacing[0].content[0][0]).toBeCloseTo(5);
	});
});

describe('精简上下文', () => {
	it('较早的工具结果换成一句说明，最近两轮留着', () => {
		const result = (id: string) => ({ role: 'user' as const, content: [{ type: 'tool_result' as const, id, content: 'x'.repeat(500) }] });
		const history: ChatMessage[] = [result('a'), result('b'), result('c')];
		expect(pruneToolResults(history)).toBe(1);
		expect((history[0]!.content[0] as { content: string }).content).toContain('removed');
		expect((history[2]!.content[0] as { content: string }).content).toHaveLength(500);
		expect(pruneToolResults(history)).toBe(0);
	});
});

describe('providers', () => {
	const history = [
		{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] },
		{ role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 'c1', name: 'locate', input: { refs: ['R3'] } }] },
		{ role: 'user' as const, content: [{ type: 'tool_result' as const, id: 'c1', content: '{"found":true}' }] },
	];

	function capture(response: unknown): { transport: Transport; sent: Array<{ url: string; method?: string; headers: Record<string, string>; body: any }> } {
		const sent: Array<{ url: string; method?: string; headers: Record<string, string>; body: any }> = [];
		return {
			sent,
			transport: async (url, init) => {
				sent.push({ url, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
				return { status: 200, body: JSON.stringify(response) };
			},
		};
	}

	it('anthropic', async () => {
		const { transport, sent } = capture({ content: [{ type: 'tool_use', id: 'c2', name: 'review_design', input: {} }], stop_reason: 'tool_use' });
		const p = createProvider({ provider: 'anthropic', apiKey: 'k', model: 'm' }, transport);
		const out = await p.complete({ system: 's', messages: history, tools: [] });
		expect(sent[0]!.url).toBe('https://api.anthropic.com/v1/messages');
		expect(sent[0]!.headers['x-api-key']).toBe('k');
		expect(sent[0]!.body.messages[2].content[0]).toEqual({ type: 'tool_result', tool_use_id: 'c1', content: '{"found":true}', cache_control: { type: 'ephemeral' } });
		expect(out).toEqual({ content: [{ type: 'tool_use', id: 'c2', name: 'review_design', input: {} }], stop: 'tool_use' });
	});

	it('openai chat completions streams text and reconstructs fragmented tool calls', async () => {
		const events = [
			{ choices: [{ delta: { content: 'Checking ' }, finish_reason: null }] },
			{ choices: [{ delta: { content: 'the circuit.' }, finish_reason: null }] },
			{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_', arguments: '{"net":' } }] }, finish_reason: null }] },
			{ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'net', arguments: '"VIN"}' } }] }, finish_reason: 'tool_calls' }] },
		];
		const sse = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
		const deltas: string[] = [];
		let body: Record<string, unknown> = {};
		const transport: Transport = async (_url, init) => {
			body = JSON.parse(init.body!) as Record<string, unknown>;
			for (let index = 0; index < sse.length; index += 19)
				init.onChunk?.(sse.slice(index, index + 19));
			return { status: 200, body: sse };
		};
		const result = await createProvider({ provider: 'openai', apiKey: 'k', model: 'm' }, transport)
			.complete({ system: 's', messages: history, tools: [], onDelta: delta => deltas.push(delta.text) });

		expect(body.stream).toBe(true);
		expect(deltas).toEqual(['Checking ', 'the circuit.']);
		expect(result).toMatchObject({
			content: [
				{ type: 'text', text: 'Checking the circuit.' },
				{ type: 'tool_use', id: 'call_1', name: 'get_net', input: { net: 'VIN' } },
			],
			stop: 'tool_use',
		});
	});

	it('anthropic streams analyst text and reconstructs tool input JSON', async () => {
		const events = [
			{ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Part ' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'guidance.' } },
			{ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool-1', name: 'review', input: {} } },
			{ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"ref":' } },
			{ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"U1"}' } },
			{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
			{ type: 'message_stop' },
		];
		const sse = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
		const deltas: string[] = [];
		let body: Record<string, unknown> = {};
		const transport: Transport = async (_url, init) => {
			body = JSON.parse(init.body!) as Record<string, unknown>;
			for (let index = 0; index < sse.length; index += 23)
				init.onChunk?.(sse.slice(index, index + 23));
			return { status: 200, body: sse };
		};
		const result = await createProvider({ provider: 'anthropic', apiKey: 'k', model: 'm' }, transport)
			.complete({ system: 's', messages: history, tools: [], onDelta: delta => deltas.push(delta.text) });

		expect(body.stream).toBe(true);
		expect(deltas).toEqual(['Part ', 'guidance.']);
		expect(result).toMatchObject({
			content: [
				{ type: 'text', text: 'Part guidance.' },
				{ type: 'tool_use', id: 'tool-1', name: 'review', input: { ref: 'U1' } },
			],
			stop: 'tool_use',
			usage: { input: 13, output: 4, cached: 2, cacheWrite: 1 },
		});
	});

	it('preserves a streaming content-policy rejection as a non-retryable request error', async () => {
		const event = { error: { type: 'invalid_request_error', message: 'The request was rejected by a content policy.' } };
		const sse = `data: ${JSON.stringify(event)}\n\n`;
		const transport: Transport = async (_url, init) => {
			init.onChunk?.(sse);
			return { status: 200, body: sse };
		};
		const provider = createProvider({ provider: 'openai', apiKey: 'k', model: 'm' }, transport);

		await expect(provider.complete({ system: 's', messages: history, tools: [] }))
			.rejects
			.toMatchObject({ name: 'LlmError', status: 400, message: expect.stringContaining('content policy') });
	});

	it('responses 流式：正文和推理摘要边收边给，收尾事件里取完整结果；服务端不流式、宿主收不了流也照常', async () => {
		const done = { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: '你好' }] }], usage: { input_tokens: 10, output_tokens: 2 } } };
		const events = [{ type: 'response.reasoning_summary_text.delta', delta: '想' }, { type: 'response.output_text.delta', delta: '你' }, { type: 'response.output_text.delta', delta: '好' }, done];
		const sse = events.map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join('');
		const run = async (transport: Transport) => {
			const deltas: string[] = [];
			const out = await createProvider({ provider: 'responses', apiKey: 'k', model: 'm' }, transport).complete({ system: 's', messages: history, tools: [], onDelta: d => deltas.push(`${d.kind}:${d.text}`) });
			return { deltas, out };
		};
		// 拆成不整齐的几块送到
		const chunked: Transport = async (_url, init) => {
			expect(JSON.parse(init.body!).stream).toBe(true);
			for (let i = 0; i < sse.length; i += 37)
				init.onChunk?.(sse.slice(i, i + 37));
			return { status: 200, body: sse };
		};
		const a = await run(chunked);
		expect(a.deltas).toEqual(['reasoning:想', 'text:你', 'text:好']);
		expect(a.out).toEqual({ content: [{ type: 'text', text: '你好' }], stop: 'end', usage: { input: 10, output: 2, cached: 0 } });
		// 宿主收不了流：整段一次给
		expect((await run(async () => ({ status: 200, body: sse }))).out.content).toEqual([{ type: 'text', text: '你好' }]);
		expect((await run(async () => ({ status: 200, body: JSON.stringify(done.response) }))).out.content).toEqual([{ type: 'text', text: '你好' }]);
		await expect(run(async () => ({ status: 401, body: '{"error":{"message":"bad key"}}' }))).rejects.toThrow('bad key');
	});

	it('系统提示词要它边做边说思路，自动模式也一样', () => {
		for (const auto of [false, true])
			expect(systemPrompt('zh', { auto })).toContain('Think out loud');
	});

	it('responses：推理强度、推理过程带回下一轮、工具调用和图', async () => {
		const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' };
		const { transport, sent } = capture({
			output: [reasoning, { type: 'message', content: [{ type: 'output_text', text: '先看看' }] }, { type: 'function_call', call_id: 'c2', name: 'get_layout', arguments: '{"refs":["U1"]}' }],
			usage: { input_tokens: 9000, output_tokens: 120, input_tokens_details: { cached_tokens: 8000 } },
		});
		const p = createProvider({ provider: 'responses', baseUrl: 'https://relay.example/v1/', apiKey: 'k', model: 'gpt-x', reasoning: 'high', cacheKey: 's1' }, transport);
		const image = { mediaType: 'image/png' as const, data: 'AAA' };
		const past = [
			history[0]!,
			{ role: 'assistant' as const, content: [{ type: 'reasoning' as const, data: { ...reasoning, id: 'rs_0' } }, ...history[1]!.content] },
			{ role: 'user' as const, content: [{ type: 'tool_result' as const, id: 'c1', content: '{"found":true}', images: [image] }] },
		];
		const out = await p.complete({ system: 's', messages: past, tools: [{ name: 'get_layout', description: 'd', input: { type: 'object', properties: {} } }] });
		const body = sent[0]!.body;
		expect(sent[0]!.url).toBe('https://relay.example/v1/responses');
		expect(body).toMatchObject({ model: 'gpt-x', instructions: 's', store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'high', summary: 'auto' }, prompt_cache_key: 's1' });
		expect(body.tools).toEqual([{ type: 'function', name: 'get_layout', description: 'd', parameters: { type: 'object', properties: {} } }]);
		expect(body.input).toEqual([
			{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
			{ ...reasoning, id: 'rs_0' },
			{ type: 'function_call', call_id: 'c1', name: 'locate', arguments: '{"refs":["R3"]}' },
			{ type: 'function_call_output', call_id: 'c1', output: '{"found":true}' },
			{ role: 'user', content: [{ type: 'input_text', text: 'Image returned by the tool call above.' }, { type: 'input_image', image_url: 'data:image/png;base64,AAA' }] },
		]);
		expect(out).toEqual({
			content: [{ type: 'reasoning', data: reasoning }, { type: 'text', text: '先看看' }, { type: 'tool_use', id: 'c2', name: 'get_layout', input: { refs: ['U1'] } }],
			stop: 'tool_use',
			usage: { input: 9000, output: 120, cached: 8000 },
		});
		const claude = capture({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
		await createProvider({ provider: 'anthropic', apiKey: 'k', model: 'm' }, claude.transport).complete({ system: 's', messages: past, tools: [] });
		expect(claude.sent[0]!.body.messages[1].content).toEqual([{ type: 'tool_use', id: 'c1', name: 'locate', input: { refs: ['R3'] } }]);
		const chat = capture({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
		await createProvider({ provider: 'openai', apiKey: 'k', model: 'm', reasoning: 'low' }, chat.transport).complete({ system: 's', messages: history, tools: [] });
		expect(chat.sent[0]!.body.reasoning_effort).toBe('low');
		expect(chat.sent[0]!.body.thinking).toBeUndefined();
		const quick = capture({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
		for (const baseUrl of ['https://api.deepseek.com/v1', 'https://relay.example/v1'])
			await createProvider({ provider: 'openai', baseUrl, apiKey: 'k', model: 'm', reasoning: 'low' }, quick.transport).complete({ system: 's', messages: history, tools: [], think: false });
		expect(quick.sent[0]!.body.thinking).toEqual({ type: 'disabled' });
		expect(quick.sent[0]!.body.reasoning_effort).toBeUndefined();
		expect(quick.sent[1]!.body.thinking).toBeUndefined();
		expect(quick.sent[1]!.body.reasoning_effort).toBe('low');
	});

	it('accepts a full Responses URL and uses the same API prefix for model listing', async () => {
		const { transport, sent } = capture({ data: [], output_text: 'ok' });
		const provider = createProvider({ provider: 'responses', baseUrl: 'https://relay.example/team/v1/responses/?api-version=1', apiKey: 'k', model: 'm' }, transport);
		await provider.complete({ system: 's', messages: history, tools: [] });
		await provider.listModels();
		expect(sent.map(request => request.url)).toEqual([
			'https://relay.example/team/v1/responses?api-version=1',
			'https://relay.example/team/v1/models?api-version=1',
		]);
	});

	it('anthropic：缓存断点打在系统提示、最后一个工具和最后一条消息上，用量按总输入算', async () => {
		const { transport, sent } = capture({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 200, output_tokens: 30 } });
		const p = createProvider({ provider: 'anthropic', apiKey: 'k', model: 'm' }, transport);
		const tools = [{ name: 'a', description: '', input: { type: 'object' as const, properties: {} } }, { name: 'b', description: '', input: { type: 'object' as const, properties: {} } }];
		const out = await p.complete({ system: 's', messages: history, tools });
		const body = sent[0]!.body;
		expect(body.system).toEqual([{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }]);
		expect(body.tools.map((t: any) => !!t.cache_control)).toEqual([false, true]);
		expect(body.messages[0].content[0].cache_control).toBeUndefined();
		expect(out.usage).toEqual({ input: 9250, output: 30, cached: 9000, cacheWrite: 200 });
	});

	it('openAI 兼容：给了缓存键就带 prompt_cache_key，用量里的 cached_tokens 读出来', async () => {
		const { transport, sent } = capture({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 2560 } } });
		const p = createProvider({ provider: 'openai', baseUrl: 'https://relay.example/v1', apiKey: 'k', model: 'gpt-5', cacheKey: 'jlc-magpie-abc' }, transport);
		expect((await p.complete({ system: 's', messages: history, tools: [] })).usage).toEqual({ input: 3000, output: 20, cached: 2560 });
		expect(sent[0]!.body.prompt_cache_key).toBe('jlc-magpie-abc');
		const plain = capture({ choices: [{ message: { content: 'hi' } }] });
		await createProvider({ provider: 'openai', apiKey: 'k', model: 'm' }, plain.transport).complete({ system: 's', messages: history, tools: [] });
		expect(plain.sent[0]!.body).not.toHaveProperty('prompt_cache_key');
	});

	it('deepSeek 的缓存命中字段', async () => {
		const { transport } = capture({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 40, prompt_cache_hit_tokens: 1024, prompt_cache_miss_tokens: 176 } });
		const p = createProvider({ provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k', model: 'deepseek-chat' }, transport);
		expect((await p.complete({ system: 's', messages: history, tools: [] })).usage).toEqual({ input: 1200, output: 40, cached: 1024 });
	});

	it('从上游拉模型列表，带上下文长度的一并取', async () => {
		const { transport, sent } = capture({ data: [{ id: 'deepseek-chat' }, { id: 'x/y', name: 'Y', context_length: 128000 }, { id: 'gpt-5.1-codex' }, { id: 'openai/gpt-5', context_length: 400000 }] });
		const p = createProvider({ provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k', model: '' }, transport);
		expect(await p.listModels()).toEqual([{ id: 'deepseek-chat' }, { id: 'x/y', name: 'Y', contextWindow: 128000 }, { id: 'gpt-5.1-codex', contextWindow: 258000 }, { id: 'openai/gpt-5', contextWindow: 400000 }]);
		expect(sent[0]).toMatchObject({ url: 'https://api.deepseek.com/v1/models', method: 'GET', headers: { authorization: 'Bearer k' } });
	});

	it('openAI 兼容', async () => {
		const { transport, sent } = capture({ choices: [{ message: { content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'get_net', arguments: '{"net":"VIN"}' } }] }, finish_reason: 'tool_calls' }] });
		const p = createProvider({ provider: 'openai', baseUrl: 'https://api.deepseek.com/v1/', apiKey: 'k', model: 'deepseek-chat' }, transport);
		const out = await p.complete({ system: 's', messages: history, tools: [] });
		expect(sent[0]!.url).toBe('https://api.deepseek.com/v1/chat/completions');
		expect(sent[0]!.body.messages).toEqual([
			{ role: 'system', content: 's' },
			{ role: 'user', content: 'hi' },
			{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'locate', arguments: '{"refs":["R3"]}' } }] },
			{ role: 'tool', tool_call_id: 'c1', content: '{"found":true}' },
		]);
		expect(out.content).toEqual([{ type: 'tool_use', id: 'c2', name: 'get_net', input: { net: 'VIN' } }]);
	});

	it('工具结果带图：OpenAI 兼容挪到工具消息后面单独一条用户消息，Anthropic 放进 tool_result', async () => {
		const withImage: ChatMessage[] = [
			{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
			{ role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'get_layout', input: {} }] },
			{ role: 'user', content: [{ type: 'tool_result', id: 'c1', content: '{}', images: [{ mediaType: 'image/png', data: 'AAAA' }] }, { type: 'text', text: '快点' }] },
		];
		const oa = capture({ choices: [{ message: { content: 'ok' } }] });
		await createProvider({ provider: 'openai', apiKey: 'k', model: 'deepseek-flash' }, oa.transport).complete({ system: 's', messages: withImage, tools: [] });
		expect(oa.sent[0]!.body.messages.slice(3)).toEqual([
			{ role: 'tool', tool_call_id: 'c1', content: '{}' },
			{ role: 'user', content: [{ type: 'text', text: 'Image returned by the tool call above.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
			{ role: 'user', content: '快点' },
		]);
		const an = capture({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
		await createProvider({ provider: 'anthropic', apiKey: 'k', model: 'm' }, an.transport).complete({ system: 's', messages: withImage, tools: [] });
		expect(an.sent[0]!.body.messages[2].content[0]).toMatchObject({ type: 'tool_result', content: [{ type: 'text', text: '{}' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] });
	});

	it('接口报错时带上服务端的说明', async () => {
		const transport: Transport = async () => ({ status: 401, body: '{"error":{"message":"invalid x-api-key"}}' });
		const p = createProvider({ provider: 'anthropic', apiKey: 'bad', model: 'm' }, transport);
		await expect(p.complete({ system: '', messages: [], tools: [] })).rejects.toThrow('invalid x-api-key');
	});
});

describe('灵活性增强与原语能力', () => {
	it('未知生命周期不弹额外阻断窗，NRND 仍要求明确确认', async () => {
		const host = new FakeHost([
			{ lcsc: 'C100', mpn: 'STM32-UNKNOWN-MCU', value: 'MCU', footprint: 'LQFP-48', partClass: 'extended' },
			{ lcsc: 'C200', mpn: 'OLD-NRND-LDO', value: 'LDO', footprint: 'SOT-23', partClass: 'basic', lifecycle: 'nrnd' },
		]);
		const ask = vi.fn(async (_q: string, options: Array<{ label: string }>) => options[0]!.label);
		host.ask = ask;
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };

		const okBlock = await tool('draw_block').run(ctx, {
			title: '主控',
			layout: 'horizontal',
			parts: [{ lcsc: 'C100', nets: { 1: '+3V3', 2: 'GND' }, placement: 'row', rotation: 90 }],
		}) as any;
		expect(okBlock.applied).toBe(true);
		expect(okBlock.lifecycleCaveats).toHaveLength(1);
		expect(ask).not.toHaveBeenCalled();
		expect(host.blocks[0]).toMatchObject({
			layout: 'horizontal',
			parts: [expect.objectContaining({ lcsc: 'C100', placement: 'row', rotation: 90 })],
		});

		const blocked = await tool('draw_block').run(ctx, {
			title: '旧稳压',
			parts: [{ lcsc: 'C200', nets: { 1: '+5V', 2: 'GND' } }],
		}) as any;
		expect(blocked.applied).toBe(false);
		expect(ask).toHaveBeenCalledOnce();
	});

	it('顶面摆件与 45° 旋转不触发单双面弹窗，多边形与圆角板框/铺铜/禁区正常透传', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog(host.placed, true) });
		const ask = vi.fn(async () => undefined);
		host.ask = ask;
		const outlinePolys: unknown[] = [];
		host.drawOutline = async (w, h, poly) => {
			host.outlines.push([w, h]);
			outlinePolys.push(poly);
			return { box: [-w / 2, -h / 2, w / 2, h / 2] as [number, number, number, number] };
		};
		const pourCalls: unknown[] = [];
		host.pourRegion = async (net, layers, box, replace, poly) => {
			pourCalls.push({ net, layers, box, replace, poly });
			return { pours: layers.length, rebuilt: true };
		};
		const keepoutCalls: unknown[] = [];
		host.addKeepout = async (box, layer, rules, poly) => {
			keepoutCalls.push({ box, layer, rules, poly });
			return { rebuilt: true };
		};

		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const moved = await tool('place_parts').run(ctx, { parts: [{ ref: 'C7', x: 12, y: 10, angle: 45 }] }) as any;
		expect(moved).toMatchObject({ applied: true, moved: 1 });
		expect(host.placed.C7!.rotation).toBe(45);
		expect(ask).not.toHaveBeenCalled();

		await tool('set_board_outline').run(ctx, { width: 40, height: 30, cornerRadius: 2 });
		expect(Array.isArray(outlinePolys[0])).toBe(true);
		await tool('set_board_outline').run(ctx, { polygon: [[0, 0], [40, 0], [40, 20], [20, 20], [20, 30], [0, 30]] });
		expect((outlinePolys[1] as unknown[]).length).toBe(6);

		const polyRegion = [[2, 2], [18, 2], [18, 12], [10, 12], [2, 8]];
		const poured = await tool('pour_ground').run(ctx, { net: 'GND', layers: ['bottom'], polygon: polyRegion }) as any;
		expect(poured).toMatchObject({ applied: true, polygon: polyRegion });
		expect((pourCalls[0] as { poly: unknown[] }).poly).toHaveLength(5);

		const keepout = await tool('add_keepout').run(ctx, { polygon: [[0, 20], [8, 20], [8, 28], [0, 26]], layers: 'top' }) as any;
		expect(keepout).toMatchObject({ applied: true });
		expect((keepoutCalls[0] as { poly: unknown[] }).poly).toHaveLength(4);
		expect(ctx.workspace.strategy.keepouts?.length).toBeGreaterThan(0);
	});

	it('draw_copper 支持净距预检与手动折线/过孔绘制，默认拦截短路', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});

		const colliding = await tool('draw_copper').run(ctx, {
			tracks: [{ net: '+3V3', layer: 'top', width: 0.4, points: [[30.5, 15.24], [31.2, 15.24]] }],
		}) as any;
		expect(colliding.applied).toBe(false);
		expect(colliding.violations.length).toBeGreaterThan(0);
		expect(host.drafts).toHaveLength(0);

		const preview = await tool('draw_copper').run(ctx, {
			preview: true,
			tracks: [{ net: '+3V3', layer: 'bottom', width: 0.5, points: [[5, 5], [10, 5], [12, 7]] }],
			vias: [{ net: 'GND', x: 6, y: 20, drill: 0.3, diameter: 0.6 }],
		}) as any;
		expect(preview).toMatchObject({ preview: true, ok: true, segments: 2, vias: 1, violations: [] });
		expect(host.drafts).toHaveLength(0);

		const written = await tool('draw_copper').run(ctx, {
			tracks: [{ net: '+3V3', layer: 'bottom', width: 0.5, points: [[5, 5], [10, 5], [12, 7]] }],
			vias: [{ net: 'GND', x: 6, y: 20, drill: 0.3, diameter: 0.6 }],
		}) as any;
		expect(written).toMatchObject({ applied: true, segments: 2, vias: 1 });
		expect(host.drafts).toHaveLength(1);
		expect(host.drafts[0]!.tracks).toHaveLength(2);
		expect(host.drafts[0]!.vias).toHaveLength(1);
	});

	it('get_tracks 读出带 ID 的走线，edit_tracks 批量改线宽、改走法，删线断网时拦下', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});

		const listed = await tool('get_tracks').run(ctx, { nets: ['+3V3'] }) as any;
		expect(listed.tracks).toHaveLength(1);
		expect(listed.tracks[0]).toMatch(/^t1 \+3V3 top w0\.152 \(25\.4, 15\.24\)→\(30\.48, 15\.24\)/);

		const widen = await tool('edit_tracks').run(ctx, { preview: true, ops: [{ nets: ['+3V3'], width: 0.3 }] }) as any;
		expect(widen).toMatchObject({ preview: true, ok: false, removedSegments: 1, newSegments: 1 });
		expect(widen.violations.some((v: string) => v.startsWith('+3V3 ↔ GND'))).toBe(true);

		const tidy = await tool('edit_tracks').run(ctx, { preview: true, allowClearanceWarning: true, ops: [{ nets: ['+3V3'], tidy: true }] }) as any;
		expect(tidy.preview).toBe(true);
		expect(tidy.done[0]).toMatch(/tidied/);
		expect(tidy.disconnects).toBeUndefined();

		const around = await tool('edit_tracks').run(ctx, { allowClearanceWarning: true, ops: [{ ids: ['t1'], path: [[25.4, 16.5], [30.48, 16.5]] }] }) as any;
		expect(around.disconnects).toContain('+3V3');

		const cut = await tool('edit_tracks').run(ctx, { ops: [{ ids: ['t1'], delete: true }] }) as any;
		expect(cut.applied).toBe(false);
		expect(cut.disconnects).toContain('+3V3');
		expect(host.drafts).toHaveLength(0);

		const detour = await tool('edit_tracks').run(ctx, { allowClearanceWarning: true, ops: [{ ids: ['t1'], path: [[25.4, 16.5], [29.97, 16.5], [29.97, 15.24]] }] }) as any;
		expect(detour).toMatchObject({ applied: true, removedSegments: 1, newSegments: 4 });
		expect(detour.disconnects).toBeUndefined();
		expect(host.drafts[0]!.tracks).toHaveLength(4);
		expect(host.deletedTracks[0]).toBe('t1');
		expect(detour.written.mismatch.some((m: string) => m.startsWith('still there: t1'))).toBe(true);
		expect(detour.written.mismatch.filter((m: string) => m.startsWith('not drawn'))).not.toHaveLength(0);
		expect(detour.next).toContain('mismatch');
	});

	it('改完线回读：嘉立创把删掉的线带回来、把新画的丢了，自动再删、补画；先删旧的再画新的', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await tool('review_design').run(ctx, {});
		const report = await ctx.workspace.refresh();
		let board = ctx.workspace.snapshot!.board!;
		const set = (tracks: typeof board.tracks) => {
			board = { ...board, tracks };
			ctx.workspace.snapshot!.board = board;
		};
		const nameOf = (id: number) => Object.entries(board.layerIds!).find(([, v]) => v === id)![0] as 'top';
		const steps: string[] = [];
		let next = 0;
		ctx.workspace.refresh = async () => report;
		host.deleteTracks = async (items) => {
			steps.push('delete');
			const old = board.tracks.filter(t => items.some(i => i.id === t.id));
			set(board.tracks.filter(t => !old.includes(t)));
			// 第一次删完又冒出来，换了编号
			if (steps.length === 1)
				set([...board.tracks, ...old.map(t => ({ ...t, id: 'reborn' }))]);
			return { deleted: items.map(i => i.id), skipped: [] };
		};
		host.drawRouting = async (draft) => {
			steps.push('draw');
			const drawn = draft.tracks.map(t => ({ id: `n${next++}`, net: t.net, layer: nameOf(t.layer), x1: t.x1 * 0.0254, y1: t.y1 * 0.0254, x2: t.x2 * 0.0254, y2: t.y2 * 0.0254, width: t.width * 0.0254 }));
			set([...board.tracks, ...steps.filter(s => s === 'draw').length === 1 ? drawn.filter((_, i) => i !== 1) : drawn]);
			return { tracks: draft.tracks.length, vias: draft.vias.length };
		};
		const edit = await tool('edit_tracks').run(ctx, { allowClearanceWarning: true, ops: [{ ids: ['t1'], path: [[25.4, 16.5], [29.97, 16.5], [29.97, 15.24]] }] }) as any;
		expect(steps).toEqual(['delete', 'draw', 'delete', 'draw']);
		expect(edit.written.mismatch).toBeUndefined();
		expect(edit.written.corrected).toHaveLength(2);
		expect(board.tracks.filter(t => t.net === '+3V3').map(t => t.id).sort()).toEqual(['n0', 'n2', 'n3', 'n4']);
	});

	it('看图员替看不了图的主设计师看布局图，审查员拿到图和审查结果独立挑错', async () => {
		const host = new FakeHost(LIBRARY);
		host.readProject = async () => ({ text: pcbLog({}, true) });
		host.rasterize = async () => 'PNG';
		const eyes = scripted([[{ type: 'text', text: 'U3 在左边，C7 在右边，飞线很短' }]]);
		const designer = scripted([[{ type: 'tool_use', id: 'a', name: 'get_layout', input: {} }]]);
		const context: ToolContext = { workspace: new Workspace(host), locale: 'zh', vision: false };
		await tool('review_design').run(context, {});
		await runAgent({ provider: designer, context, system: 'sys', history: [{ role: 'user', content: [{ type: 'text', text: '看看布局' }] }], team: { vision: eyes } });
		// 看图员收到了图，主设计师只收到文字
		expect(eyes.requests[0]!.messages[0]!.content.some(b => b.type === 'image')).toBe(true);
		const back = designer.requests[1]!.messages.at(-1)!.content[0] as Extract<Block, { type: 'tool_result' }>;
		expect(back.images).toBeUndefined();
		expect(back.content).toContain('U3 在左边');

		const judge = scripted([[{ type: 'text', text: '最要紧：C7 地焊盘离 +3V3 太近' }]]);
		const ask = reviewerTool(judge, tools);
		const answer = await ask.run({ ...context, vision: true }, { question: '布局好了，看看有什么问题' }) as any;
		expect(answer.reviewer).toContain('C7 地焊盘');
		expect(answer.sawPicture).toBe(true);
		const sent = judge.requests[0]!.messages[0]!.content;
		expect((sent[0] as { text: string }).text).toContain('布局好了');
		expect(sent.some(b => b.type === 'image')).toBe(true);
	});

	it('停下以后，还在路上的流式片段不再推给界面，请求也带着停止信号', async () => {
		const controller = new AbortController();
		let seen: AbortSignal | undefined;
		const provider: Provider = {
			async listModels() {
				return [];
			},
			async complete(req) {
				seen = req.signal;
				req.onDelta?.({ kind: 'text', text: '停之前' });
				controller.abort();
				// 服务端还在往回流
				req.onDelta?.({ kind: 'text', text: '停之后还在说' });
				return { content: [{ type: 'text', text: '停之前停之后还在说' }], stop: 'end' };
			},
		};
		const events: AgentEvent[] = [];
		const history: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: '你是什么模型' }] }];
		const end = await runAgent({ provider, context: { workspace: new Workspace(new FakeHost(LIBRARY)), locale: 'zh' }, system: 'sys', history, signal: controller.signal, onEvent: e => events.push(e) });
		expect(end).toBe('stopped');
		expect(seen).toBe(controller.signal);
		const texts = events.flatMap(e => e.type === 'delta' || e.type === 'text' ? [e.text] : []);
		expect(texts).toEqual(['停之前']);
		expect(history).toHaveLength(1);
	});

	it('rename_page 改图页名', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const result = await tool('rename_page').run(ctx, { from: 'P1', to: '电源' }) as any;
		expect(result).toMatchObject({ applied: true, page: 'P1 → 电源' });
		expect(host.pageNames).toEqual([['电源', 'P1']]);
	});

	it('多网络试布部分失败时允许通过 allowPartial 先写回干净网络', async () => {
		const host = new FakeHost(LIBRARY);
		const extraPart = [
			`${JSON.stringify({ type: 'COMPONENT', id: 'r1', ticket: 1 })}||${JSON.stringify({ layerId: 1, x: 300, y: 200, angle: 0 })}|`,
			`${JSON.stringify({ type: 'ATTR', id: 'r1d', ticket: 1 })}||${JSON.stringify({ parentId: 'r1', key: 'Designator', value: 'R1' })}|`,
			`${JSON.stringify({ type: 'ATTR', id: 'r1f', ticket: 1 })}||${JSON.stringify({ parentId: 'r1', key: 'Footprint', value: 'fp' })}|`,
			`${JSON.stringify({ type: 'PAD_NET', id: JSON.stringify(['PAD_NET', 'r1', '1', 'e1']), ticket: 1 })}||${JSON.stringify({ padNet: 'I2C1_SDA' })}|`,
			`${JSON.stringify({ type: 'COMPONENT', id: 'u4', ticket: 1 })}||${JSON.stringify({ layerId: 1, x: 500, y: 200, angle: 0 })}|`,
			`${JSON.stringify({ type: 'ATTR', id: 'u4d', ticket: 1 })}||${JSON.stringify({ parentId: 'u4', key: 'Designator', value: 'U4' })}|`,
			`${JSON.stringify({ type: 'ATTR', id: 'u4f', ticket: 1 })}||${JSON.stringify({ parentId: 'u4', key: 'Footprint', value: 'fp' })}|`,
			`${JSON.stringify({ type: 'PAD_NET', id: JSON.stringify(['PAD_NET', 'u4', '1', 'e1']), ticket: 1 })}||${JSON.stringify({ padNet: 'I2C1_SDA' })}|`,
		].join('\n');
		host.readProject = async () => ({ text: `${pcbLog({ C7: { x: 400, y: 0, rotation: 0 } }, true)}\n${extraPart}` });
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		await ctx.workspace.refresh();
		const pads3v3 = ctx.workspace.snapshot!.board!.components.flatMap(part => part.pads.filter(pad => pad.net === '+3V3'));
		const xs = pads3v3.map(pad => pad.x);
		const y = pads3v3[0]!.y;
		host.route = async () => ({
			out: {
				tracks: [
					{ net: '+3V3', layer: 'top', x1: Math.min(...xs), y1: y, x2: Math.max(...xs), y2: y, width: 0.25 },
				],
				vias: [],
			},
		});
		const routed = await tool('route_board').run(ctx, { nets: ['+3V3', 'I2C1_SDA'], reroute: ['+3V3'] }) as any;
		expect(routed.open).toContain('I2C1_SDA');
		expect(routed.cleanNets).toEqual(['+3V3']);
		await expect(tool('apply_routing').run(ctx, {})).rejects.toThrow('allowPartial');
		const partial = await tool('apply_routing').run(ctx, { allowPartial: true }) as any;
		expect(partial.applied).toBe(true);
		expect(host.drafts).toHaveLength(1);
		expect(host.drafts[0]!.tracks.every(t => t.net === '+3V3')).toBe(true);
	});

	it('重布时没布通的线，旧铜会撞上新线的就一起拆，不会新旧叠在一起；不碍事的留着', () => {
		const track = (net: string, y: number, layer = 'top') => ({ id: net, net, layer, x1: 0, y1: y, x2: 10, y2: y, width: 0.3 }) as Board['tracks'][number];
		const board = { outline: [0, 0, 20, 20], copperLayers: ['top', 'bottom'], components: [], pours: [], vias: [{ id: 'v', net: 'SDA', x: 5, y: 9, diameter: 0.6, drill: 0.3 }], tracks: [track('VBUS', 5), track('KEY', 5, 'bottom'), track('LED', 12)] } as unknown as Board;
		const fresh = { tracks: [track('5V', 5.2), { ...track('3V3', 0), x1: 5, y1: 8, x2: 5, y2: 10 }], vias: [] };
		expect(staleCopper(board, ['VBUS', 'KEY', 'LED', 'SDA'], fresh, 0.15).sort()).toEqual(['SDA', 'VBUS']);
	});

	it('set_assumptions 支持注入稳压器基准、引脚角色、额外地网与带理由误报抑制', async () => {
		const host = new FakeHost(LIBRARY);
		const ctx = { workspace: new Workspace(host), locale: 'zh' as const };
		const initial = await tool('review_design').run(ctx, { full: true }) as { findings: Array<{ id: string; rule: string }> };
		const pwr001 = initial.findings.find(f => f.rule === 'PWR-001')!;
		expect(pwr001).toBeDefined();

		await tool('set_assumptions').run(ctx, {
			groundNets: ['COM_RET'],
			components: { U2: { regulator: { vout: '3.3V' } } },
			ignore: { [initial.findings[0]!.id]: 'Verified intentional design in bench prototype' },
		});
		const updated = await tool('review_design').run(ctx, { full: true }) as { findings: Array<{ id: string; rule: string }> };
		expect(updated.findings.some(f => f.rule === 'PWR-001')).toBe(false);
		expect(updated.findings.some(f => f.id === initial.findings[0]!.id)).toBe(false);

		await tool('set_assumptions').run(ctx, { reset: true });
		expect(ctx.workspace.assumptions).toEqual({ rails: {}, loads: {} });
	});

	it('systemPrompt 按宿主模式区分扩展弹窗确认与 MCP 聊天确认', () => {
		expect(systemPrompt('zh', { surface: 'extension' })).toContain('confirmed by the user in the UI');
		expect(systemPrompt('zh', { surface: 'mcp' })).toContain('等待用户明确同意');
		expect(systemPrompt('zh', { surface: 'mcp' })).not.toContain('confirmed by the user in the UI');
	});
});
