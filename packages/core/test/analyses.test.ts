import type { Snapshot } from '@jlc-magpie/model';
import type { MagpieConfig } from '../src';
import { describe, expect, it } from 'vitest';
import { resolveConfig, review, routingPlan, voltageFromNetName } from '../src';
import { createAnalysisContext } from '../src/engine/analysis';
import { buck, SnapshotBuilder } from './builder';

function ctx(snapshot: Snapshot, config?: MagpieConfig) {
	return createAnalysisContext(snapshot, resolveConfig(config));
}

describe('voltageFromNetName', () => {
	it.each([
		['+3V3', 3.3],
		['VDD_1V8', 1.8],
		['+5V', 5],
		['+12V', 12],
		['3.3V', 3.3],
		['5V_USB', 5],
	])('%s → %d V', (net, v) => {
		expect(voltageFromNetName(net)?.value).toBeCloseTo(v);
	});

	it.each(['VIN', 'IN1_V', 'U7_RX', 'VBAT_ADC', 'CAN1_L', 'VCC5V'])('%s 没有电压', (net) => {
		expect(voltageFromNetName(net)).toBeUndefined();
	});
});

describe('regulators', () => {
	it('按查表的 Vref 和分压算出 Vout', () => {
		const [reg] = ctx(buck(new SnapshotBuilder(), 'U1', '+12V', '143k', '10.2k').build()).get('regulators');
		expect(reg?.vref?.source).toBe('table');
		expect(reg?.outputNet).toBe('+12V');
		expect(reg?.vout?.value).toBeCloseTo(12.016, 3);
	});

	it('查不到表时用"输出电压"下限当 Vref', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VIN: 'VIN', FB: 'FB', GND: 'GND' }, { mpn: 'UNKNOWN123', params: { 'Output Voltage': '600mV~5V' } })
			.r('R1', '453k', '+3V3', 'FB')
			.r('R2', '100k', 'FB', 'GND')
			.build();
		const [reg] = ctx(s).get('regulators');
		expect(reg?.vref).toMatchObject({ source: 'library', value: { value: 0.6 } });
		expect(reg?.vout?.value).toBeCloseTo(3.318, 3);
	});

	it('处理并联与串联的分压电阻', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VIN: 'VIN', FB: 'FB', GND: 'GND' }, { mpn: 'TPS54360BDDAR' })
			.r('R1', '100k', '+5V', '$mid')
			.r('R2', '20k', '$mid', 'FB')
			.r('R3', '20k', 'FB', 'GND')
			.r('R4', '20k', 'FB', 'GND')
			.build();
		const [reg] = ctx(s).get('regulators');
		expect(reg?.divider?.rTop).toBe(120e3);
		expect(reg?.divider?.rBottom).toBe(10e3);
		expect(reg?.divider?.top.map(c => c.ref)).toEqual(['R1', 'R2']);
		expect(reg?.vout?.value).toBeCloseTo(0.8 * 13);
	});

	it('固定输出版：ADJ 接地', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { 'VIN': '+5V', 'GND/ADJ': 'GND', 'VOUT': '+3V3' }, { mpn: 'AMS1117-3.3', params: { 'Output Voltage': '3.3V' } })
			.build();
		const [reg] = ctx(s).get('regulators');
		expect(reg).toMatchObject({ kind: 'fixed', inputNet: '+5V', outputNet: '+3V3', vout: { value: 3.3 } });
	});

	it('输入脚叫 VDD 的 LDO（SC6206）', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VDD: '+5V', VOUT: '+1.8V', GND: 'GND' }, { params: { 'Output Voltage': '1.8V', 'Voltage - Supply': '6V' } })
			.build();
		const [reg] = ctx(s).get('regulators');
		expect(reg).toMatchObject({ inputNet: '+5V', vinRange: { min: { value: 0 }, max: { value: 6 } } });
	});

	it('找不到分压时标记 no-divider', () => {
		const s = new SnapshotBuilder().ic('U1', { VIN: 'VIN', FB: 'FB', GND: 'GND' }, { mpn: 'TPS54360BDDAR' }).build();
		expect(ctx(s).get('regulators')[0]?.unresolved).toBe('no-divider');
	});

	it('支持按 components 配置覆盖非标稳压器 Vref、固定输出、禁用误判与引脚角色', () => {
		const s = new SnapshotBuilder()
			.part('connector', 'J1', ['+12V', 'COM_RET'])
			.ic('U1', { P_IN: '+12V', P_OUT: '+3V3', P_SET: 'SET_NET', P_GND: 'COM_RET' }, { mpn: 'CUSTOM-REG-X' })
			.r('R1', '30k', '+3V3', 'SET_NET')
			.r('R2', '10k', 'SET_NET', 'COM_RET')
			.ic('U2', { VDD_CAP: 'VCAP', VDD: '+3V3', GND: 'COM_RET' }, { mpn: 'CUSTOM-MCU' })
			.c('C1', '2.2uF', 'VCAP', 'COM_RET')
			.c('C2', '100nF', '+3V3', 'COM_RET')
			.build();
		const config: MagpieConfig = {
			components: {
				U1: {
					regulator: { vref: '0.825V', topology: 'linear' },
					pinRoles: { P_IN: 'supply', P_OUT: 'power-out', P_SET: 'feedback', P_GND: 'ground' },
				},
				U2: {
					pinRoles: { VDD_CAP: 'internal-bypass' },
				},
			},
		};
		const c = ctx(s, config);
		expect(c.get('topology').isGround('COM_RET')).toBe(true);
		const [reg] = c.get('regulators');
		expect(reg?.vout?.value).toBeCloseTo(3.3, 3);
		const report = review(s, { config });
		expect(report.findings.filter(f => f.ruleId === 'PWR-001' || f.ruleId === 'PWR-003')).toEqual([]);
		expect(ctx(s, { components: { U1: { regulator: false } } }).get('regulators')).toEqual([]);
	});
});

