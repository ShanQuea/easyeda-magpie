import type { Board, BoardComponent, Component, ReviewReport, Snapshot } from '@jlc-magpie/model';
import type { ProjectSource } from '../src/host';
import { describe, expect, it } from 'vitest';
import { checkInterconnects, compareNets, netRole, railVoltage } from '../src/interconnect';
import { JLC_CAPABILITIES } from '../src/jlc-capabilities';
import { checkManufacturing, padGap } from '../src/manufacturing-check';
import { decodeEdaText, fromBase64, jlcBom, jlcCpl, parseTable, silkLabels, toBase64 } from '../src/manufacturing-files';
import { manufacturingTools, parsePairs } from '../src/manufacturing-tools';
import { autoNet, macroName, mcuFamily, pinMap, portOf } from '../src/pin-map';

function part(ref: string, extra: Partial<Component> = {}): Component {
	return { ref, kind: 'resistor', partClass: 'basic', inBom: true, lcsc: `C${ref.replace(/\D/g, '') || 1}`, params: {}, pins: [{ number: '1', name: '1', net: 'A' }, { number: '2', name: '2', net: 'B' }], ...extra };
}

function snap(components: Component[], board?: Board): Snapshot {
	return { schemaVersion: 1, source: { tool: 'jlceda', format: 'test' }, components, ...board && { board } };
}

function chip(ref: string, x: number, y: number, extra: Partial<BoardComponent> = {}): BoardComponent {
	return {
		ref,
		x,
		y,
		angle: 0,
		side: 'top',
		pads: [
			{ number: '1', net: `${ref}_A`, x: x - 0.8, y, width: 0.8, height: 0.95, layer: 'top' },
			{ number: '2', net: `${ref}_B`, x: x + 0.8, y, width: 0.8, height: 0.95, layer: 'top' },
		],
		...extra,
	};
}

function board(extra: Partial<Board> = {}): Board {
	return {
		outline: [0, 0, 50, 40],
		copperLayers: ['top', 'bottom'],
		copperThickness: { top: 0.035, bottom: 0.035 },
		thickness: 1.6,
		components: [chip('R1', 20, 20)],
		tracks: [{ net: 'A', layer: 'top', x1: 10, y1: 10, x2: 20, y2: 10, width: 0.25 }],
		vias: [{ net: 'A', x: 15, y: 15, drill: 0.3, diameter: 0.6 }],
		pours: [],
		...extra,
	};
}

const ids = (r: ReturnType<typeof checkManufacturing>) => r.findings.map(f => f.id);

describe('capability table', () => {
	it('marks the SMT edge margin as a typical (unverified) value and the rest as JLC', () => {
		expect(JLC_CAPABILITIES.smtToEdge.verified).toBe(false);
		expect(JLC_CAPABILITIES.track1oz.twoLayer.value).toBe(0.10);
		expect(JLC_CAPABILITIES.minDrill.verified).toBe(true);
		const r = checkManufacturing(snap([part('R1')], board()), undefined);
		expect(r.capabilities.find(c => c.item === 'SMT part to board edge')?.verified).toBe(false);
		expect(r.source.pcb).toContain('jlcpcb.com');
	});
});

