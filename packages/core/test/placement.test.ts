import type { Snapshot } from '@jlc-magpie/model';
import { describe, expect, it } from 'vitest';
import { createAnalysisContext, planSatellites, resolveConfig } from '../src';
import { BoardBuilder, SnapshotBuilder } from './builder';

const plan = (s: Snapshot, ref: string) => planSatellites(createAnalysisContext(s, resolveConfig()), ref);

const CHIP = { 1: [-2, 0.5], 2: [-2, -0.5], 3: [2, 0.5], 4: [2, -0.5] } as Record<string, [number, number]>;

describe('围绕芯片摆外围件', () => {
	it('去耦电容摆到电源脚外侧，电源端朝里，不压芯片', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { XI: 'XI', XO: 'XO', VDD: '+3V3', GND: 'GND' })
			.c('C1', '100nF', '+3V3', 'GND')
			.build();
		const board = new BoardBuilder(s).outline(-20, -20, 40, 20).place('U1', 0, 0, CHIP).place('C1', 30, 10).build();
		const { moves, skipped } = plan(board, 'U1');
		expect(skipped).toEqual([]);
		const [m] = moves;
		expect(m).toMatchObject({ ref: 'C1', serves: 'U1.3', role: 'decoupling' });
		expect(m!.x).toBeGreaterThan(2.4);
		expect(Math.abs(m!.y - 0.5)).toBeLessThan(1);
		expect(m!.distance).toBeLessThan(1.5);
		expect(m!.angle % 180).toBe(0);
	});

	it('位置被占了就沿边挪开', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { XI: 'XI', XO: 'XO', VDD: '+3V3', GND: 'GND' })
			.c('C1', '100nF', '+3V3', 'GND')
			.r('R9', '10k', 'A', 'B')
			.build();
		// R9 正好堵在 3 脚外面
		const board = new BoardBuilder(s).outline(-20, -20, 40, 20).place('U1', 0, 0, CHIP).place('R9', 4.2, 0.5).place('C1', 30, 10).build();
		const [m] = plan(board, 'U1').moves;
		expect(m).toBeDefined();
		const r9 = board.board!.components.find(c => c.ref === 'R9')!;
		expect(Math.abs(m!.y - r9.y) > 0.8 || Math.abs(m!.x - r9.x) > 2.4).toBe(true);
	});

	it('优先缩短同网去耦回流，不追邻近的另一地网', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { OTHER: 'GND', XI: 'XI', VDD: '+5V_ISO_RAW', GNDISO: 'GND_ISO_RAW' })
			.c('C1', '100nF', '+5V_ISO_RAW', 'GND_ISO_RAW')
			.build();
		const pads = { ...CHIP, 1: [2, 0.75], 4: [2, -3] } as typeof CHIP;
		const fixture = new BoardBuilder(s).outline(-20, -20, 40, 20).place('U1', 0, 0, pads).place('C1', 30, 10).build();
		expect(plan(fixture, 'U1').moves[0]).toMatchObject({ ref: 'C1', serves: 'U1.3', role: 'decoupling' });
		expect(plan(fixture, 'U1').moves[0]!.y).toBeLessThan(0);
	});

	it('离别的芯片更近的电容不抢', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { XI: 'XI', XO: 'XO', VDD: '+3V3', GND: 'GND' })
			.ic('U2', { A: 'A', B: 'B', VDD: '+3V3', GND: 'GND' })
			.c('C1', '100nF', '+3V3', 'GND')
			.build();
		const board = new BoardBuilder(s).outline(-20, -20, 60, 20).place('U1', 0, 0, CHIP).place('U2', 40, 0, CHIP).place('C1', 45, 0).build();
		expect(plan(board, 'U1').moves).toEqual([]);
		expect(plan(board, 'U2').moves.map(m => m.ref)).toEqual(['C1']);
	});

	it('晶振摆到两只时钟脚外侧，两只脚各对各的，负载电容在晶振外面', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { XI: 'XI', XO: 'XO', VDD: '+3V3', GND: 'GND' })
			.part('crystal', 'Y1', ['XO', 'XI'])
			.c('C2', '15pF', 'XI', 'GND')
			.c('C3', '15pF', 'XO', 'GND')
			.build();
		const board = new BoardBuilder(s).outline(-30, -20, 40, 20).place('U1', 0, 0, CHIP).place('Y1', 30, 10).place('C2', 30, -10).place('C3', 35, -10).build();
		const { moves } = plan(board, 'U1');
		const y1 = moves.find(m => m.ref === 'Y1')!;
		expect(y1).toMatchObject({ role: 'crystal' });
		expect(y1.x).toBeLessThan(-2.4);
		const caps = moves.filter(m => m.role === 'load-cap');
		expect(caps.map(c => c.ref).sort()).toEqual(['C2', 'C3']);
		for (const c of caps)
			expect(c.x).toBeLessThan(y1.x);
	});
});
