import type { Snapshot } from '@jlc-magpie/model';
import type { MagpieConfig } from '../src';
import { describe, expect, it } from 'vitest';
import { builtinRules, review } from '../src';
import { BoardBuilder, SnapshotBuilder } from './builder';

function run(id: string, snapshot: Snapshot, config?: MagpieConfig) {
	const rule = builtinRules.find(r => r.id === id)!;
	return review(snapshot, { rules: [rule], config }).findings;
}

function esp32() {
	return new SnapshotBuilder()
		.ic('U1', { VIN: '+5V', GND: 'GND', VOUT: '+3V3' }, { params: { 'Output Voltage': '3.3V' } })
		.ic('U2', { VDD: '+3V3', GND: 'GND' }, { mpn: 'ESP32-S3-WROOM-1' })
		.build();
}

describe('没有 PCB 时 PCB 规则都不跑', () => {
	it('只有原理图', () => {
		for (const id of ['PCB-001', 'PCB-002', 'PCB-003', 'PCB-004', 'PCB-005', 'PCB-006', 'PCB-007', 'PCB-008', 'PCB-009', 'PCB-010'])
			expect(run(id, esp32())).toEqual([]);
	});
});

describe('pCB-001 电源走线太细', () => {
	it('0.1mm 外层线过不了 500mA 峰值，0.5mm 可以', () => {
		const thin = new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 20, 0, 0.1).build();
		const [f] = run('PCB-001', thin);
		expect(f).toMatchObject({ severity: 'warning', nets: ['+3V3'] });
		expect(f?.text.zh).toContain('峰值 500mA');
		expect(run('PCB-001', new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 20, 0, 0.5).build())).toEqual([]);
	});

	it('焊盘出线的短颈子、有铺铜的网络不算', () => {
		expect(run('PCB-001', new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 0.5, 0, 0.1).build())).toEqual([]);
		expect(run('PCB-001', new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 20, 0, 0.1).pour('+3V3').build())).toEqual([]);
	});

	it('粗线进密脚芯片，脚边收窄的那一小截不算；离开脚边还细就要报', () => {
		const board = (long: number) => new BoardBuilder(esp32()).place('U2', 0, 0, { 1: [0, 0], 2: [0, -5] }).track('+3V3', 'top', 0, 0, long, 0, 0.1).track('+3V3', 'top', long, 0, 20, 0, 1.2).build();
		expect(run('PCB-001', board(1.8))).toEqual([]);
		expect(run('PCB-001', board(6))).toHaveLength(1);
	});

	it('说好这条线最多走多少，就按说好的查；但不能低于平均电流', () => {
		const board = new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 20, 0, 0.1).build();
		expect(run('PCB-001', board, { currents: { '+3V3': 0.3 } })).toEqual([]);
		expect(run('PCB-001', board, { currents: { '+3V3': 2 } })[0]?.text.zh).toContain('峰值 2A');
		const hair = new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 20, 0, 0.01).build();
		expect(run('PCB-001', hair, { currents: { '+3V3': 0.001 } })).toHaveLength(1);
	});
});

describe('pCB-002 去耦电容比同板其它芯片远', () => {
	const board = () => {
		const b = new SnapshotBuilder();
		for (let i = 1; i <= 5; i++)
			b.ic(`U${i}`, { VDD: '+3V3', GND: 'GND' }).c(`C${i}`, '100nF', '+3V3', 'GND');
		return b.build();
	};
	const pads = { 1: [0, 0], 2: [0, -1] } as Record<string, [number, number]>;

	it('四颗都在 2mm 内，一颗在 15mm 外，只报那一颗', () => {
		const s = board();
		const bb = new BoardBuilder(s);
		for (let i = 1; i <= 5; i++)
			bb.place(`U${i}`, i * 30, 0, pads).place(`C${i}`, i * 30 + (i === 5 ? 15 : 2), 0);
		const findings = run('PCB-002', bb.build());
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ refs: ['U5', 'C5'] });
	});

	it('大家都远就不算谁远；样本太少不判断', () => {
		const s = board();
		const bb = new BoardBuilder(s);
		for (let i = 1; i <= 5; i++)
			bb.place(`U${i}`, i * 30, 0, pads).place(`C${i}`, i * 30 + 12, 0);
		expect(run('PCB-002', bb.build())).toEqual([]);
		const few = new BoardBuilder(s).place('U1', 0, 0, pads).place('C1', 20, 0).build();
		expect(run('PCB-002', few)).toEqual([]);
	});
});