describe('checkManufacturing — fabrication', () => {
	it('passes a clean two-layer board', () => {
		const r = checkManufacturing(snap([part('R1')], board()), undefined, { assembly: 'none' });
		expect(r.summary.errors).toBe(0);
		expect(r.summary.warnings).toBe(0);
	});

	it('flags tracks, via drills, via rings and hole spacing below JLC limits', () => {
		const b = board({
			tracks: [{ net: 'A', layer: 'top', x1: 10, y1: 10, x2: 20, y2: 10, width: 0.08 }],
			vias: [
				{ net: 'A', x: 15, y: 15, drill: 0.12, diameter: 0.3 },
				{ net: 'B', x: 30, y: 15, drill: 0.3, diameter: 0.35 },
				{ net: 'C', x: 30.45, y: 15, drill: 0.3, diameter: 0.6 },
			],
		});
		const r = checkManufacturing(snap([part('R1')], b), undefined, { assembly: 'none' });
		expect(ids(r)).toEqual(expect.arrayContaining(['track-width', 'via-drill', 'via-ring', 'via-hole-gap']));
		const track = r.findings.find(f => f.id === 'track-width')!;
		expect(track.severity).toBe('error');
		expect(track.measured).toBe(0.08);
		expect(track.limit).toBe(0.10);
	});

	it('uses the multilayer and 2oz limits', () => {
		const multi = board({ copperLayers: ['top', 'inner1', 'inner2', 'bottom'], copperThickness: { top: 0.035, bottom: 0.035 }, tracks: [{ layer: 'top', x1: 1, y1: 5, x2: 9, y2: 5, width: 0.095 }] });
		expect(ids(checkManufacturing(snap([], multi), undefined, { assembly: 'none' }))).not.toContain('track-width');
		const heavy = board({ copperThickness: { top: 0.07, bottom: 0.07 }, tracks: [{ layer: 'top', x1: 1, y1: 5, x2: 9, y2: 5, width: 0.15 }] });
		expect(ids(checkManufacturing(snap([], heavy), undefined, { assembly: 'none' }))).toContain('track-width');
	});

	it('flags PTH rings, small NPTH and copper near the edge', () => {
		const tht: BoardComponent = { ref: 'J1', x: 10, y: 10, angle: 0, side: 'top', pads: [{ number: '1', net: 'A', x: 10, y: 10, width: 1.0, height: 1.0, drill: 0.8, layer: 'all' }], holes: [[20, 20, 20.4, 20.4]] };
		const edge = chip('R2', 1, 20);
		const r = checkManufacturing(snap([part('J1', { kind: 'connector' }), part('R2')], board({ components: [tht, edge] })), undefined, { assembly: 'none' });
		expect(ids(r)).toEqual(expect.arrayContaining(['pth-ring', 'npth-small', 'edge-copper']));
	});

	it('flags solder-mask dams and SMD pad gaps between different nets only', () => {
		const a = chip('R1', 20, 20);
		const b: BoardComponent = { ...chip('R2', 21.68, 20) };
		b.pads = b.pads.map(p => ({ ...p, x: p.x + 0.8 }));
		const r = checkManufacturing(snap([part('R1'), part('R2')], board({ components: [a, b] })), undefined, { assembly: 'none' });
		expect(ids(r)).toContain('mask-bridge');
		const same = { ...b, pads: b.pads.map(p => ({ ...p, net: 'R1_B' })) };
		const r2 = checkManufacturing(snap([part('R1'), part('R2')], board({ components: [a, same] })), undefined, { assembly: 'none' });
		expect(ids(r2)).not.toContain('mask-bridge');
		// 黑色阻焊要求更大
		const c = { ...b, pads: b.pads.map(p => ({ ...p, x: p.x + 0.04 })) };
		expect(ids(checkManufacturing(snap([part('R1'), part('R2')], board({ components: [a, c] })), undefined, { assembly: 'none', maskColor: 'black' }))).toContain('mask-bridge');
		expect(ids(checkManufacturing(snap([part('R1'), part('R2')], board({ components: [a, c] })), undefined, { assembly: 'none' }))).toContain('smd-pad-gap');
	});

	it('checks board size, thickness and missing outline', () => {
		expect(ids(checkManufacturing(snap([], board({ outline: [0, 0, 2, 2], components: [], tracks: [], vias: [] })), undefined, { assembly: 'none' }))).toContain('board-small');
		expect(ids(checkManufacturing(snap([], board({ outline: undefined })), undefined, { assembly: 'none' }))).toContain('no-outline');
		expect(ids(checkManufacturing(snap([], board({ thickness: 1.8 })), undefined, { assembly: 'none' }))).toContain('thickness');
		expect(ids(checkManufacturing(snap([], board({ thickness: 1.674 })), undefined, { assembly: 'economic' }))).not.toEqual(expect.arrayContaining(['thickness']));
		expect(ids(checkManufacturing(snap([], board({ thickness: 2.0 })), undefined, { assembly: 'economic' }))).toContain('economic-thickness');
		expect(ids(checkManufacturing(snap([], board({ outline: [0, 0, 8, 8], components: [], tracks: [], vias: [] })), undefined, { assembly: 'economic' }))).toContain('pcba-small');
		expect(ids(checkManufacturing(snap([], board()), undefined, { assembly: 'standard' }))).toContain('pcba-panel');
	});

	it('flags designator silkscreen over pads and tiny text', () => {
		const silk = [{ ref: 'R1', text: 'R1', side: 'top' as const, box: [19, 19.6, 20.5, 20.4] as [number, number, number, number], height: 0.8 }];
		const r = checkManufacturing(snap([part('R1')], board()), undefined, { assembly: 'none', silk });
		expect(ids(r)).toEqual(expect.arrayContaining(['silk-pad', 'silk-text']));
		const far = [{ ...silk[0]!, box: [19, 22, 21, 23] as [number, number, number, number], height: 1.0 }];
		expect(ids(checkManufacturing(snap([part('R1')], board()), undefined, { assembly: 'none', silk: far }))).not.toContain('silk-pad');
	});

	it('turns PCB-009 into a via-in-pad process note', () => {
		const report = { findings: [{ ruleId: 'PCB-009', severity: 'warning', refs: ['U1'], nets: [], fingerprint: 'x', confidence: 'computed', text: { zh: '', en: '' } }] } as unknown as ReviewReport;
		const r = checkManufacturing(snap([part('R1')], board()), report, { assembly: 'none' });
		expect(r.findings.find(f => f.id === 'via-in-pad')?.refs).toEqual(['U1']);
	});
});

