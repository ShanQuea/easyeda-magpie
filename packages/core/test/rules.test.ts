import type { Snapshot } from '@jlc-magpie/model';
import type { MagpieConfig } from '../src';
import { describe, expect, it } from 'vitest';
import { builtinRules, review } from '../src';
import { buck, SnapshotBuilder } from './builder';

function run(id: string, snapshot: Snapshot, config?: MagpieConfig) {
	const rule = builtinRules.find(r => r.id === id)!;
	return review(snapshot, { rules: [rule], config }).findings;
}

describe('pWR-001 输出电压', () => {
	it('分压算错时报错', () => {
		const [f, ...rest] = run('PWR-001', buck(new SnapshotBuilder(), 'U1', '+3V3', '200k', '100k').build());
		expect(rest).toHaveLength(0);
		expect(f).toMatchObject({ severity: 'error', confidence: 'computed', nets: ['+3V3'] });
		expect(f?.refs).toEqual(['U1', 'U1_RT', 'U1_RB']);
		expect(f?.text.zh).toContain('2.4V');
		expect(f?.fix?.actions).toEqual([{ kind: 'changeValue', ref: 'U1_RT', value: { value: 316e3, unit: 'Ω' } }]);
		expect(f?.fix?.text.zh).toContain('E96');
	});

	it('串并联分压不给自动改法', () => {
		const s = buck(new SnapshotBuilder(), 'U1', '+3V3', '200k', '100k')
			.r('U1_RB2', '100k', 'FB_U1', 'GND')
			.build();
		const [f] = run('PWR-001', s);
		expect(f).toBeDefined();
		expect(f?.fix).toBeUndefined();
	});

	it('在容差内不报', () => {
		expect(run('PWR-001', buck(new SnapshotBuilder(), 'U1', '+12V', '143k', '10.2k').build())).toEqual([]);
	});

	it('没找到分压时给提示', () => {
		const s = new SnapshotBuilder().ic('U1', { VIN: 'VIN', FB: 'FB1', GND: 'GND' }, { mpn: 'TPS54360BDDAR' }).build();
		expect(run('PWR-001', s)[0]).toMatchObject({ severity: 'info', nets: ['FB1'] });
	});
});

describe('pWR-003 电源脚没有供电', () => {
	const typo = () => new SnapshotBuilder()
		.part('connector', 'J1', ['+5V', 'GND'])
		.ic('U1', { VDD: '+5V', VOUT: '+1.8V', GND: 'GND' }, { params: { 'Output Voltage': '1.8V', 'Voltage - Supply': '6V' } })
		.ic('U2', { 'VDD': '1.8V', 'VLED+': 'LED_U2', 'GND': 'GND' })
		.ic('U3', { VDD: '1.8V', GND: 'GND' })
		.c('C1', '100nF', '1.8V', 'GND');

	it('网络上只有别的芯片电源脚和电容', () => {
		const findings = run('PWR-003', typo().build());
		expect(findings).toHaveLength(2);
		expect(findings[0]).toMatchObject({ severity: 'error', nets: ['1.8V'] });
		expect(findings[0]?.refs).toEqual(['U2', 'U3', 'C1']);
		expect(findings[1]?.text.zh).toContain('VLED+ 接在 LED_U2，这个网络上没有接任何别的东西');
	});

	it('稳压器输出、连接器、经电阻引来的都算有电', () => {
		const s = typo()
			.r('R1', '0R', '+1.8V', '1.8V')
			.part('connector', 'J2', ['LED_U2', 'GND'])
			.build();
		expect(run('PWR-003', s)).toEqual([]);
	});

	it('配置里写了电压的网络算有电', () => {
		expect(run('PWR-003', typo().build(), { rails: { '1.8V': '1.8V', 'LED_U2': '5V' } })).toEqual([]);
	});

	it('电源脚悬空', () => {
		const s = new SnapshotBuilder().ic('U1', { VDD: '', GND: 'GND', SDA: 'SDA' }).build();
		expect(run('PWR-003', s)[0]).toMatchObject({ severity: 'warning', refs: ['U1'] });
	});

	it('仅豁免已确认的旁路脚与对地电容组成的独立网络', () => {
		const make = () => new SnapshotBuilder().ic('U1', { VCC: 'BYPASS', GND: 'GND' }, { lcsc: 'C1234' }).c('C1', '100nF', 'BYPASS', 'GND');
		const config = { rules: { 'PWR-003': { options: { internalBypass: ['C1234.1'] } } } };
		expect(run('PWR-003', make().build())).toHaveLength(1);
		expect(run('PWR-003', make().build(), config)).toEqual([]);
		expect(run('PWR-003', make().ic('U2', { VDD: 'BYPASS', GND: 'GND' }).build(), config)).toHaveLength(1);
	});
	it('电机驱动芯片自己稳出来的 AVDD 只接电容是对的，别的芯片照查', () => {
		const board = (mpn: string) => new SnapshotBuilder().ic('U4', { VM: 'VM', AVDD: 'AVDD', GND: 'GND' }, { mpn }).c('C25', '1uF', 'AVDD', 'GND').part('connector', 'J1', ['VM', 'GND']).build();
		expect(run('PWR-003', board('DRV8316CTRGFR'))).toEqual([]);
		expect(run('PWR-003', board('ADS1115IDGSR'))).toHaveLength(1);
	});
	it('降压芯片的 VCC 只接一颗电容是对的；没有开关脚的芯片照查', () => {
		const board = (sw: string) => new SnapshotBuilder().ic('U2', { VIN: '12V', [sw]: 'BUCK_SW', VCC: 'BUCK_VCC', GND: 'GND' }, { mpn: 'MP2315GJ-Z' }).c('C6', '100nF', 'BUCK_VCC', 'GND').part('connector', 'J1', ['12V', 'GND']).build();
		const about = (sw: string) => run('PWR-003', board(sw)).filter(f => f.nets.includes('BUCK_VCC'));
		expect(about('SW')).toEqual([]);
		expect(about('OUT')).toHaveLength(1);
	});
});