describe('pCB-003 晶振走线电容', () => {
	const xtal = (c1: string) => new SnapshotBuilder()
		.ic('U1', { OSC_IN: 'XI', OSC_OUT: 'XO', VDD: '+3V3', GND: 'GND' })
		.part('crystal', 'X1', ['XI', 'XO'], { params: { 'Load Capacitance': '12pF' } })
		.c('C1', c1, 'XI', 'GND')
		.c('C2', c1, 'XO', 'GND')
		.build();

	it('15pF 负载电容 + 短走线在余量内；27pF 两颗串联就超了 12pF', () => {
		const ok = new BoardBuilder(xtal('15pF')).track('XI', 'top', 0, 0, 8, 0, 0.2).track('XO', 'top', 0, 1, 8, 1, 0.2).build();
		expect(run('PCB-003', ok)).toEqual([]);
		const [f] = run('PCB-003', new BoardBuilder(xtal('27pF')).track('XI', 'top', 0, 0, 8, 0, 0.2).track('XO', 'top', 0, 1, 8, 1, 0.2).build());
		expect(f).toMatchObject({ refs: ['X1', 'C1', 'C2', 'U1'] });
		expect(f?.text.zh).toContain('CL 12pF');
	});

	it('器件没写 CL 不判断', () => {
		const s = xtal('27pF');
		delete s.components.find(c => c.ref === 'X1')!.params['Load Capacitance'];
		expect(run('PCB-003', new BoardBuilder(s).track('XI', 'top', 0, 0, 8, 0, 0.2).track('XO', 'top', 0, 1, 8, 1, 0.2).build())).toEqual([]);
	});
});

describe('pCB-004 电源换层过孔', () => {
	it('一个 0.15mm 过孔扛不住 500mA 峰值，多打几个就行', () => {
		const one = new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 5, 0, 1).track('+3V3', 'bottom', 5, 0, 10, 0, 1).via('+3V3', 5, 0, 0.15).build();
		const [f] = run('PCB-004', one);
		expect(f?.nets).toEqual(['+3V3']);
		const many = new BoardBuilder(esp32()).track('+3V3', 'top', 0, 0, 5, 0, 1).track('+3V3', 'bottom', 5, 0, 10, 0, 1);
		for (let i = 0; i < 4; i++)
			many.via('+3V3', 5, i, 0.15);
		expect(run('PCB-004', many.build())).toEqual([]);
	});
});

describe('pCB-005 板框', () => {
	it('没板框报错，器件出框报警', () => {
		expect(run('PCB-005', new BoardBuilder(esp32()).place('U2', 5, 5).build())[0]?.severity).toBe('error');
		const [f] = run('PCB-005', new BoardBuilder(esp32()).outline(0, 0, 10, 10).place('U1', 5, 5).place('U2', 15, 5).build());
		expect(f).toMatchObject({ severity: 'warning', refs: ['U2'] });
	});
});

describe('pCB-006 PCB 和原理图不一致', () => {
	it('缺器件、多器件、改了网络没更新', () => {
		const s = esp32();
		const stale = new BoardBuilder(s).place('U1', 0, 0, { 1: [0, 0], 2: [1, 0], 3: [2, 0] }).place('R9', 5, 5).build();
		stale.components[0]!.pins[2]!.net = 'GND';
		const findings = run('PCB-006', stale);
		expect(findings.map(f => f.refs)).toEqual(expect.arrayContaining([['U2'], ['R9'], ['U1']]));
		expect(findings.find(f => f.refs[0] === 'U1')?.text.zh).toContain('U1.3 +3V3 → GND');
	});

	it('只是名字不同（原理图起了名，PCB 上是自动名）不算', () => {
		const s = new SnapshotBuilder().r('R1', '1k', 'LED_A', 'GND').r('R2', '1k', 'LED_A', 'GND').build();
		const board = new BoardBuilder(s).place('R1', 0, 0).place('R2', 5, 0).build();
		for (const c of board.board!.components) {
			for (const p of c.pads)
				p.net = p.net === 'LED_A' ? '$1N14' : p.net;
		}
		expect(run('PCB-006', board)).toEqual([]);
	});
});

describe('pCB-007 钻孔密度', () => {
	it('1cm² 板上 20 个孔超过 15 万/㎡', () => {
		const bb = new BoardBuilder(esp32()).outline(0, 0, 10, 10);
		for (let i = 0; i < 20; i++)
			bb.via('GND', i * 0.5, 1);
		expect(run('PCB-007', bb.build())[0]?.text.zh).toContain('200000');
		const sparse = new BoardBuilder(esp32()).outline(0, 0, 10, 10).via('GND', 1, 1).build();
		expect(run('PCB-007', sparse)).toEqual([]);
	});
});

