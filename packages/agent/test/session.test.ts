import type { AgentEvent, Block, ChatMessage, Completion, CompletionRequest, Provider, ToolContext } from '../src';
import { describe, expect, it } from 'vitest';
import { runAgent, systemPrompt, TOOL_GROUPS, tools, Workspace } from '../src';
import { crystalCaps, dividerPairs, feedbackDivider, filterCutoff, ipc2152Area, ipc2221Area, ledResistor, microstripImpedance, regulatorThermal, traceCurrent, viaCurrent, voltageDivider } from '../src/calc-tools';
import { MEMORY_MAX_CHARS, memoryPrompt } from '../src/session-tools';
import { groupOf } from '../src/tool-groups';
import { FakeHost } from './fake-host';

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

const call = (id: string, name: string, input: Record<string, unknown> = {}): Block => ({ type: 'tool_use', id, name, input });
const names = (req: CompletionRequest) => req.tools.map(t => t.name);
const context = (host = new FakeHost([])): ToolContext => ({ workspace: new Workspace(host), locale: 'zh' });
const ask = (text = '画'): ChatMessage[] => [{ role: 'user', content: [{ type: 'text', text }] }];

describe('tool groups', () => {
	it('every built-in tool belongs to exactly one group', () => {
		const listed = Object.values(TOOL_GROUPS).flatMap(g => g.tools);
		expect(new Set(listed).size).toBe(listed.length);
		const builtin = new Set(tools.map(t => t.name));
		const ungrouped = tools.filter(t => !groupOf(t)).map(t => t.name);
		expect(ungrouped).toEqual([]);
		expect(listed.filter(name => !builtin.has(name))).toEqual([]);
		for (const t of tools.filter(t => t.group))
			expect(Object.entries(TOOL_GROUPS).filter(([g, v]) => g !== t.group && v.tools.includes(t.name))).toEqual([]);
	});

	it('sends only core tools at first, plus the catalog in the system prompt; load_tools adds groups for the session', async () => {
		const provider = scripted([
			[call('l', 'load_tools', { groups: ['calc'], reason: 'divider' })],
			[call('c', 'calc_voltage_divider', { vin_v: 5, vout_v: 3.3 })],
		]);
		const history = ask();
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: context(), system: 'sys', history, onEvent: e => events.push(e) });
		expect(names(provider.requests[0]!)).toContain('review_design');
		expect(names(provider.requests[0]!)).toContain('load_tools');
		expect(names(provider.requests[0]!)).not.toContain('calc_voltage_divider');
		expect(names(provider.requests[0]!)).not.toContain('route_board');
		expect(provider.requests[0]!.system).toContain('- calc:');
		expect(provider.requests[0]!.system).toContain('route_board');
		expect(names(provider.requests[1]!)).toContain('calc_voltage_divider');
		expect(events).toContainEqual(expect.objectContaining({ type: 'tools_loaded', groups: ['calc'], auto: false }));
		// 系统提示词整段会话不变（缓存）
		expect(provider.requests[1]!.system).toBe(provider.requests[0]!.system);

		const next = scripted([]);
		history.push({ role: 'user', content: [{ type: 'text', text: '再来' }] });
		await runAgent({ provider: next, context: context(), system: 'sys', history });
		expect(names(next.requests[0]!)).toContain('calc_led_resistor');
		expect(names(next.requests[0]!)).not.toContain('route_board');
	});

	it('calling an unloaded tool loads its group and runs it', async () => {
		const provider = scripted([[call('c', 'calc_crystal_caps', { cl_pf: 18, cstray_pf: 5 })]]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: context(), system: 'sys', history: ask(), onEvent: e => events.push(e) });
		expect(events).toContainEqual(expect.objectContaining({ type: 'tools_loaded', groups: ['calc'], auto: true }));
		const result = events.find(e => e.type === 'tool_result');
		expect(result).toMatchObject({ isError: false, result: { result: { c_each_pf: 26, nearest_e24_pf: 27 } } });
		expect(names(provider.requests[1]!)).toContain('calc_microstrip');
	});

	it('rejects unknown groups and keeps everything with toolLoading all', async () => {
		const provider = scripted([[call('l', 'load_tools', { groups: ['nope'] })]]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: context(), system: 'sys', history: ask(), toolLoading: 'all', onEvent: e => events.push(e) });
		expect(events.find(e => e.type === 'tool_result')).toMatchObject({ isError: true });
		expect(provider.requests[0]!.system).toBe('sys');
		expect(names(provider.requests[0]!)).toContain('route_board');
		expect(names(provider.requests[0]!)).not.toContain('remember');
	});

	it('preloads toolGroups and always sends ungrouped caller tools', async () => {
		const provider = scripted([]);
		const extra = { name: 'ask_reviewer', description: 'r', input: { type: 'object' as const, properties: {} }, run: async () => 'ok' };
		await runAgent({ provider, context: context(), system: 'sys', history: ask(), tools: [...tools, extra], toolGroups: ['routing'] });
		expect(names(provider.requests[0]!)).toEqual(expect.arrayContaining(['ask_reviewer', 'route_board', 'run_drc']));
		expect(names(provider.requests[0]!)).not.toContain('place_parts');
	});
});