describe('nET-001 近似网络名', () => {
	it('1.8V 和 +1.8V、3V3 和 3.3V 算同一个', () => {
		const s = new SnapshotBuilder()
			.c('C1', '100nF', '1.8V', 'GND')
			.c('C2', '100nF', '+1.8V', 'GND')
			.c('C3', '100nF', '3V3', 'GND')
			.c('C4', '100nF', '+3.3V', 'GND')
			.build();
		const findings = run('NET-001', s);
		expect(findings.map(f => f.nets)).toEqual([['+1.8V', '1.8V'], ['+3.3V', '3V3']]);
	});

	it('差分、正负极不算', () => {
		const s = new SnapshotBuilder()
			.part('connector', 'J1', ['MIC+', 'MIC-', 'USB_D+', 'USB_D-'])
			.build();
		expect(run('NET-001', s)).toEqual([]);
	});
});

describe('pWR-002 输入范围', () => {
	it('库里只写一个数的当上限，不当下限（XC6206 的 8V）', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VIN: '+5V', VOUT: '+3.3V', VSS: 'GND' }, { params: { 'Output Voltage': '3.3V', 'Voltage - Supply': '8V' } })
			.build();
		expect(run('PWR-002', s)).toEqual([]);
		expect(run('PWR-002', s, { rails: { '+5V': '9V' } })[0]).toMatchObject({ severity: 'error' });
	});

	it('输入超过上限报错', () => {
		const s = buck(new SnapshotBuilder(), 'U1', '+5V', '53.6k', '10.2k', '+72V').build();
		expect(run('PWR-002', s)[0]).toMatchObject({ severity: 'error', confidence: 'heuristic' });
	});

	it('来自配置的电压是 computed', () => {
		const s = buck(new SnapshotBuilder(), 'U1', '+5V', '53.6k', '10.2k').build();
		expect(run('PWR-002', s, { rails: { VIN: '3V' } })[0]).toMatchObject({ severity: 'warning', confidence: 'computed' });
	});

	it('电压未知不报', () => {
		expect(run('PWR-002', buck(new SnapshotBuilder(), 'U1', '+5V', '53.6k', '10.2k').build())).toEqual([]);
	});
});

describe('dEC-001 去耦', () => {
	const mcu = () => new SnapshotBuilder().ic('U1', { VDD: '+3V3', VDDA: 'VDDA', VSS: 'GND', VCAP: 'VCAP', PA0: 'X' });

	it('电源网络上没有电容', () => {
		const findings = run('DEC-001', mcu().c('C1', '100nF', '+3V3', 'GND').build());
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ severity: 'warning', nets: ['VDDA'] });
	});

	it('只有大电容时给提示', () => {
		const findings = run('DEC-001', mcu().c('C1', '100nF', 'VDDA', 'GND').c('C2', '22uF', '+3V3', 'GND').build());
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ severity: 'info', refs: ['U1', 'C2'] });
	});

	it('电容不接地不算', () => {
		expect(run('DEC-001', mcu().c('C1', '100nF', 'VDDA', 'GND').c('C2', '100nF', '+3V3', 'X').build())[0]?.nets).toEqual(['+3V3']);
	});
});

describe('pU-001 I2C 上拉', () => {
	const bus = () => new SnapshotBuilder()
		.ic('U1', { SCL: 'I2C1_SCL', SDA: 'I2C1_SDA', VDD: '+3V3' })
		.ic('U2', { SCL: 'I2C1_SCL', SDA: 'I2C1_SDA', VDD: '+3V3' });

	it('缺上拉', () => {
		const findings = run('PU-001', bus().r('R1', '4.7k', 'I2C1_SCL', '+3V3').build());
		expect(findings.map(f => f.nets[0])).toEqual(['I2C1_SDA']);
	});

	it('上拉到没标电压的 VCC 也算', () => {
		expect(run('PU-001', bus().r('R1', '4.7k', 'I2C1_SCL', 'VCC').r('R2', '4.7k', 'I2C1_SDA', 'VCC').build())).toEqual([]);
	});

	it('上拉太大，100kHz 上升沿都不够', () => {
		const findings = run('PU-001', bus().r('R1', '4.7k', 'I2C1_SCL', '+3V3').r('R2', '100k', 'I2C1_SDA', '+3V3').build());
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ severity: 'warning', refs: ['R2'] });
	});

	it('两个器件挂 10k 跑 400kHz 也够，不报', () => {
		expect(run('PU-001', bus().r('R1', '10k', 'I2C1_SCL', '+3V3').r('R2', '10k', 'I2C1_SDA', '+3V3').build())).toEqual([]);
	});

	it('只有 400kHz 不够时是提示，配置了速率就按速率判断', () => {
		const s = bus().ic('U3', { SCL: 'I2C1_SCL', SDA: 'I2C1_SDA' }).ic('U4', { SCL: 'I2C1_SCL', SDA: 'I2C1_SDA' }).r('R1', '10k', 'I2C1_SCL', '+3V3').r('R2', '4.7k', 'I2C1_SDA', '+3V3').build();
		expect(run('PU-001', s)).toMatchObject([{ severity: 'info', refs: ['R1'] }]);
		expect(run('PU-001', s, { rules: { 'PU-001': { options: { speed: 'fast' } } } })).toMatchObject([{ severity: 'warning', refs: ['R1'] }]);
		expect(run('PU-001', s, { rules: { 'PU-001': { options: { speed: 'standard' } } } })).toEqual([]);
	});

	it('多颗上拉并联后太小', () => {
		const findings = run('PU-001', bus().r('R1', '2.2k', 'I2C1_SCL', '+3V3').r('R3', '1.5k', 'I2C1_SCL', '+3V3').r('R2', '4.7k', 'I2C1_SDA', '+3V3').build());
		expect(findings).toMatchObject([{ refs: ['R1', 'R3'], nets: ['I2C1_SCL'] }]);
	});
});