describe('checkManufacturing — assembly and BOM', () => {
	it('rejects bottom-side SMD parts for economic PCBA and notes them for standard', () => {
		const b = board({ components: [chip('R1', 20, 20, { side: 'bottom' })] });
		const eco = checkManufacturing(snap([part('R1')], b), undefined, { assembly: 'economic' });
		expect(eco.findings.find(f => f.id === 'bottom-economic')?.severity).toBe('error');
		const std = checkManufacturing(snap([part('R1')], b), undefined, { assembly: 'standard' });
		expect(std.findings.find(f => f.id === 'bottom-standard')?.severity).toBe('info');
	});

	it('flags SMT parts near the edge as typical, not as a JLC rule', () => {
		const r = checkManufacturing(snap([part('R1')], board({ components: [chip('R1', 3, 20)] })), undefined, { assembly: 'economic' });
		const f = r.findings.find(f => f.id === 'smt-edge')!;
		expect(f.verified).toBe(false);
		expect(f.message).toMatch(/typical/);
	});

	it('flags fine pitch for economic PCBA', () => {
		const pads = Array.from({ length: 8 }, (_, i) => ({ number: String(i + 1), net: `N${i}`, x: 20 + i * 0.35, y: 20, width: 0.18, height: 0.8, layer: 'top' }));
		const r = checkManufacturing(snap([part('U1', { kind: 'ic' })], board({ components: [{ ref: 'U1', x: 21, y: 20, angle: 0, side: 'top', pads }] })), undefined, { assembly: 'economic' });
		expect(r.findings.find(f => f.id === 'fine-pitch')?.severity).toBe('error');
	});

	it('reports sourcing problems and counts classes', () => {
		const comps = [
			part('R1', { supply: { found: false } }),
			part('R2', { lcsc: 'C2', supply: { found: true, stock: 0 } }),
			part('R3', { lcsc: 'C3', partClass: 'extended', supply: { found: true, stock: 3 } }),
			part('R4', { lcsc: 'C3', partClass: 'extended', supply: { found: true, stock: 3 } }),
			part('U1', { lcsc: 'C9', kind: 'ic', mpn: 'XYZ', description: 'MCU NRND part' }),
			part('X1', { lcsc: undefined }),
		];
		const r = checkManufacturing({ ...snap(comps), catalog: { source: 'test', checkedAt: 'now', hasStock: true } }, undefined, { assembly: 'economic', quantity: 2 });
		expect(ids(r)).toEqual(expect.arrayContaining(['bom-missing', 'bom-out', 'bom-low', 'bom-lifecycle', 'no-lcsc']));
		expect(r.bom.extended).toBe(1);
		expect(r.bom.noLcsc).toEqual(['X1']);
		expect(r.cost.uniqueExtended).toEqual(['C3']);
		expect(r.cost.feeNote).toContain('$3');
		expect(r.notChecked.join(' ')).toMatch(/PCB/);
	});

	it('uses lifecycle from the host over the netlist', () => {
		const r = checkManufacturing(snap([part('U1', { lcsc: 'C9', kind: 'ic' })]), undefined, { lifecycle: { C9: { status: 'obsolete', evidence: 'EOL notice' } } });
		expect(r.findings.find(f => f.id === 'bom-lifecycle')?.message).toContain('OBSOLETE');
	});

	it('builds cost suggestions from BOM-003 with what changes', () => {
		const c = part('C5', { kind: 'capacitor', lcsc: 'C100', partClass: 'extended', mpn: 'OLD', params: { 'Voltage Rating': '25V', 'Tolerance': '±10%' }, alternatives: [{ lcsc: 'C200', mpn: 'NEW', partClass: 'basic', params: { 'Voltage Rating': '50V', 'Tolerance': '±10%' } }] });
		const report = { findings: [{ ruleId: 'BOM-003', severity: 'info', refs: ['C5'], nets: [], fingerprint: 'f', confidence: 'library', text: { zh: '', en: '' }, fix: { text: { zh: '', en: '' }, actions: [{ kind: 'usePart', refs: ['C5'], lcsc: 'C200' }] } }] } as unknown as ReviewReport;
		const r = checkManufacturing(snap([c]), report, { assembly: 'economic' });
		expect(r.cost.suggestions).toEqual([{ refs: ['C5'], from: 'C100', to: 'C200', changes: ['Voltage Rating: 25V → 50V', 'MPN: OLD → NEW'], saves: '$3' }]);
	});

	it('flags CPL origin offsets and BOM parts missing on the PCB', () => {
		const off = chip('R1', 20, 20);
		off.x = 21;
		const r = checkManufacturing(snap([part('R1'), part('R9')], board({ components: [off] })), undefined, { assembly: 'economic' });
		expect(ids(r)).toEqual(expect.arrayContaining(['cpl-origin', 'cpl-missing']));
	});
});

