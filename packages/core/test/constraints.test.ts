import { describe, expect, it } from 'vitest';
import { createAnalysisContext, designConstraints, edgeCoupledZdiff, ipc2221, resolveConfig, stackupOf, widthForCurrent, widthForZdiff } from '../src';
import { BoardBuilder, SnapshotBuilder } from './builder';

describe('叠层公式', () => {
	it('iPC-2221 反算线宽：1A、1oz 外层、温升 10°C 约 0.3mm，正反算对得上', () => {
		const w = widthForCurrent(1, 0.035, true, 10);
		expect(w).toBeCloseTo(0.3, 1);
		expect(ipc2221(w, 0.035, true, 10)).toBeCloseTo(1, 3);
	});

	it('90Ω 差分：四层板 0.2mm 介质能解出合理线宽，1.6mm 双面板做不到', () => {
		const four = { h: 0.2, er: 4.5, t: 0.035, assumed: [] };
		const w = widthForZdiff(four, 90)!;
		expect(w).toBeGreaterThan(0.1);
		expect(w).toBeLessThan(0.4);
		expect(edgeCoupledZdiff(four, w, w)).toBeCloseTo(90, 0);
		const two = stackupOf();
		expect(two.assumed).toContain('board 1.6mm');
		const wide = widthForZdiff(two, 90);
		expect(wide === undefined || wide > 1).toBe(true);
	});
});

describe('设计约束', () => {
	const circuit = () => new SnapshotBuilder()
		.ic('U1', { VIN: 'VBAT', GND: 'GND', VOUT: '+3V3' }, { params: { 'Output Voltage': '3.3V' } })
		.ic('U2', { VDD: '+3V3', GND: 'GND', DP: 'USB_DP', DM: 'USB_DM', XI: 'XI', XO: 'XO' }, { mpn: 'ESP32-S3-WROOM-1' })
		.part('crystal', 'Y1', ['XI', 'XO'], { params: { 'Load Capacitance': '12pF' } })
		.c('C1', '15pF', 'XI', 'GND')
		.c('C2', '15pF', 'XO', 'GND');
	const constraints = (s = circuit().build(), config = {}) => designConstraints(createAnalysisContext(s, resolveConfig(config)));

	it('电源轨按峰值电流给线宽和过孔数，没有 PCB 时说明用了哪些假设', () => {
		const c = constraints();
		const rail = c.widths.find(w => w.net === '+3V3')!;
		expect(rail.current).toBeCloseTo(0.5);
		expect(rail.outer).toBeCloseTo(widthForCurrent(0.5, 0.035, true, 10));
		expect(rail.vias).toBeGreaterThanOrEqual(1);
		expect(c.stackup.assumed).toEqual(['board 1.6mm', 'εr 4.5', '1oz outer copper']);
	});

	it('不知道电压的电源网络列出来，补上电压后就有间距', () => {
		expect(constraints().unknownVoltage).toEqual(['VBAT']);
		const c = constraints(circuit().build(), { rails: { VBAT: '24V' } });
		expect(c.unknownVoltage).toEqual([]);
		expect(c.spacing[0]).toMatchObject({ a: { volts: 24, nets: ['VBAT'] }, b: { volts: 0, nets: ['GND'] }, track: 0.05, pad: 0.25 });
	});

	it('uSB 差分对、晶振走线上限', () => {
		const c = constraints();
		expect(c.diffPairs).toMatchObject([{ nets: ['USB_DP', 'USB_DM'], target: 90 }]);
		const [y] = c.crystals;
		expect(y).toMatchObject({ ref: 'Y1', cl: 12e-12 });
		expect(y!.maxTrace).toBeGreaterThan(100);
	});

	it('有 PCB 时用板上的叠层和最常用的过孔孔径', () => {
		const s = new BoardBuilder(circuit().build()).via('+3V3', 0, 0, 0.4).via('+3V3', 1, 0, 0.4).via('GND', 2, 0, 0.3).build();
		s.board!.dielectric = { height: 0.2, permittivity: 4.4 };
		s.board!.copperThickness = { top: 0.035, bottom: 0.035 };
		const c = constraints(s);
		expect(c.viaDrill).toBe(0.4);
		expect(c.stackup).toMatchObject({ h: 0.2, er: 4.4, assumed: [] });
		expect(c.diffPairs[0]!.width).toBeGreaterThan(0.1);
	});
});