describe('dRT-001 电容耐压', () => {
	const cap = (rated: string, net: string, tc = 'X7R') => new SnapshotBuilder().c('C1', '10uF', net, 'GND', { params: { 'Voltage Rating': rated, 'Temperature Coefficient': tc } });

	it('超过额定值是错误', () => {
		expect(run('DRT-001', cap('10V', '+12V').build())[0]?.severity).toBe('error');
	});

	it('超过降额比例是警告', () => {
		expect(run('DRT-001', cap('16V', '+12V').build())[0]?.severity).toBe('warning');
	});

	it('计算误差范围内不报', () => {
		const s = buck(new SnapshotBuilder(), 'U1', '+5V', '53.6k', '10.2k')
			.c('C1', '47uF', '+5V', 'GND', { params: { 'Voltage Rating': '10V', 'Temperature Coefficient': 'X5R' } })
			.build();
		expect(run('DRT-001', s)).toEqual([]);
	});

	it('可以只覆盖一种类型的降额比例', () => {
		expect(run('DRT-001', cap('16V', '+12V').build(), { rules: { 'DRT-001': { options: { ratio: { ceramic: 0.8 } } } } })).toEqual([]);
	});

	it('电压未知不报', () => {
		expect(run('DRT-001', cap('10V', 'VIN').build())).toEqual([]);
	});
});

describe('bOM-001 同规格合并', () => {
	const caps = (vin?: string) => new SnapshotBuilder()
		.c('C1', '100nF', '+3V3', 'GND', { lcsc: 'C1591', partClass: 'basic', params: { 'Voltage Rating': '50V', 'Temperature Coefficient': 'X7R' } })
		.c('C2', '100nF', '+3V3', 'GND', { lcsc: 'C1591', partClass: 'basic', params: { 'Voltage Rating': '50V', 'Temperature Coefficient': 'X7R' } })
		.c('C3', '100nF', vin ?? 'VIN', 'GND', { lcsc: 'C113803', partClass: 'extended', params: { 'Voltage Rating': '100V', 'Temperature Coefficient': 'X7R' } })
		.build();

	it('电压未知时保守地选高耐压料，并给出提示', () => {
		const [f] = run('BOM-001', caps());
		expect(f?.text.zh).toContain('可统一为 C113803');
		expect(f?.text.zh).toContain('C3 的工作电压未知');
		expect(f?.fix).toBeUndefined();
	});

	it('电压已知且低耐压够用时选用量多的基础库料', () => {
		const [f] = run('BOM-001', caps(), { rails: { VIN: '24V' } });
		expect(f?.text.zh).toContain('可统一为 C1591（基础库）');
		expect(f?.text.zh).not.toContain('未知');
		expect(f?.fix?.actions).toEqual([{ kind: 'usePart', refs: ['C3'], lcsc: 'C1591' }]);
	});

	it('介质不同不合并', () => {
		const s = new SnapshotBuilder()
			.c('C1', '100nF', 'A', 'GND', { lcsc: 'C1', params: { 'Temperature Coefficient': 'X7R' } })
			.c('C2', '100nF', 'A', 'GND', { lcsc: 'C2', params: { 'Temperature Coefficient': 'X5R' } })
			.build();
		expect(run('BOM-001', s)).toEqual([]);
	});

	it('精度互有高低时只列出不推荐', () => {
		const s = new SnapshotBuilder()
			.r('R1', '10k', 'A', 'B', { lcsc: 'C1', footprint: '0603', params: { 'Tolerance': '±1%', 'Power(Watts)': '100mW' } })
			.r('R2', '10k', 'A', 'B', { lcsc: 'C2', footprint: '0603', params: { 'Tolerance': '±5%', 'Power(Watts)': '250mW' } })
			.build();
		expect(run('BOM-001', s)[0]?.text.zh).toContain('需人工判断');
	});
});

describe('bOM-002 贴片物料', () => {
	it('统计扩展库种类并估算换料费', () => {
		const s = new SnapshotBuilder()
			.c('C1', '1uF', 'A', 'GND', { lcsc: 'C10', partClass: 'extended' })
			.c('C2', '1uF', 'A', 'GND', { lcsc: 'C10', partClass: 'extended' })
			.c('C3', '2uF', 'A', 'GND', { lcsc: 'C11', partClass: 'extended' })
			.c('C4', '3uF', 'A', 'GND', { lcsc: 'C12', partClass: 'basic' })
			.build();
		const [f] = run('BOM-002', s, { rules: { 'BOM-002': { options: { feePerKind: 3 } } } });
		expect(f?.text.zh).toBe('共 2 种扩展库物料（3 个器件），预计换料费约 ¥6。用量最多的：C10×2, C11×1');
	});

	it('缺立创编号', () => {
		const [f] = run('BOM-002', new SnapshotBuilder().c('C1', '1uF', 'A', 'GND').build());
		expect(f).toMatchObject({ severity: 'warning', refs: ['C1'] });
	});
});

