import { describe, expect, it } from 'vitest';
import { createAnalysisContext, resolveConfig, routingPlan } from '../src';
import { SnapshotBuilder } from './builder';

function circuit() {
	return new SnapshotBuilder()
		.ic('U1', { VIN: 'VBAT', GND: 'GND', SW: 'SW', FB: 'FB', BST: 'BST' }, { params: { 'Output Current': '2A' } })
		.part('inductor', 'L1', ['SW', '+3V3'])
		.r('R1', '100k', '+3V3', 'FB')
		.r('R2', '22k', 'FB', 'GND')
		.ic('U2', { VDD: '+3V3', GND: 'GND', DP: 'USB_DP', DM: 'USB_DM', XI: 'XI', XO: 'XO', ADC1: 'VSENSE', PA3: 'LED' }, { mpn: 'ESP32-S3-WROOM-1' })
		.part('crystal', 'Y1', ['XI', 'XO'], { params: { 'Load Capacitance': '12pF' } })
		.c('C1', '15pF', 'XI', 'GND')
		.c('C2', '15pF', 'XO', 'GND')
		.build();
}

const plan = (overrides = []) => routingPlan(createAnalysisContext(circuit(), resolveConfig({ rails: { VBAT: '12V' } })), overrides);
const cls = (p: ReturnType<typeof plan>, net: string) => p.nets.find(n => n.net === net)?.class;