describe('pCB-008 不同电压网络间距（IPC-2221B）', () => {
	const hv = () => new SnapshotBuilder().ic('U1', { VIN: '+48V', GND: 'GND', VOUT: '+5V' }).build();

	it('48V 和地的走线隔 0.1mm 不够 B4 的 0.13mm，5V 隔 0.1mm 够', () => {
		const close = new BoardBuilder(hv()).track('+48V', 'top', 0, 0, 10, 0, 0.2).track('GND', 'top', 0, 0.3, 10, 0.3, 0.2).build();
		const [f] = run('PCB-008', close);
		expect(f).toMatchObject({ severity: 'warning', confidence: 'computed', nets: ['+48V', 'GND'] });
		expect(f?.text.zh).toContain('0.13mm');
		const low = new BoardBuilder(hv()).track('+5V', 'top', 0, 0, 10, 0, 0.2).track('GND', 'top', 0, 0.3, 10, 0.3, 0.2).build();
		expect(run('PCB-008', low)).toEqual([]);
	});

	it('不同层不比；电压未知的网络不查', () => {
		expect(run('PCB-008', new BoardBuilder(hv()).track('+48V', 'top', 0, 0, 10, 0, 0.2).track('GND', 'bottom', 0, 0.3, 10, 0.3, 0.2).build())).toEqual([]);
		expect(run('PCB-008', new BoardBuilder(hv()).track('+48V', 'top', 0, 0, 10, 0, 0.2).track('SIG', 'top', 0, 0.3, 10, 0.3, 0.2).build())).toEqual([]);
	});

	it('外露焊盘按 A6：48V 焊盘边上 0.3mm 走地线不够 0.4mm；同一器件自己的焊盘之间不查', () => {
		const s = new BoardBuilder(hv())
			.place('U1', 0, 0, { 1: [0, 0], 2: [0.9, 0] })
			.track('GND', 'top', 0.75, -5, 0.75, -1, 0.1)
			.track('GND', 'top', -0.75, -5, -0.75, 5, 0.1)
			.build();
		const findings = run('PCB-008', s);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ refs: ['U1'] });
		expect(findings[0]?.text.zh).toContain('A6 外露焊盘');
	});

	it('没有阻焊时按 B2，48V 要 0.6mm', () => {
		const s = new BoardBuilder(hv()).track('+48V', 'top', 0, 0, 10, 0, 0.2).track('GND', 'top', 0, 0.6, 10, 0.6, 0.2).build();
		expect(run('PCB-008', s)).toEqual([]);
		const rule = builtinRules.find(r => r.id === 'PCB-008')!;
		const findings = review(s, { rules: [rule], config: { rules: { 'PCB-008': { options: { coating: 'none' } } } } }).findings;
		expect(findings[0]?.text.zh).toContain('0.6mm');
	});
});

describe('pCB-009 过孔打在贴片焊盘上', () => {
	const chip = () => new SnapshotBuilder().ic('U1', { VDD: '+3V3', GND: 'GND', IO: 'X', EP: 'GND' }).r('R1', '10k', '+3V3', 'X').build();
	const board = () => {
		const b = new BoardBuilder(chip()).place('U1', 0, 0, { 1: [-3, 0], 2: [-3, 1], 3: [-3, 2], 4: [0, 0] }).place('R1', 10, 0);
		const built = b.build();
		const ep = built.board!.components[0]!.pads[3]!;
		ep.width = 3;
		ep.height = 3;
		return { b, built };
	};

	it('引脚焊盘、阻容焊盘上的过孔报', () => {
		const { built } = board();
		built.board!.vias.push({ net: '+3V3', x: -3, y: 0, drill: 0.3, diameter: 0.6 }, { net: 'X', x: 10.8, y: 0, drill: 0.3, diameter: 0.6 });
		const [f] = run('PCB-009', built);
		expect(f?.refs).toEqual(['U1', 'R1']);
		expect(f?.nets).toEqual(['+3V3', 'X']);
		expect(f?.text.zh).toContain('U1.1');
	});

	it('散热焊盘上的过孔、焊盘外面的过孔不报', () => {
		const { built } = board();
		built.board!.vias.push({ net: 'GND', x: 0, y: 0, drill: 0.3, diameter: 0.6 }, { net: 'GND', x: 0.5, y: 0.5, drill: 0.3, diameter: 0.6 }, { net: '+3V3', x: -3, y: -1.5, drill: 0.3, diameter: 0.6 });
		expect(run('PCB-009', built)).toEqual([]);
	});
});

describe('pCB-010 温度探头挨着发热的件', () => {
	const s = new SnapshotBuilder()
		.ic('U1', { VDD: '+3V3', GND: 'GND' }, { mpn: 'AHT20' })
		.part('led', 'LED1', ['+5V', 'GND', 'D1', 'D2'], { mpn: 'WS2812B-2020' })
		.ic('U2', { VIN: '+5V', GND: 'GND', VOUT: '+3V3' }, { mpn: 'AMS1117-3.3', params: { 'Output Voltage': '3.3V' } })
		.build();
	const at = (led: number, ldo: number) => run('PCB-010', new BoardBuilder(s).place('U1', 0, 0).place('LED1', led, 0).place('U2', 0, ldo).build());

	it('旁边 5mm 内有彩灯或稳压芯片才报，说清楚是哪颗、多远', () => {
		expect(at(4.5, 30)).toEqual([expect.objectContaining({ severity: 'warning', refs: ['U1', 'LED1'] })]);
		expect(at(4.5, 30)[0]!.text.zh).toContain('LED1 只有 2.1mm');
		expect(at(30, 5)[0]!.refs).toEqual(['U1', 'U2']);
		expect(at(12, 20)).toEqual([]);
	});
});