describe('bOM-003 基础库平替', () => {
	const alt = (lcsc: string, params: Record<string, string>) => ({ lcsc, partClass: 'basic' as const, stock: 1e6, params });
	const x7r16 = alt('C1525', { 'Capacitance': '100nF', 'Voltage Rating': '16V', 'Temperature Coefficient': 'X7R', 'Tolerance': '±10%' });
	const cap = (net: string, params: Record<string, string>, alternatives = [x7r16]) => new SnapshotBuilder()
		.c('C1', '100nF', net, 'GND', { lcsc: 'C9', partClass: 'extended', footprint: '0402', params, alternatives })
		.c('C2', '100nF', net, 'GND', { lcsc: 'C9', partClass: 'extended', footprint: '0402', params, alternatives })
		.build();
	const x7r50 = { 'Voltage Rating': '50V', 'Temperature Coefficient': 'X7R', 'Tolerance': '±10%' };

	it('耐压按实际电压加降额够用就给换料', () => {
		const findings = run('BOM-003', cap('+5V', x7r50));
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ refs: ['C1', 'C2'], fix: { actions: [{ kind: 'usePart', refs: ['C1', 'C2'], lcsc: 'C1525' }] } });
	});

	it('耐压不够、介质变差、电压未知都不换', () => {
		expect(run('BOM-003', cap('+12V', x7r50))).toEqual([]);
		expect(run('BOM-003', cap('+5V', x7r50, [alt('C1', { 'Voltage Rating': '50V', 'Temperature Coefficient': 'Y5V', 'Tolerance': '±10%' })]))).toEqual([]);
		expect(run('BOM-003', cap('VX', { 'Temperature Coefficient': 'X7R' }))).toEqual([]);
	});

	it('电阻精度不能降', () => {
		const res = (tol: string) => new SnapshotBuilder()
			.r('R1', '4.7k', 'A', 'B', { lcsc: 'C9', partClass: 'extended', footprint: '0603', params: { Tolerance: '±1%' }, alternatives: [alt('C23162', { Resistance: '4.7kΩ', Tolerance: tol })] })
			.build();
		expect(run('BOM-003', res('±5%'))).toEqual([]);
		expect(run('BOM-003', res('±1%'))[0]?.fix?.actions).toEqual([{ kind: 'usePart', refs: ['R1'], lcsc: 'C23162' }]);
	});
});

describe('bOM-004 供货', () => {
	const part = (ref: string, lcsc: string, supply: { found: boolean; stock?: number }) => [ref, lcsc, supply] as const;
	it('下架、缺货、库存低', () => {
		const b = new SnapshotBuilder();
		for (const [ref, lcsc, supply] of [part('U1', 'C1', { found: false }), part('U2', 'C2', { found: true, stock: 0 }), part('U3', 'C3', { found: true, stock: 20 }), part('U4', 'C4', { found: true, stock: 5000 })])
			b.ic(ref, { VDD: '+3V3' }, { lcsc, supply });
		const findings = run('BOM-004', b.build());
		expect(findings.map(f => [f.refs[0], f.severity])).toEqual([['U1', 'warning'], ['U2', 'warning'], ['U3', 'info']]);
	});
});

describe('bOM-005 没有封装', () => {
	it('同编号的合成一条带换料修复，没编号的单列，网表没说的不管', () => {
		const findings = run('BOM-005', new SnapshotBuilder()
			.r('R6', '4.7k', 'SDA', '+3V3', { lcsc: 'C23162', hasFootprint: false })
			.r('R7', '4.7k', 'SCL', '+3V3', { lcsc: 'C23162', hasFootprint: false })
			.r('R8', '4.7k', 'SCL', '+3V3', { lcsc: 'C23162', hasFootprint: true })
			.part('connector', 'J1', ['+3V3', 'GND'], { hasFootprint: false })
			.r('R9', '4.7k', 'SCL', '+3V3')
			.build());
		expect(findings.map(f => f.refs)).toEqual([['R6', 'R7'], ['J1']]);
		expect(findings[0]!.fix!.actions).toEqual([{ kind: 'usePart', refs: ['R6', 'R7'], lcsc: 'C23162' }]);
		expect(findings[1]!.fix).toBeUndefined();
	});
});

describe('lED-001 限流', () => {
	const led = (b: SnapshotBuilder, ref: string, a: string, k: string, params: Record<string, string> = {}) =>
		b.add2('led', ref, [['A', a], ['K', k]], params);

	it('没有电阻直接跨在电源和地上报错', () => {
		const [f] = run('LED-001', led(new SnapshotBuilder(), 'LED1', '+3V3', 'GND').build());
		expect(f).toMatchObject({ severity: 'error', refs: ['LED1'] });
	});

	it('按参数里的 Vf 和额定电流算，过流报警，正常不报', () => {
		const params = { 'Voltage - Forward(Vf)': '1.8V~2.2V', 'Forward Current': '20mA' };
		const hot = led(new SnapshotBuilder(), 'LED1', 'A1', 'GND', params).r('R1', '100', '+5V', 'A1').build();
		const [f] = run('LED-001', hot);
		expect(f).toMatchObject({ severity: 'warning', confidence: 'computed', refs: ['LED1', 'R1'] });
		expect(f?.text.zh).toContain('30mA');
		expect(run('LED-001', led(new SnapshotBuilder(), 'LED1', 'A1', 'GND', params).r('R1', '1k', '+5V', 'A1').build())).toEqual([]);
	});

	it('电阻在阴极一侧也认；电压低于 Vf 提示不亮', () => {
		const s = led(new SnapshotBuilder(), 'LED1', '+3V3', 'K1', { 'Illumination Color': '白色' }).r('R1', '10', 'K1', 'GND').build();
		expect(run('LED-001', s)[0]).toMatchObject({ refs: ['LED1', 'R1'] });
		const dim = led(new SnapshotBuilder(), 'LED2', 'A2', 'GND', { 'Illumination Color': '蓝色' }).r('R2', '1k', '+3V3', 'A2').build();
		expect(run('LED-001', dim)).toEqual([]);
		const off = led(new SnapshotBuilder(), 'LED3', 'A3', 'GND', { 'Illumination Color': '蓝色' }).r('R3', '1k', '+1.8V', 'A3').build();
		expect(run('LED-001', off)[0]).toMatchObject({ severity: 'info' });
	});

	it('iO 驱动的不算', () => {
		const s = led(new SnapshotBuilder(), 'LED1', 'IO4', 'GND').ic('U1', { GPIO4: 'IO4', VDD: '+3V3' }).build();
		expect(run('LED-001', s)).toEqual([]);
	});
});