describe('布线计划', () => {
	it('按电路认出差分对、开关节点、时钟、模拟、电源、地，差分最先布、地最后', () => {
		const p = plan();
		expect(p.pairs.map(x => x.nets)).toEqual([['USB_DP', 'USB_DM']]);
		expect(cls(p, 'USB_DP')).toBe('diff-pair');
		expect(p.nets.find(n => n.net === 'USB_DP')!.pair).toBe('USB_DM');
		expect(cls(p, 'XI')).toBe('clock');
		expect(cls(p, 'FB')).toBe('analog');
		expect(cls(p, 'VSENSE')).toBe('analog');
		expect(cls(p, 'GND')).toBe('ground');
		expect(cls(p, 'LED')).toBe('signal');
		expect(p.nets[0]!.class).toBe('diff-pair');
		expect(p.nets.at(-1)!.class).toBe('ground');
	});

	it('晶振串着限流电阻时，电阻到芯片那段也按时钟布；电阻后面还接着别的就不算', () => {
		const build = (extra: boolean) => {
			const b = new SnapshotBuilder()
				.ic('U1', { VDD: '+3V3', GND: 'GND', XIN: 'XA', XOUT: 'CHIP_B' })
				.part('crystal', 'Y1', ['XA', 'XB'])
				.r('R1', '1k', 'XB', 'CHIP_B');
			return (extra ? b.r('R2', '1k', 'CHIP_B', 'OTHER') : b).build();
		};
		const of = (extra: boolean) => cls(routingPlan(createAnalysisContext(build(extra), resolveConfig())), 'CHIP_B');
		expect(of(false)).toBe('clock');
		expect(of(true)).toBe('signal');
	});

	it('开关节点算吵的，时钟、模拟、差分算怕吵的，让出距离按 3W 原则跟着线宽走', () => {
		const p = plan();
		expect(p.noisy).toContain('SW');
		const sw = p.nets.find(n => n.net === 'SW')!;
		expect(sw.minWidth).toBeGreaterThan(0);
		expect(sw.minWidth).toBeLessThanOrEqual(sw.width);
		expect(p.nets.find(n => n.net === 'XI')!.minWidth).toBeUndefined();
		expect(p.sensitive).toEqual(expect.arrayContaining(['XI', 'FB', 'USB_DP']));
		expect(p.keepAway).toBeGreaterThanOrEqual(2 * p.defaults.width);
	});

	it('叠层是假设的（1.6mm 双面板）时差分阻抗线宽画不出来，退回信号线宽并说明', () => {
		const pair = plan().pairs[0]!;
		expect(pair.width).toBe(0.2);
		expect(pair.gap).toBeUndefined();
		expect(pair.lengthTolerance).toBeUndefined();
		expect(pair.why).toContain('length tolerance is not configured');
	});

	it('conservatively recognizes common interface pair names without inventing impedance, gap or skew', () => {
		const s = new SnapshotBuilder().part('connector', 'J1', ['USB_DP', 'USB_DM', 'CAN_H', 'CAN_L', '+3V3', '-3V3']).build();
		const p = routingPlan(createAnalysisContext(s, resolveConfig()));
		expect(p.pairs.map(pair => pair.nets)).toEqual([['CAN_H', 'CAN_L'], ['USB_DP', 'USB_DM']]);
		expect(p.pairs.every(pair => pair.gap === undefined && pair.lengthTolerance === undefined)).toBe(true);
		expect(p.pairs.every(pair => pair.why.includes('no impedance'))).toBe(true);
		expect(p.pairs.some(pair => pair.nets.includes('+3V3') || pair.nets.includes('-3V3'))).toBe(false);
	});

	it('名字带正负号、不知道电压的网络当电源，哪怕上面挂着检流放大器的输入', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { 'IN+': '+VBAT', 'IN-': 'SNS', 'VCC': '+3V3', 'GND': 'GND' })
			.r('R1', '0.01', '+VBAT', 'SNS')
			.build();
		const p = routingPlan(createAnalysisContext(s, resolveConfig()));
		expect(p.nets.find(n => n.net === '+VBAT')!.class).toBe('power');
	});

	it('板上还没有线时说明用了假设的线宽和过孔', () => {
		const p = plan();
		expect(p.defaults.width).toBe(0.2);
		expect(p.assumed.join(' ')).toContain('no tracks');
	});

	it('aI 或用户可以改类别、线宽，加差分对，指定铺铜', () => {
		const p = plan([
			{ net: 'LED', class: 'high-current', width: 0.5 },
			{ net: 'CAN_H', pairWith: 'CAN_L' },
			{ net: 'GND', pour: true },
		] as never);
		expect(p.nets.find(n => n.net === 'LED')).toMatchObject({ class: 'high-current', width: 0.5 });
		expect(p.pairs).toContainEqual(expect.objectContaining({
			nets: ['CAN_H', 'CAN_L'],
		}));
		expect(p.pairs.find(x => x.nets[0] === 'CAN_H')!.lengthTolerance).toBeUndefined();
		expect(p.pairs.find(x => x.nets[0] === 'CAN_H')!.why).toContain('length tolerance is unset');
		expect(p.pour).toEqual(['GND']);
	});

	it('允许显式缩窄低电流支路线宽，并识别配置的引脚角色', () => {
		const highLoadCtx = createAnalysisContext(circuit(), resolveConfig({ rails: { VBAT: '12V' }, loads: { '+3V3': '3A' } }));
		const base = routingPlan(highLoadCtx);
		const originalRail = base.nets.find(n => n.net === '+3V3')!;
		expect(originalRail.minWidth).toBeGreaterThan(0.5);

		const narrowed = routingPlan(highLoadCtx, [{ net: '+3V3', width: 0.25, minWidth: 0.2 }]);
		const rail = narrowed.nets.find(n => n.net === '+3V3')!;
		expect(rail.width).toBe(0.25);
		expect(rail.minWidth).toBe(0.2);
		expect(rail.why).toContain('narrowed below full-rail IPC estimate');

		const custom = new SnapshotBuilder()
			.ic('U1', { P1: 'SW_CUSTOM', P2: 'CLK_CUSTOM', P3: 'SENSE_CUSTOM', P4: 'GND' })
			.build();
		const byRole = routingPlan(createAnalysisContext(custom, resolveConfig({
			components: {
				U1: { pinRoles: { P1: 'switch', P2: 'clock', P3: 'analog' } },
			},
		})));
		expect(byRole.nets.find(n => n.net === 'SW_CUSTOM')?.class).toBe('switch-node');
		expect(byRole.nets.find(n => n.net === 'CLK_CUSTOM')?.class).toBe('clock');
		expect(byRole.nets.find(n => n.net === 'SENSE_CUSTOM')?.class).toBe('analog');
	});

	it('板上有密脚芯片：信号线和孔收细，电源线不跟着细；板上已经画了线就照画的来', () => {
		const fine = (pitch: number, tracks: object[] = [], vias: object[] = []) => {
			const snapshot = circuit();
			const pads = Array.from({ length: 24 }, (_, i) => ({ number: String(i + 1), x: i * pitch, y: 0, width: pitch / 2, height: 0.8, layer: 'top' }));
			snapshot.board = { components: [{ ref: 'U2', x: 0, y: 0, angle: 0, side: 'top', pads }], tracks, vias, pours: [], copperLayers: ['top', 'bottom'], copperThickness: { top: 0.035, bottom: 0.035 }, rules: { clearance: 0.152, track: { min: 0.127, default: 0.254 }, via: { diameter: 0.61, drill: 0.305, minDiameter: 0.5, minDrill: 0.3 } } } as never;
			return routingPlan(createAnalysisContext(snapshot, resolveConfig({ rails: { VBAT: '12V' } })));
		};
		const dense = fine(0.4);
		expect(dense.defaults).toMatchObject({ width: 0.1524, viaDiameter: 0.5, viaDrill: 0.3 });
		expect(dense.nets.find(n => n.net === '+3V3')!.width).toBeGreaterThanOrEqual(0.254);
		expect(fine(1.27).defaults).toMatchObject({ width: 0.254, viaDiameter: 0.61, viaDrill: 0.305 });
		expect(fine(0.4, [{ net: 'LED', layer: 'top', x1: 0, y1: 0, x2: 1, y2: 0, width: 0.3 }]).defaults.width).toBe(0.3);
		const via = (net: string) => ({ net, x: 0, y: 0, diameter: 0.61, drill: 0.305 });
		expect(fine(0.4, [], [via('GND'), via('GND')]).defaults.viaDiameter).toBe(0.5);
		expect(fine(0.4, [], [via('GND'), via('LED')]).defaults.viaDiameter).toBe(0.61);
	});
});