describe('rails', () => {
	it('优先级：配置 > 稳压器计算 > 网络名', () => {
		const s = buck(new SnapshotBuilder(), 'U1', '+12V', '143k', '10.2k').c('C1', '1uF', '+5V', 'GND').build();
		const rails = ctx(s, { rails: { '+5V': '5.1V' } }).get('rails');
		expect(rails.get('+12V')).toMatchObject({ source: 'regulator', nominal: { value: 12 } });
		expect(rails.get('+5V')).toMatchObject({ source: 'config', voltage: { value: 5.1 } });
		expect(rails.voltageOf('GND')?.value).toBe(0);
		expect(rails.voltageOf('VIN')).toBeUndefined();
	});
});

describe('loads 负载电流', () => {
	it('下游开关电源按功率折算到上游，线性的电流原样传', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VIN: '+12V', GND: 'GND', SW: 'SW1', VOUT: '+5V' }, { params: { 'Output Voltage': '5V' } })
			.ic('U2', { VIN: '+5V', GND: 'GND', VOUT: '+3V3' }, { params: { 'Output Voltage': '3.3V' } })
			.ic('U3', { VDD: '+3V3', GND: 'GND' }, { params: { 'Current - Supply': '100mA' } })
			.build();
		const budget = ctx(s).get('loads');
		expect(budget.rails.get('+3V3')).toMatchObject({ typ: 0.1, unknown: [] });
		expect(budget.rails.get('+5V')?.typ).toBeCloseTo(0.1);
		expect(budget.rails.get('+12V')?.typ).toBeCloseTo(0.049, 3);
	});

	it('多条轨的芯片算在电压高的那条；板外负载按网络配置', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VCC: '+5V', VIO: '+3V3', GND: 'GND' }, { mpn: 'TJA1051T/3' })
			.part('connector', 'J1', ['+12V', 'GND'])
			.build();
		const budget = ctx(s, { loads: { '+12V': { typ: '1A', peak: '3A' } } }).get('loads');
		expect(budget.rails.get('+5V')?.unknown.map(c => c.ref)).toEqual(['U1']);
		expect(budget.rails.get('+3V3')?.unknown).toEqual([]);
		expect(budget.rails.get('+12V')).toMatchObject({ typ: 1, peak: 3, unknown: [] });
	});
});

describe('彩灯接 USB 供电', () => {
	const strip = (cc: (b: SnapshotBuilder) => SnapshotBuilder, count = 16) => {
		let b = new SnapshotBuilder().add2('connector', 'J1', [['VBUS', 'VBUS'], ['GND', 'GND'], ['CC1', 'CC1'], ['CC2', 'CC2']]);
		b = cc(b);
		for (let i = 0; i < count; i++)
			b = b.add2('led', `LED${i + 1}`, [['DOUT', `D${i + 1}`], ['GND', 'GND'], ['DIN', `D${i}`], ['VDD', 'VBUS']]);
		return b.build();
	};
	const sink = (b: SnapshotBuilder) => b.r('R1', '5.1k', 'CC1', 'GND').r('R2', '5.1k', 'CC2', 'GND');

	it('接在 USB 座上的 VBUS 是 5V，每颗灯按 60mA 算进去，线宽跟着加宽', () => {
		const c = ctx(strip(sink));
		expect(c.get('rails').voltageOf('VBUS')?.value).toBe(5);
		expect(c.get('loads').rails.get('VBUS')).toMatchObject({ unknown: [] });
		expect(c.get('loads').rails.get('VBUS')!.peak).toBeCloseTo(0.96);
		const plan = routingPlan(c).nets.find(n => n.net === 'VBUS')!;
		expect(plan.class).toBe('high-current');
		expect(plan.width).toBeGreaterThan(0.25);
	});

	it('把 CC 接到芯片可能是 PD 诱骗，电压不猜', () => {
		const c = ctx(strip(b => b.ic('U1', { CC1: 'CC1', CC2: 'CC2', GND: 'GND' })));
		expect(c.get('rails').voltageOf('VBUS')).toBeUndefined();
	});

	it('没接数据脚的普通共阴彩灯不当成自带驱动的', () => {
		const s = sink(new SnapshotBuilder().add2('connector', 'J1', [['VBUS', 'VBUS'], ['GND', 'GND'], ['CC1', 'CC1'], ['CC2', 'CC2']]))
			.add2('led', 'LED1', [['R', 'VBUS'], ['G', 'G'], ['B', 'B'], ['K', 'GND']])
			.build();
		expect(ctx(s).get('loads').rails.get('VBUS')?.peak).toBe(0);
	});
});

describe('网络名里的电压', () => {
	const v = (name: string) => voltageFromNetName(name)?.value ?? null;

	it('常见写法', () => {
		expect([v('+3V3'), v('VCC_3V3'), v('3.3V'), v('+12V'), v('5V_USB'), v('V3P3'), v('1P8V')]).toEqual([3.3, 3.3, 3.3, 12, 5, 3.3, 1.8]);
	});

	it('负电源带符号', () => {
		expect([v('-5V'), v('NEG12V'), v('-3V3')]).toEqual([-5, -12, -3.3]);
	});

	it('跟电源有关的信号不算电源', () => {
		for (const name of ['EN_5V', 'PWM_5V', '3V3_EN', 'SENSE_12V', 'ADC_3V3', 'SDA_3V3', '5V_PG', 'VBUS_SENSE', '5VEN', 'V24.RX'])
			expect(v(name), name).toBeNull();
	});
});