describe('pWR-004 使能脚', () => {
	const ldo = (en: string) => new SnapshotBuilder()
		.ic('U1', { VIN: '+5V', GND: 'GND', VOUT: '+3V3', EN: en }, { params: { 'Output Voltage': '3.3V' } })
		.c('C1', '1uF', '+5V', 'GND');

	it('悬空、只连自己报警，接地报错，接输入不报', () => {
		expect(run('PWR-004', ldo('').build())[0]).toMatchObject({ severity: 'warning' });
		expect(run('PWR-004', ldo('EN_LDO').build())[0]).toMatchObject({ severity: 'warning', nets: ['EN_LDO'] });
		expect(run('PWR-004', ldo('GND').build())[0]).toMatchObject({ severity: 'error' });
		expect(run('PWR-004', ldo('+5V').build())).toEqual([]);
	});
});

describe('mOS-001 栅极下拉', () => {
	const fet = (b: SnapshotBuilder) => b
		.ic('U1', { VDD: '+3V3', IO5: 'PUMP_EN' })
		.add2('transistor', 'Q1', [['G', 'PUMP_EN'], ['S', 'GND'], ['D', 'PUMP-']]);

	it('iO 直接驱动没有下拉报警，有下拉不报', () => {
		expect(run('MOS-001', fet(new SnapshotBuilder()).build())[0]).toMatchObject({ refs: ['Q1', 'U1'], nets: ['PUMP_EN'] });
		expect(run('MOS-001', fet(new SnapshotBuilder()).r('R1', '100k', 'PUMP_EN', 'GND').build())).toEqual([]);
	});

	it('串了栅极电阻，下拉在 IO 一侧也算；栅极接电源轨的电平转换不管', () => {
		const series = new SnapshotBuilder()
			.ic('U1', { VDD: '+3V3', IO5: 'IO5' })
			.r('R1', '100', 'IO5', 'G1')
			.r('R2', '10k', 'IO5', 'GND')
			.add2('transistor', 'Q1', [['G', 'G1'], ['S', 'GND'], ['D', 'LOAD']])
			.build();
		expect(run('MOS-001', series)).toEqual([]);
		const shifter = new SnapshotBuilder()
			.ic('U1', { VDD: '+3V3', SDA: 'SDA' })
			.add2('transistor', 'Q1', [['G', '+3V3'], ['S', 'SDA'], ['D', 'SDA_5V']])
			.build();
		expect(run('MOS-001', shifter)).toEqual([]);
	});
});

describe('xTAL-001 负载电容', () => {
	it('一边缺电容就报，有源晶振不查', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VDD: '+3V3', OSC_IN: 'XI', OSC_OUT: 'XO' })
			.add2('crystal', 'Y1', [['1', 'XI'], ['2', 'GND'], ['3', 'XO'], ['4', 'GND']])
			.c('C1', '20pF', 'XI', 'GND')
			.build();
		expect(run('XTAL-001', s)[0]).toMatchObject({ refs: ['Y1'], nets: ['XO'] });
		const osc = new SnapshotBuilder().add2('crystal', 'X1', [['VDD', '+3V3'], ['GND', 'GND'], ['OUT', 'CLK'], ['EN', 'OSC_EN']]).build();
		expect(run('XTAL-001', osc)).toEqual([]);
	});
});

describe('nET-002 单脚网络', () => {
	it('有名字的网络只连一个脚报警，自动网络名不管', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { VDD: '+3V3', GND: 'GND', INT: 'IMU_INT', NC: '$1N5' })
			.c('C1', '100nF', '+3V3', 'GND')
			.build();
		const findings = run('NET-002', s);
		expect(findings.map(f => f.nets)).toEqual([['IMU_INT']]);
	});
});

describe('电源轨按模块引脚名推电压', () => {
	it('vCC 接着开发板的 3V3 脚就当 3.3V', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { '3V3': 'VCC', 'GND': 'GND' })
			.c('C1', '100nF', 'VCC', 'GND', { params: { 'Voltage Rated': '4V' } })
			.build();
		expect(run('DRT-001', s)[0]?.text.zh).toContain('3.3V');
	});
});