describe('padGap', () => {
	it('measures edge-to-edge distance of pad boxes', () => {
		expect(padGap({ x: 0, y: 0, width: 1, height: 1 }, { x: 1.5, y: 0, width: 1, height: 1 })).toBeCloseTo(0.5);
		expect(padGap({ x: 0, y: 0, width: 1, height: 1 }, { x: 0.5, y: 0, width: 1, height: 1 })).toBe(0);
	});
});

describe('manufacturing files', () => {
	const utf16 = (text: string) => new Uint8Array([0xFF, 0xFE, ...Array.from(text).flatMap(ch => [ch.charCodeAt(0) & 0xFF, ch.charCodeAt(0) >> 8])]);

	it('decodes EasyEDA UTF-16 csv and converts BOM to JLC columns', () => {
		const bom = 'No.\tQuantity\tComment\tDesignator\tFootprint\tValue\tManufacturer Part\tManufacturer\tSupplier Part\tSupplier\n1\t2\t4.7uF\tC1,C3\tC0603\t4.7uF\tCL10\tSAMSUNG\tC19666\tLCSC\n2\t1\tX\tJ9\tHDR\t\t\t\t\t\n';
		const text = decodeEdaText(utf16(bom));
		const { csv, lines } = jlcBom(text);
		expect(lines).toBe(2);
		expect(csv.split('\r\n')).toEqual(['Comment,Designator,Footprint,JLCPCB Part #', '4.7uF,"C1,C3",C0603,C19666', 'X,J9,HDR,', '']);
	});

	it('converts pick-and-place to JLC CPL and counts bottom parts', () => {
		const pnp = 'Designator\tDevice\tFootprint\tMid X\tMid Y\tRef X\tRef Y\tPad X\tPad Y\tPins\tLayer\tRotation\n"C3"\t"X"\t"C0603"\t"67.576mm"\t"-22.725mm"\t""\t""\t""\t""\t"2"\t"T"\t"0"\n"R1"\t"Y"\t"R0603"\t"1mm"\t"2mm"\t""\t""\t""\t""\t"2"\t"B"\t"90"\n';
		const { csv, parts, bottom } = jlcCpl(pnp);
		expect(parts).toBe(2);
		expect(bottom).toBe(1);
		expect(csv.split('\r\n').slice(0, 3)).toEqual(['Designator,Mid X,Mid Y,Layer,Rotation', 'C3,67.576,-22.725,Top,0', 'R1,1,2,Bottom,90']);
	});

	it('parses quoted fields and round-trips base64', () => {
		expect(parseTable('a,"b,""c"""\n1,2')).toEqual([['a', 'b,"c"'], ['1', '2']]);
		const bytes = new Uint8Array([0, 1, 2, 250, 255]);
		expect([...fromBase64(toBase64(bytes))]).toEqual([...bytes]);
		expect(() => jlcCpl('Designator\tX\n')).toThrow(/columns/);
	});

	it('reads designator silkscreen boxes from PCB source', () => {
		const source: ProjectSource = {
			pcb: [
				'{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","uuid":"p"}|',
				'{"type":"ATTR","ticket":2,"id":"a1"}||{"parentId":"c1","layerId":3,"x":1000,"y":500,"key":"Designator","value":"R1","valueVisible":true,"fontSize":40,"strokeWidth":6,"origin":"CENTER_MIDDLE","angle":0}|',
				'{"type":"ATTR","ticket":3,"id":"a2"}||{"parentId":"c2","layerId":4,"x":0,"y":0,"key":"Designator","value":"C2","valueVisible":true,"fontSize":40,"origin":"LEFT_BOTTOM","angle":90}|',
				'{"type":"ATTR","ticket":4,"id":"a3"}||{"parentId":"c3","layerId":3,"x":0,"y":0,"key":"Designator","value":"C3","valueVisible":false,"fontSize":40}|',
			].join('\n'),
			footprints: [],
		};
		const silk = silkLabels(source);
		expect(silk.map(s => s.ref)).toEqual(['R1', 'C2']);
		expect(silk[0]!.box[0]).toBeCloseTo(25.4 - 0.7 * 1.016);
		expect(silk[0]!.height).toBeCloseTo(1.016);
		expect(silk[1]!.side).toBe('bottom');
		// 转 90°：字沿 y 方向
		expect(silk[1]!.box[3] - silk[1]!.box[1]).toBeCloseTo(1.016 * 0.7 * 2);
	});
});