describe('calculators', () => {
	it('voltage divider', () => {
		expect(voltageDivider({ vin_v: 5, r1_ohm: '10k', r2_ohm: '10k' }).result).toMatchObject({ vout_v: 2.5, current_ua: 250 });
		const solved = voltageDivider({ vin_v: '5V', vout_v: 3.3 }).result as { ideal: { r1_ohm: number; r2_ohm: number } };
		expect(solved.ideal.r2_ohm).toBe(10e3);
		expect(solved.ideal.r1_ohm).toBeCloseTo(5151.5, 0);
		const best = dividerPairs(5, 3.3, 'E96')[0]!;
		expect(Math.abs(best.error_pct)).toBeLessThan(0.3);
		expect(best.vout_v).toBeCloseTo(5 * best.r2_ohm / (best.r1_ohm + best.r2_ohm), 4);
		expect(() => voltageDivider({ vin_v: 3, vout_v: 5 })).toThrow();
	});

	it('feedback divider from Vref', () => {
		const out = feedbackDivider({ vout_v: 3.3, vref_v: 0.8 }).result as { ideal: { r_top_ohm: number }; nearest: Array<{ error_pct: number; r_top_ohm: number; r_bottom_ohm: number }> };
		expect(out.ideal.r_top_ohm).toBeCloseTo(31250, 0);
		expect(out.nearest[0]).toMatchObject({ r_top_ohm: 35700, r_bottom_ohm: 11500 });
		expect(out.nearest[0]!.error_pct).toBeCloseTo(-0.5, 1);
	});

	it('rC and LC filters', () => {
		expect((filterCutoff({ type: 'rc', r_ohm: 1000, c_f: '100nF' }).result as { f_hz: number }).f_hz).toBeCloseTo(1591.5, 0);
		expect((filterCutoff({ type: 'rc', r_ohm: '1k', f_hz: 1591.55 }).result as { c_f: number }).c_f).toBeCloseTo(100e-9, 10);
		expect((filterCutoff({ type: 'lc', l_h: '10uH', c_f: '100nF' }).result as { f_hz: number }).f_hz).toBeCloseTo(159155, -2);
	});

	it('lED resistor rounds up to E24 and rates the package', () => {
		expect(ledResistor({ supply_v: 5, vf_v: 2, current_a: '10mA' }).result).toMatchObject({ chosen_e24_ohm: 300, actual_current_ma: 10, resistor_power_mw: 30, recommended_rating: '1/16 W (0402)' });
		const r = ledResistor({ supply_v: 3.3, vf_v: 2, current_a: 0.02 }).result as { ideal_ohm: number; chosen_e24_ohm: number; actual_current_ma: number };
		expect(r.ideal_ohm).toBe(65);
		expect(r.chosen_e24_ohm).toBe(68);
		expect(r.actual_current_ma).toBeLessThanOrEqual(20);
		expect(() => ledResistor({ supply_v: 3, vf_v: 2, current_a: 0.01, count: 2 })).toThrow();
	});

	it('trace current per IPC-2221 and IPC-2152', () => {
		expect(ipc2221Area(1, 10, 'external')).toBeCloseTo(16.3, 0);
		expect(ipc2221Area(1, 10, 'internal')).toBeCloseTo(42.4, 0);
		expect(ipc2152Area(1, 10)).toBeCloseTo(15.5, 0);
		const out = traceCurrent({ current_a: 1, temp_rise_c: 10, copper_oz: 1 }).result as { ipc2221: { width_mil: number; width_mm: number } };
		expect(out.ipc2221.width_mil).toBeCloseTo(11.8, 0);
		expect(out.ipc2221.width_mm).toBeCloseTo(0.3, 1);
		// 反过来：这个宽度的载流约 1A
		const back = traceCurrent({ width_mm: out.ipc2221.width_mm, temp_rise_c: 10 }).result as { ipc2221_current_a: number };
		expect(back.ipc2221_current_a).toBeCloseTo(1, 1);
	});

	it('via current and count', () => {
		const out = viaCurrent({ hole_mm: 0.3, plating_um: 25, current_a: 3 }).result as { barrel_area_mil2: number; ipc2152_current_a: number; vias_needed_ipc2152: number; resistance_mohm: number };
		expect(out.barrel_area_mil2).toBeCloseTo(39.6, 0);
		expect(out.vias_needed_ipc2152).toBe(Math.ceil(3 / out.ipc2152_current_a));
		expect(out.resistance_mohm).toBeCloseTo(1.08, 1);
	});

	it('crystal load caps', () => {
		expect(crystalCaps({ cl_pf: 12.5, cstray_pf: 3 }).result).toMatchObject({ c_each_pf: 19 });
		expect(crystalCaps({ cl_pf: 20, cstray_pf: 4 }).result).toMatchObject({ c_each_pf: 32, nearest_e24_pf: 33, resulting_cl_pf: 20.5 });
		expect(() => crystalCaps({ cl_pf: 3, cstray_pf: 5 })).toThrow();
	});

	it('regulator thermal', () => {
		expect(regulatorThermal({ topology: 'linear', vin_v: 5, vout_v: 3.3, iout_a: 0.5, theta_ja_c_per_w: 100 }).result).toMatchObject({ power_w: 0.85, tj_c: 110, ok: true });
		expect(regulatorThermal({ topology: 'switching', vin_v: 12, vout_v: 5, iout_a: 2, efficiency_pct: 90, theta_ja_c_per_w: 40, ambient_c: 50 }).result).toMatchObject({ power_w: 1.111, tj_c: 94.44 });
	});

	it('microstrip impedance per IPC-2141', () => {
		const z = microstripImpedance({ height_mm: 1.6, width_mm: 3, er: 4.4 }).result as { z0_ohm?: number };
		expect(z.z0_ohm).toBeCloseTo(49.4, 0);
		const w = microstripImpedance({ height_mm: 0.2, target_ohm: 50 }).result as { width_mm: number; z0_ohm?: number };
		expect(w.z0_ohm).toBeCloseTo(50, 1);
		const diff = microstripImpedance({ height_mm: 0.2, spacing_mm: 0.2, target_ohm: 90 }).result as { zdiff_ohm?: number; z0_single_ohm?: number };
		expect(diff.zdiff_ohm).toBeCloseTo(90, 1);
		expect(microstripImpedance({ height_mm: 0.1, width_mm: 1 }).result).toHaveProperty('warnings');
		expect(microstripImpedance({ height_mm: 1, width_mm: 1 }).assumptions.join(' ')).toContain('JLCPCB');
	});
});