describe('pWR-005 线性稳压器发热', () => {
	const ldo = (vin: string, pkg: string, extra: Record<string, string> = {}) => new SnapshotBuilder()
		.ic('U1', { VIN: vin, GND: 'GND', VOUT: '+3V3' }, { mpn: 'AMS1117-3.3', footprint: pkg, params: { 'Output Voltage': '3.3V', 'Output Current': '1A', ...extra } })
		.ic('U2', { VDD: '+3V3', GND: 'GND', IO0: 'X' }, { mpn: 'ESP32-S3-WROOM-1' });

	it('12V 降到 3.3V 带 ESP32，SOT-223 也扛不住', () => {
		const [f] = run('PWR-005', ldo('+12V', 'SOT-223-3_L6.5-W3.4').build());
		expect(f).toMatchObject({ severity: 'error', confidence: 'computed', refs: ['U1'], nets: ['+12V', '+3V3'] });
		expect(f?.text.zh).toContain('134°C');
	});

	it('结温上限取器件参数，标的是环境温度时不用', () => {
		expect(run('PWR-005', ldo('+12V', 'SOT-223', { 'Operating Temperature': '-40℃~+150℃@(TJ)' }).build())[0]).toMatchObject({ severity: 'warning' });
		expect(run('PWR-005', ldo('+12V', 'SOT-223', { 'Operating Temperature': '-40℃~+85℃@(Ta)' }).build())[0]?.text.zh).toContain('上限 125°C');
	});

	it('5V 降 3.3V 不报；开关稳压不管', () => {
		expect(run('PWR-005', ldo('+5V', 'SOT-223').build())).toEqual([]);
		const buckBoard = ldo('+12V', 'SOT-223').build();
		buckBoard.components[0]!.pins.push({ number: '9', name: 'SW', net: 'SW1' });
		expect(run('PWR-005', buckBoard)).toEqual([]);
	});

	it('估不出电流的芯片写进提示，配置里填了电流就用配置', () => {
		const s = ldo('+12V', 'SOT-23').ic('U3', { VDD: '+3V3', GND: 'GND' }, { mpn: 'XYZ123' }).build();
		expect(run('PWR-005', s)[0]?.text.zh).toContain('U3 的耗电没有数据');
		const cool = run('PWR-005', ldo('+5V', 'SOT-23').build(), { loads: { U2: '10mA' } });
		expect(cool).toEqual([]);
	});
});

describe('pWR-006 稳压器带不动负载', () => {
	it('峰值超额定报警，平均也超报错', () => {
		const base = (current: string) => new SnapshotBuilder()
			.ic('U1', { VIN: '+5V', GND: 'GND', VOUT: '+3V3' }, { mpn: 'XC6206P332MR', params: { 'Output Voltage': '3.3V', 'Output Current': current } })
			.ic('U2', { VDD: '+3V3', GND: 'GND' }, { mpn: 'ESP32-C3-MINI-1' })
			.build();
		const [peak] = run('PWR-006', base('250mA'));
		expect(peak).toMatchObject({ severity: 'warning', nets: ['+3V3'] });
		expect(peak?.text.zh).toContain('峰值约 350mA');
		expect(run('PWR-006', base('80mA'))[0]?.severity).toBe('error');
		expect(run('PWR-006', base('500mA'))).toEqual([]);
	});
});

describe('uSB-001 Type-C CC 下拉', () => {
	const typec = (cc1: string, cc2: string) => new SnapshotBuilder()
		.add2('connector', 'J1', [['VBUS', 'VBUS'], ['GND', 'GND'], ['CC1', cc1], ['CC2', cc2], ['DP1', 'USB_DP'], ['DN1', 'USB_DN']]);

	it('各自 5.1k 下拉不报；共用一颗报错；缺一颗报错；阻值不对报', () => {
		expect(run('USB-001', typec('CC1', 'CC2').r('R1', '5.1k', 'CC1', 'GND').r('R2', '5.1k', 'CC2', 'GND').build())).toEqual([]);
		expect(run('USB-001', typec('CC', 'CC').r('R1', '5.1k', 'CC', 'GND').build())[0]?.text.zh).toContain('共用一颗下拉');
		expect(run('USB-001', typec('CC1', 'CC2').r('R1', '5.1k', 'CC1', 'GND').build())[0]).toMatchObject({ nets: ['CC2'] });
		expect(run('USB-001', typec('CC1', 'CC2').r('R1', '10k', 'CC1', 'GND').r('R2', '5.1k', 'CC2', 'GND').build())[0]?.text.zh).toContain('10kΩ');
	});

	it('接 PD 控制器、上拉做供电方的不管', () => {
		const pd = typec('CC1', 'CC2').ic('U1', { CC1: 'CC1', CC2: 'CC2', VDD: '+3V3' }).build();
		expect(run('USB-001', pd)).toEqual([]);
		const source = typec('CC1', 'CC2').r('R1', '56k', 'CC1', 'VBUS').r('R2', '56k', 'CC2', 'VBUS').build();
		expect(run('USB-001', source)).toEqual([]);
	});
});

describe('uSB-002 全速 D+ 上拉', () => {
	const board = (mpn = 'STM32F103C8T6TR') => new SnapshotBuilder()
		.add2('connector', 'J1', [['VBUS', '+5V'], ['DP1', 'USB_DP'], ['DN1', 'USB_DN'], ['GND', 'GND']])
		.ic('U1', { PA12: 'USB_DP', PA11: 'USB_DN', VDD: '+3V3', VSS: 'GND' }, { mpn });

	it('f103 没接上拉报错，接 1.5k 到 3.3V 不报', () => {
		expect(run('USB-002', board().build())[0]).toMatchObject({ refs: ['U1', 'J1'], nets: ['USB_DP'] });
		expect(run('USB-002', board().r('R1', '1.5k', 'USB_DP', '+3V3').build())).toEqual([]);
	});

	it('串联电阻后面的上拉、接 GPIO 的上拉都算；阻值不对提示', () => {
		const series = new SnapshotBuilder()
			.add2('connector', 'J1', [['DP1', 'DP_C'], ['GND', 'GND']])
			.r('R1', '22', 'DP_C', 'USB_DP')
			.r('R2', '1.5k', 'USB_DP', 'PA8')
			.ic('U1', { PA12: 'USB_DP', PA8: 'PA8', VDD: '+3V3' }, { mpn: 'STM32F103C8T6' });
		expect(run('USB-002', series.build())).toEqual([]);
		expect(run('USB-002', board().r('R1', '10k', 'USB_DP', '+3V3').build())[0]?.text.zh).toContain('10kΩ');
	});

	it('内部有上拉的芯片不查', () => {
		expect(run('USB-002', board('STM32F072CBT6').build())).toEqual([]);
	});
});

