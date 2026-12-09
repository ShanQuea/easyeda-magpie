import type { Component } from '@jlc-magpie/model';
import type { Rails, Topology } from '../analyses';
import { defineRule } from '../engine/types';
import { isSupplyPin, listRefs } from './util';

interface Entry { base: number; straps: Array<{ pin: string[]; weight: number; states: number }>; table?: number[] }
const strap = (pin: string | string[], weight: number, states = 2) => ({ pin: Array.isArray(pin) ? pin : [pin], weight, states });
const abc = (n: number) => Array.from({ length: n }, (_, i) => strap(`A${i}`, 1 << i));

const ADDRESSES: Array<[RegExp, Entry]> = [
	[/^INA2(?:19|26|28)/i, { base: 0x40, straps: [strap('A1', 4, 4), strap('A0', 1, 4)] }],
	// PCA9685 7.1.1
	[/^PCA9685/i, { base: 0x40, straps: abc(6) }],
	[/^ADS1[01]15/i, { base: 0x48, straps: [strap('ADDR', 1, 4)] }],
	[/^BM[EP]280/i, { base: 0x76, straps: [strap('SDO', 1)] }],
	// SHT3x 表 8
	[/^SHT3/i, { base: 0x44, straps: [strap('ADDR', 1)] }],
	[/^MCP4725A1/i, { base: 0x62, straps: [strap('A0', 1)] }],
	[/^MCP4725A2/i, { base: 0x64, straps: [strap('A0', 1)] }],
	[/^MCP4725A3/i, { base: 0x66, straps: [strap('A0', 1)] }],
	[/^MCP4725/i, { base: 0x60, straps: [strap('A0', 1)] }],
	[/^(?:AT|BL|FM)?24C\d/i, { base: 0x50, straps: abc(3) }],
	[/^PCF8574A/i, { base: 0x38, straps: abc(3) }],
	[/^(?:PCF857[45]|MCP23017)/i, { base: 0x20, straps: abc(3) }],
	[/^DS(?:1307|3231)/i, { base: 0x68, straps: [] }],
	[/^(?:MPU-?6050|MPU-?9250|ICM-?20948)/i, { base: 0x68, straps: [strap(['AD0', 'SDO'], 1)] }],
	[/^SSD1306/i, { base: 0x3C, straps: [strap(['SA0', 'D/C', 'DC'], 1)] }],
	[/^BH1750/i, { base: 0, straps: [strap('ADDR', 1)], table: [0x23, 0x5C] }],
	[/^AHT[12]0/i, { base: 0x38, straps: [] }],
	[/^QMC5883/i, { base: 0x0D, straps: [] }],
	[/^HMC5883/i, { base: 0x1E, straps: [] }],
	[/^VL53L[01]X/i, { base: 0x29, straps: [] }],
	[/^MAX3010[25]/i, { base: 0x57, straps: [] }],
	[/^PCF8563/i, { base: 0x51, straps: [] }],
	[/^BMP180/i, { base: 0x77, straps: [] }],
];

const SDA = /^(?:I2C_?)?SDA\d?$/i;
const SCL = /^(?:I2C_?)?SCL\d?$/i;

export default defineRule({
	id: 'ADR-001',
	category: 'interface',
	severity: 'error',
	title: {
		zh: 'I2C 地址冲突',
		en: 'I2C address conflict',
	},
	description: {
		zh: '同一条 I2C 总线上两颗芯片地址一样，两边会同时应答，总线读写错乱。按手册的地址表和地址脚（A0/A1/ADDR/AD0…）实际接到地、电源、SDA 还是 SCL 算出每颗的 7 位地址。只认识表里的芯片；地址脚悬空或接到别处时说明没法判断。',
		en: 'Two chips at the same address on one I2C bus both answer and corrupt traffic. Each chip\'s 7-bit address is worked out from its datasheet table and where its address pins (A0/A1/ADDR/AD0…) go: ground, supply, SDA or SCL. Only chips in the table are checked; floating or odd straps are reported as unknown.',
	},
	basis: {
		kind: 'datasheet',
		source: '各芯片手册的 I2C 地址表',
		caveat: { zh: '只认识表里的芯片；模块板上自带的电阻改地址的情况看不到', en: 'Only chips in the table; address resistors hidden inside modules are invisible' },
	},
	defaults: {},
	messages: {
		conflict: {
			zh: '{refs} 在 {bus} 上都是地址 {addr}，会同时应答。改其中一颗的地址脚，或者分到两条总线',
			en: '{refs} all sit at {addr} on {bus} and will answer together. Re-strap one of them or move it to another bus',
		},
		unknown: {
			zh: '{refs} 的地址脚没有接到地、电源、SDA 或 SCL，算不出地址，确认和 {bus} 上其它芯片不冲突',
			en: 'The address pins of {refs} are not tied to ground, supply, SDA or SCL, so their address is unknown; make sure it does not clash on {bus}',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		const rails = get('rails');
		const buses = new Map<string, Array<{ ref: string; addr?: number }>>();
		for (const c of snapshot.components) {
			const entry = ADDRESSES.find(([re]) => re.test(c.mpn ?? ''))?.[1];
			const sda = c.pins.find(p => SDA.test(p.name))?.net;
			const scl = c.pins.find(p => SCL.test(p.name))?.net;
			if (!entry || !sda || !scl)
				continue;
			const key = `${sda}/${scl}`;
			buses.set(key, [...buses.get(key) ?? [], { ref: c.ref, addr: address(c, entry, sda, scl, topo, rails) }]);
		}
		for (const [bus, devices] of buses) {
			if (devices.length < 2)
				continue;
			const nets = bus.split('/');
			const byAddr = new Map<number, string[]>();
			for (const d of devices) {
				if (d.addr !== undefined)
					byAddr.set(d.addr, [...byAddr.get(d.addr) ?? [], d.ref]);
			}
			for (const [addr, refs] of byAddr) {
				if (refs.length > 1)
					report({ message: 'conflict', confidence: 'computed', refs, nets, params: { refs: listRefs(refs), bus, addr: `0x${addr.toString(16).toUpperCase().padStart(2, '0')}` } });
			}
			const unknown = devices.filter(d => d.addr === undefined).map(d => d.ref);
			if (unknown.length)
				report({ message: 'unknown', severity: 'info', confidence: 'heuristic', refs: unknown, nets, params: { refs: listRefs(unknown), bus } });
		}
	},
});

function address(c: Component, entry: Entry, sda: string, scl: string, topo: Topology, rails: Rails): number | undefined {
	let addr = entry.base;
	for (const s of entry.straps) {
		const net = c.pins.find(p => s.pin.some(name => name.toUpperCase() === p.name.toUpperCase()))?.net;
		const code = !net ? undefined : topo.isGround(net) ? 0 : net === sda ? 2 : net === scl ? 3 : (rails.voltageOf(net)?.value ?? 0) > 0 || isSupplyPin(net) ? 1 : undefined;
		if (code === undefined || code >= s.states)
			return undefined;
		if (entry.table)
			return entry.table[code];
		addr += code * s.weight;
	}
	return addr;
}