describe('plan', () => {
	it('update_plan stores the plan in the workspace and emits a plan event', async () => {
		const items = [{ id: '1', title: '原理图', status: 'done' }, { id: '2', title: '布局', status: 'active' }];
		const provider = scripted([[call('p', 'update_plan', { items, note: '先布局' })]]);
		const ctx = context();
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: ctx, system: 'sys', history: ask(), onEvent: e => events.push(e) });
		expect(ctx.workspace.plan).toEqual({ items, note: '先布局' });
		expect(events).toContainEqual({ type: 'plan', items, note: '先布局' });
		expect(events.find(e => e.type === 'tool_result')).toMatchObject({ result: { progress: '1/2' } });
	});

	it('rejects bad statuses and the prompt asks for a plan on multi-stage work', async () => {
		const provider = scripted([[call('p', 'update_plan', { items: [{ id: '1', title: 'x', status: 'doing' }] })]]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: context(), system: 'sys', history: ask(), onEvent: e => events.push(e) });
		expect(events.find(e => e.type === 'tool_result')).toMatchObject({ isError: true });
		expect(events.some(e => e.type === 'plan')).toBe(false);
		expect(systemPrompt('zh')).toContain('update_plan');
	});
});

describe('memory', () => {
	it('injects team rules and project memory with headings and caps them', async () => {
		const provider = scripted([]);
		await runAgent({ provider, context: context(), system: 'sys', history: ask(), memory: { team: '电容统一0603', project: 'J1 放左边' } });
		const system = provider.requests[0]!.system;
		expect(system).toContain('Team rules — follow unless the user overrides in this conversation:\n电容统一0603');
		expect(system).toContain('Project memory');
		expect(system).toContain('J1 放左边');
		expect(memoryPrompt({ team: 'x'.repeat(MEMORY_MAX_CHARS + 100) }, false)).toContain('[truncated');
		expect(memoryPrompt({}, false)).toBe('');
	});

	it('remember asks the user, saves through onRemember and emits an event', async () => {
		const host = new FakeHost([]);
		const saved: string[] = [];
		const provider = scripted([[call('r', 'remember', { scope: 'team', text: '电容统一0603' })]]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: context(host), system: 'sys', history: ask(), onRemember: async (scope, text) => void saved.push(`${scope}:${text}`), onEvent: e => events.push(e) });
		expect(host.confirmed.at(-1)![0]).toContain('电容统一0603');
		expect(saved).toEqual(['team:电容统一0603']);
		expect(events).toContainEqual({ type: 'remembered', scope: 'team', text: '电容统一0603' });
		expect(names(provider.requests[0]!)).toContain('remember');
		expect(provider.requests[0]!.system).toContain('offer to remember');
	});

	it('does not save when declined or when it looks like a secret', async () => {
		const host = new FakeHost([]);
		host.answer = false;
		const saved: string[] = [];
		const provider = scripted([[call('r', 'remember', { scope: 'project', text: 'J1 放左边' }), call('s', 'remember', { scope: 'team', text: 'api key sk-abcdefghijklmnop' })]]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: context(host), system: 'sys', history: ask(), onRemember: async (_s, text) => void saved.push(text), onEvent: e => events.push(e) });
		expect(saved).toEqual([]);
		const results = events.filter(e => e.type === 'tool_result');
		expect(results[0]).toMatchObject({ isError: false, result: { remembered: false } });
		expect(results[1]).toMatchObject({ isError: true });
		expect(events.some(e => e.type === 'remembered')).toBe(false);
	});
});