describe('uSB-003 STM32 从 USB 烧程序', () => {
	const board = (mpn = 'STM32G431C8T6') => new SnapshotBuilder()
		.add2('connector', 'J1', [['DP1', 'USB_DP'], ['GND', 'GND']])
		.ic('U1', { 'PA12': 'USB_DP', 'PB8-BOOT0': 'BOOT0', 'VDD': '+3V3', 'GND': 'GND' }, { mpn })
		.r('R1', '10k', 'BOOT0', 'GND');

	it('bOOT0 只有下拉，新板子烧不进去', () => {
		expect(run('USB-003', board().build())).toMatchObject([{ refs: ['U1', 'J1'], nets: ['BOOT0'] }]);
	});

	it('留了按键就行；空片自己会进下载模式的系列、USB 没接到插座的不查', () => {
		expect(run('USB-003', board().add2('switch', 'SW1', [['1', 'BOOT0'], ['2', '+3V3']]).build())).toEqual([]);
		expect(run('USB-003', board('STM32G0B1CBT6').build())).toEqual([]);
		const inside = new SnapshotBuilder().ic('U1', { 'PA12': 'USB_DP', 'PB8-BOOT0': 'BOOT0', 'VDD': '+3V3' }, { mpn: 'STM32G431C8T6' }).r('R1', '10k', 'BOOT0', 'GND');
		expect(run('USB-003', inside.build())).toEqual([]);
	});
});

describe('eSD-001 对外接口 ESD', () => {
	const can = () => new SnapshotBuilder()
		.ic('U1', { CANH: 'CANH', CANL: 'CANL', VCC: '+5V', GND: 'GND', TXD: 'TX', RXD: 'RX' }, { mpn: 'TJA1051T/3', params: { Type: 'CAN 收发器 带 ESD 保护' } })
		.part('connector', 'J1', ['CANH', 'CANL', 'GND']);

	it('cAN 直通连接器报警，加了 NUP2105L 不报', () => {
		expect(run('ESD-001', can().build())[0]).toMatchObject({ refs: ['U1', 'J1'] });
		const ok = can().add2('diode', 'D1', [['1', 'CANL'], ['2', 'CANH'], ['3', 'GND']], {}).build();
		ok.components.find(c => c.ref === 'D1')!.mpn = 'NUP2105L';
		expect(run('ESD-001', ok)).toEqual([]);
	});

	it('经串联电阻到连接器也算同一条线；不出板的不管', () => {
		const usb = new SnapshotBuilder()
			.ic('U1', { 'D+': 'DP', 'D-': 'DM', 'VDD': '+3V3', 'GND': 'GND' })
			.r('R1', '22', 'DP', 'DP_C')
			.r('R2', '22', 'DM', 'DM_C')
			.part('connector', 'J1', ['DP_C', 'DM_C', 'GND']);
		expect(run('ESD-001', usb.build())[0]?.text.zh).toContain('D+, D-');
		const internal = new SnapshotBuilder().ic('U1', { CANH: 'H', CANL: 'L' }).ic('U2', { CANH: 'H', CANL: 'L' }).build();
		expect(run('ESD-001', internal)).toEqual([]);
	});
});

describe('cAN-001 终端电阻（ISO 11898-2）', () => {
	const node = () => new SnapshotBuilder()
		.ic('U1', { TXD: 'TX', RXD: 'RX', CANH: 'CAN_H', CANL: 'CAN_L', VCC: '+5V', GND: 'GND' }, { mpn: 'TJA1050' })
		.part('connector', 'J1', ['CAN_H', 'CAN_L', 'GND']);

	it('120Ω 不报，分裂终端 2 × 60Ω 加中点电容也算', () => {
		expect(run('CAN-001', node().r('R1', '120', 'CAN_H', 'CAN_L').build())).toEqual([]);
		expect(run('CAN-001', node().r('R1', '60', 'CAN_H', 'MID').r('R2', '60', 'MID', 'CAN_L').c('C1', '4.7nF', 'MID', 'GND').build())).toEqual([]);
	});

	it('没有终端只是提示', () => {
		expect(run('CAN-001', node().build())).toMatchObject([{ severity: 'info', refs: ['U1'] }]);
	});

	it('阻值不对、并了两个终端都报', () => {
		expect(run('CAN-001', node().r('R1', '60', 'CAN_H', 'CAN_L').build())[0]).toMatchObject({ severity: 'warning', refs: ['U1', 'R1'] });
		expect(run('CAN-001', node().r('R1', '120', 'CAN_H', 'CAN_L').r('R2', '120', 'CAN_H', 'CAN_L').build())[0]?.text.zh).toContain('只保留一个');
	});

	it('终端经跳线接入的不查', () => {
		expect(run('CAN-001', node().r('R1', '120', 'CAN_H', 'T1').part('switch', 'SW1', ['T1', 'CAN_L']).build())).toEqual([]);
	});
});

describe('nET-003 两脚器件两端同一网络', () => {
	it('同网络的电容报一条，0Ω 和不贴的不算', () => {
		const s = new SnapshotBuilder()
			.c('C1', '100nF', '+3V3', '+3V3')
			.c('C2', '100nF', '+3V3', '+3V3')
			.r('R1', '0', 'GND', 'GND')
			.r('R2', '10k', 'X', 'X')
			.c('C3', '100nF', '+3V3', 'GND')
			.build();
		s.components.find(c => c.ref === 'R2')!.inBom = false;
		expect(run('NET-003', s)).toMatchObject([{ refs: ['C1', 'C2'], nets: ['+3V3'] }]);
	});
});