describe('pin map', () => {
	const stm32 = part('U1', {
		kind: 'ic',
		mpn: 'STM32G0B1CBT6',
		pins: [
			{ number: '1', name: 'VBAT', net: '+3V3' },
			{ number: '2', name: 'PC13', net: 'LED' },
			{ number: '3', name: 'PA9', net: 'UART1_TX' },
			{ number: '4', name: 'PA10', net: '$1N23' },
			{ number: '5', name: 'VSS', net: 'GND' },
			{ number: '6', name: 'PB0' },
			{ number: '7', name: 'NC' },
			{ number: '8', name: 'PA5', net: 'LED' },
		],
	});
	const led = part('D1', { kind: 'led', pins: [{ number: '1', name: 'A', net: 'LED' }, { number: '2', name: 'K', net: 'GND' }] });

	it('recognises families and ports', () => {
		expect(mcuFamily(stm32)).toBe('stm32');
		expect(portOf('PA10/USART1_RX')).toEqual({ port: 'A', index: 10 });
		expect(portOf('GPIO21')).toEqual({ index: 21 });
		expect(portOf('P0.13')).toEqual({ port: '0', index: 13 });
		expect(portOf('VDD')).toBeUndefined();
		expect(autoNet('$1N23')).toBe(true);
		expect(autoNet('U1_PA5')).toBe(true);
		expect(autoNet('UART_2')).toBe(false);
		expect(macroName('+3V3')).toBe('P3V3');
		expect(macroName('3V3 en')).toBe('PIN_3V3_EN');
	});

	it('writes CubeMX-style macros, falls back to pin names, de-duplicates and comments the rest', () => {
		const map = pinMap(snap([stm32, led]), 'U1');
		expect(map.family).toBe('stm32');
		expect(map.header).toContain('#define LED_GPIO_Port GPIOC');
		expect(map.header).toContain('#define LED_Pin GPIO_PIN_13');
		expect(map.header).toContain('#define LED_2_Pin GPIO_PIN_5');
		expect(map.header).toContain('#define UART1_TX_Pin GPIO_PIN_9');
		expect(map.header).toContain('#define PA10_Pin GPIO_PIN_10');
		expect(map.header).toMatch(/pin 1 VBAT: power \+3V3/);
		expect(map.header).toMatch(/pin 5 VSS: ground GND/);
		expect(map.header).toMatch(/pin 6 PB0: not connected/);
		expect(map.header).toMatch(/pin 7 NC: NC/);
		expect(map.header).toContain('-> D1.1');
		expect(map.extra?.kind).toBe('cubemx');
		expect(map.header.match(/#ifndef PINS_U1_H/)).toBeTruthy();
	});

	it('writes ESP-IDF GPIO macros for ESP32 modules', () => {
		const esp = part('U2', { kind: 'ic', mpn: 'ESP32-S3-WROOM-1-N8', pins: [{ number: '4', name: 'IO4', net: 'SDA' }, { number: '5', name: 'IO5', net: 'SCL' }, { number: '1', name: 'GND', net: 'GND' }, { number: '2', name: '3V3', net: '+3V3' }] });
		const map = pinMap(snap([esp]), 'U2');
		expect(map.header).toContain('#define SDA_GPIO GPIO_NUM_4');
		expect(map.extra?.text).toContain('GPIO_NUM_5\t5\tSCL\tSCL');
		expect(() => pinMap(snap([esp]), 'U9')).toThrow(/No component/);
	});
});

describe('interconnects', () => {
	const conn = (ref: string, nets: Array<string | undefined>) => part(ref, { kind: 'connector', pins: nets.map((net, i) => ({ number: String(i + 1), name: String(i + 1), ...net && { net } })) });

	it('classifies nets', () => {
		expect(netRole('GND')).toBe('ground');
		expect(netRole('+5V')).toBe('power');
		expect(netRole('UART1_TX')).toBe('tx');
		expect(netRole('RXD')).toBe('rx');
		expect(netRole('SDA')).toBe('signal');
		expect(railVoltage('+3V3')).toBe(3.3);
		expect(railVoltage('VCC_12V')).toBe(12);
		expect(railVoltage('VBUS')).toBe(5);
		expect(compareNets('UART_TX', 'UART_RX').status).toBe('swap');
		expect(compareNets('TX', 'TX').issue?.severity).toBe('warning');
		expect(compareNets('+5V', '+3V3').issue?.severity).toBe('error');
		expect(compareNets('GND', 'SDA').issue?.severity).toBe('error');
		expect(compareNets(undefined, 'SDA').issue?.severity).toBe('warning');
	});

	it('pairs mating connectors by net names and reports mismatches', () => {
		const a = snap([conn('J1', ['GND', '+5V', 'UART_TX', 'UART_RX', 'SDA']), conn('J2', ['USB_DP', 'USB_DM'])]);
		const b = snap([conn('P3', ['GND', '+3V3', 'UART_RX', 'UART_TX', 'SCL']), conn('J7', ['X', 'Y', 'Z'])]);
		const r = checkInterconnects([{ board: 'Main', snapshot: a }, { board: 'Sub', snapshot: b }]);
		expect(r.pairs).toHaveLength(1);
		const p = r.pairs[0]!;
		expect(p.a).toEqual({ board: 'Main', ref: 'J1' });
		expect(p.b).toEqual({ board: 'Sub', ref: 'P3' });
		expect(p.pins.filter(x => x.status === 'swap')).toHaveLength(2);
		expect(p.issues.map(i => i.severity).sort()).toEqual(['error', 'warning']);
		expect(r.unmatched.map(u => u.ref).sort()).toEqual(['J2', 'J7']);
		expect(r.summary.errors).toBe(1);
	});

	it('detects reversed pin order and missing ground', () => {
		const a = snap([conn('J1', ['SIG_A', 'SIG_B', 'SIG_C', 'SIG_D'])]);
		const b = snap([conn('J2', ['SIG_D', 'SIG_C', 'SIG_B', 'SIG_A'])]);
		const r = checkInterconnects([{ board: 'A', snapshot: a }, { board: 'B', snapshot: b }]);
		expect(r.pairs[0]!.mapping).toBe('reversed');
		expect(r.pairs[0]!.issues.map(i => i.message).join()).toMatch(/no ground/);
	});

	it('skips crystals, external ports and copies of the same design', () => {
		const xtal = part('X1', { kind: 'crystal', pins: [{ number: '1', name: '1', net: 'OSC_IN' }, { number: '2', name: '2', net: 'OSC_OUT' }] });
		const usb = part('J8', { kind: 'connector', footprint: 'USB-C-SMD_TYPE-C-31-M-12', pins: [{ number: '1', name: '1', net: 'GND' }, { number: '2', name: '2', net: 'USB_DP' }, { number: '3', name: '3', net: 'USB_DM' }] });
		const a = snap([xtal, usb, conn('J1', ['GND', 'SDA', 'SCL'])]);
		const b = snap([{ ...xtal }, { ...usb, ref: 'J9' }, conn('J5', ['GND', 'SDA', 'SCL']), part('R7')]);
		const r = checkInterconnects([{ board: 'A', snapshot: a }, { board: 'B', snapshot: b }]);
		expect(r.pairs.map(p => `${p.a.ref}-${p.b.ref}`)).toEqual(['J1-J5']);
		expect(r.unmatched.map(u => u.ref)).toEqual(['J8', 'J9']);
		const big = snap([...a.components, part('R1'), part('R2'), part('R3')]);
		const copy = checkInterconnects([{ board: 'A', snapshot: big }, { board: 'A_1', snapshot: snap([...big.components]) }]);
		expect(copy.pairs).toEqual([]);
		expect(copy.variants).toEqual([['A', 'A_1']]);
	});

	it('honours user pairs and parses them', () => {
		const a = snap([conn('J1', ['A1', 'A2'])]);
		const b = snap([conn('J5', ['B1', 'B2'])]);
		const pairs = parsePairs(['A:J1=B:J5']);
		const r = checkInterconnects([{ board: 'A', snapshot: a }, { board: 'B', snapshot: b }], pairs);
		expect(r.pairs[0]!.source).toBe('user');
		expect(r.pairs[0]!.issues.some(i => i.message.includes('net names differ'))).toBe(true);
		expect(() => parsePairs(['A:J1'])).toThrow(/BoardA/);
		expect(() => checkInterconnects([{ board: 'A', snapshot: a }], [{ a: { board: 'A', ref: 'J9' }, b: { board: 'A', ref: 'J1' } }])).toThrow(/No component J9/);
	});
});

describe('manufacturing tools', () => {
	const tool = (name: string) => manufacturingTools.find(t => t.name === name)!;

	it('belongs to the manufacturing group', () => {
		expect(manufacturingTools.map(t => t.group)).toEqual(['manufacturing', 'manufacturing', 'manufacturing', 'manufacturing']);
	});

	it('export_manufacturing converts files and saves them after confirmation', async () => {
		const bom = 'Comment\tDesignator\tFootprint\tSupplier Part\nX\tR1\tR0603\tC1\n';
		const enc = (s: string) => toBase64(new Uint8Array([0xFF, 0xFE, ...Array.from(s).flatMap(ch => [ch.charCodeAt(0) & 0xFF, ch.charCodeAt(0) >> 8])]));
		const saved: Array<{ name: string; data: string }> = [];
		let folder: string | undefined;
		const host = {
			confirm: async () => true,
			manufacturingFiles: async () => [
				{ kind: 'gerber' as const, name: 'Gerber_PCB1.zip', data: toBase64(new Uint8Array([80, 75])) },
				{ kind: 'bom' as const, name: 'BOM_PCB1.csv', data: enc(bom) },
				{ kind: 'pickPlace' as const, name: 'PickAndPlace_PCB1.csv', data: enc('Designator\tMid X\tMid Y\tLayer\tRotation\nR1\t1mm\t2mm\tT\t0\n') },
			],
			saveFiles: async (files: Array<{ name: string; data: string }>, f?: string) => {
				saved.push(...files);
				folder = f;
				return files.map(x => ({ name: x.name, size: x.data.length, path: `/out/${x.name}` }));
			},
		};
		const ctx = { workspace: { host }, locale: 'en' } as never;
		const result = await tool('export_manufacturing').run(ctx, { folder: '/out' }) as { saved: unknown[]; notes: string[] };
		expect(folder).toBe('/out');
		expect(saved.map(s => s.name)).toEqual(['Gerber_PCB1.zip', 'BOM_PCB1_JLC.csv', 'CPL_PCB1_JLC.csv']);
		expect(new TextDecoder().decode(fromBase64(saved[1]!.data))).toContain('X,R1,R0603,C1');
		expect(result.notes).toEqual(['BOM: 1 lines', 'CPL: 1 parts']);

		const refused = { ...host, confirm: async () => false };
		expect(await tool('export_manufacturing').run({ workspace: { host: refused }, locale: 'en' } as never, {})).toEqual({ cancelled: true });
	});

	it('check_interconnects reads every board through the host', async () => {
		const netlist = (nets: string[]) => JSON.stringify({ components: { c1: { props: { 'Designator': 'J1', 'Supplier Part': 'C1' }, pinInfoMap: Object.fromEntries(nets.map((n, i) => [String(i + 1), { name: String(i + 1), number: String(i + 1), net: n }])) } } });
		const host = {
			listBoards: async () => [{ board: 'B1', schematic: 'S1' }, { board: 'B2', schematic: 'S2' }, { board: 'B3' }],
			readBoardNetlist: async (b: string) => ({ board: b, text: netlist(b === 'B1' ? ['GND', 'TX', 'RX'] : ['GND', 'RX', 'TX']) }),
		};
		const result = await tool('check_interconnects').run({ workspace: { host }, locale: 'en' } as never, {}) as { boards: string[]; pairs: Array<{ pins: Array<{ status: string }> }> };
		expect(result.boards).toEqual(['B1', 'B2']);
		expect(result.pairs[0]!.pins.map(p => p.status)).toEqual(['ok', 'swap', 'swap']);
	});
});