describe('switch_board', () => {
	it('is offered only with the hook, confirms, switches and invalidates per-board state', async () => {
		const without = scripted([]);
		await runAgent({ provider: without, context: context(), system: 'sys', history: ask() });
		expect(names(without.requests[0]!)).not.toContain('switch_board');

		const host = new FakeHost([]);
		const ctx = context(host);
		await ctx.workspace.refresh();
		ctx.workspace.reported = new Set(['x']);
		ctx.workspace.assumptions.rails['+5V'] = '5V';
		const calls: string[] = [];
		const provider = scripted([[call('s', 'switch_board', { board: 'Board2', reason: '核对 J1 对插板' })]]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: ctx, system: 'sys', history: ask(), onSwitchBoard: async (board, reason) => {
			calls.push(`${board}:${reason}`);
			return { board, pcb: 'PCB2', boards: ['Board1', 'Board2'] };
		}, onEvent: e => events.push(e) });
		expect(names(provider.requests[0]!)).toContain('switch_board');
		expect(host.confirmed.at(-1)![0]).toContain('Board2');
		expect(calls).toEqual(['Board2:核对 J1 对插板']);
		expect(events.find(e => e.type === 'tool_result')).toMatchObject({ isError: false, result: { switched: true, board: 'Board2', pcb: 'PCB2', boards: ['Board1', 'Board2'] } });
		expect(ctx.workspace.snapshot).toBeUndefined();
		expect(ctx.workspace.reported).toBeUndefined();
		expect(ctx.workspace.assumptions.rails).toEqual({});
	});

	it('does not switch when declined', async () => {
		const host = new FakeHost([]);
		host.answer = false;
		const calls: string[] = [];
		const provider = scripted([[call('s', 'switch_board', { board: 'Board2', reason: 'x' })]]);
		const events: AgentEvent[] = [];
		await runAgent({ provider, context: context(host), system: 'sys', history: ask(), onSwitchBoard: async (board) => {
			calls.push(board);
			return { board, boards: [board] };
		}, onEvent: e => events.push(e) });
		expect(calls).toEqual([]);
		expect(events.find(e => e.type === 'tool_result')).toMatchObject({ result: { switched: false } });
	});
});