describe('nET-004 以引脚命名的网络接到别的脚', () => {
	it('错把 PB2 挂上 BOOT0 报出来；复用名、电源网络、同名脚不报', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { 'BOOT0': 'BOOT0', 'PB2': 'BOOT0', 'PD0-OSC_IN': 'OSC_IN', 'PA13/SWDIO': 'SWDIO', 'VDD': '+3V3', 'VDDA': '+3V3', 'EN': 'EN' })
			.r('R4', '10k', 'BOOT0', 'GND')
			.build();
		expect(run('NET-004', s)).toMatchObject([{ refs: ['U1'], nets: ['BOOT0'] }]);
		expect(run('NET-004', s)[0]!.text.zh).toContain('PB2');
	});
});

describe('aDR-001 I2C 地址冲突', () => {
	const mpu = (b: SnapshotBuilder, ref: string, ad0: string) => b.ic(ref, { SDA: 'SDA', SCL: 'SCL', AD0: ad0, VDD: '+3V3', GND: 'GND' }, { mpn: 'MPU6050' });

	it('mPU6050 和 DS3231 都在 0x68', () => {
		const s = mpu(new SnapshotBuilder(), 'U1', 'GND').ic('U2', { SDA: 'SDA', SCL: 'SCL', VCC: '+3V3', GND: 'GND' }, { mpn: 'DS3231SN' }).build();
		const [f] = run('ADR-001', s);
		expect(f).toMatchObject({ severity: 'error', refs: ['U1', 'U2'] });
		expect(f?.text.zh).toContain('0x68');
	});

	it('aD0 一个接地一个接电源就不冲突；ADS1115 ADDR 接 SDA 是 0x4A', () => {
		expect(run('ADR-001', mpu(mpu(new SnapshotBuilder(), 'U1', 'GND'), 'U2', '+3V3').build())).toEqual([]);
		const s = new SnapshotBuilder()
			.ic('U1', { SDA: 'SDA', SCL: 'SCL', ADDR: 'SDA' }, { mpn: 'ADS1115IDGSR' })
			.ic('U2', { SDA: 'SDA', SCL: 'SCL', ADDR: 'SDA' }, { mpn: 'ADS1115IDGSR' })
			.build();
		expect(run('ADR-001', s)[0]?.text.zh).toContain('0x4A');
	});

	it('地址脚悬空说明算不出来', () => {
		const s = mpu(mpu(new SnapshotBuilder(), 'U1', 'GND'), 'U2', '').build();
		expect(run('ADR-001', s)).toMatchObject([{ severity: 'info', refs: ['U2'] }]);
	});
});

describe('nET-002 网络只连一个引脚', () => {
	it('标签写错报；只是重复引脚名的（P20.6 标在 20.6 脚上）不报', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { A13: 'A13', 20.6: 'P20.6', TX: 'UART_TX', VDD: '+3V3', GND: 'GND' })
			.c('C1', '100nF', '+3V3', 'GND')
			.build();
		expect(run('NET-002', s).map(f => f.nets[0])).toEqual(['UART_TX']);
	});
});

describe('mOS-001 栅极驱动芯片', () => {
	it('由栅极驱动芯片 HO/LO 驱动的不报，MCU IO 直接驱动的照报', () => {
		const s = new SnapshotBuilder()
			.ic('U1', { HO1: 'GH1', LO1: 'GL1', VCC: '+12V', GND: 'GND' }, { mpn: 'EG2133' })
			.ic('U2', { PA1: 'G3', VDD: '+3V3', GND: 'GND' })
			.add2('transistor', 'Q1', [['G', 'GH1'], ['S', 'PH1'], ['D', '+12V']])
			.add2('transistor', 'Q2', [['G', 'GL1'], ['S', 'GND'], ['D', 'PH1']])
			.add2('transistor', 'Q3', [['G', 'G3'], ['S', 'GND'], ['D', 'LOAD']])
			.build();
		expect(run('MOS-001', s).map(f => f.refs[0])).toEqual(['Q3']);
	});
});

describe('nET-005 排容、排阻的脚接错', () => {
	const array = (nets: string[], params: Record<string, string> = { 'Number of Capacitors': '4' }) => new SnapshotBuilder().part('fuse', 'F1', nets, { mpn: 'CA0508KPX7R7BB104', params }).build();

	it('接在同一边的两只脚上等于没装；接对面的、整颗用上的不报', () => {
		const [f, ...rest] = run('NET-005', array(['+3V3', 'GND', '', '', '', '', '', '']));
		expect(rest).toEqual([]);
		expect(f).toMatchObject({ severity: 'error', refs: ['F1'] });
		expect(f!.text.zh).toContain('1, 2 脚不是一对');
		expect(run('NET-005', array(['+3V3', '', '', '', '', '', '', 'GND']))).toEqual([]);
		expect(run('NET-005', array(['A', 'B', 'C', 'D', 'D1', 'C1', 'B1', 'A1']))).toEqual([]);
	});

	it('只有一联空着对面报警告；带公共端的、普通 8 脚芯片不查', () => {
		expect(run('NET-005', array(['A', 'B', '', '', '', '', '', 'A1']))).toMatchObject([{ severity: 'warning' }]);
		expect(run('NET-005', array(['A', 'B', '', '', '', '', '', ''], { 'Number of Resistors': '4', 'Circuit Type': '公共端' }))).toEqual([]);
		expect(run('NET-005', array(['A', 'B', '', '', '', '', '', ''], {}))).toEqual([]);
	});
});
