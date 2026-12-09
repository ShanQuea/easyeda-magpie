import type { Component } from '@jlc-magpie/model';
import type { Topology } from '../analyses';
import { defineRule } from '../engine/types';
import { listRefs } from './util';

/** 收发器上通向板外的脚 */
const BUS_PIN = /^(?:CAN_?[HL]|D\+|D-|DP\d?|DM\d?|DN\d?|USB_?D[PMN+-])$/i;
const RS485_PIN = /^[AB]$/;
const RS485_PART = /485|MAX3485|SP3485|SIT3088|THVD/i;
const PROTECTION = /TVS|ESD|USBLC|SRV0|NUP|SMAJ|SMBJ|SM712|RCLAMP|PRTR/i;

export default defineRule({
	id: 'ESD-001',
	category: 'protection',
	severity: 'warning',
	title: {
		zh: '对外接口没有 ESD 保护',
		en: 'External interface without ESD protection',
	},
	description: {
		zh: 'CAN、RS485、USB 这类会插拔、走线出板的总线，收发器脚直接通到连接器而网络上没有任何接地的 TVS/ESD 器件时提醒。经串联电阻、磁珠再到连接器的也算同一条线。',
		en: 'Flags CAN, RS485 and USB lines that run from the transceiver to a connector with no TVS/ESD device to ground anywhere on the line, following through series resistors and ferrites.',
	},
	basis: {
		kind: 'practice',
		source: '对外接口加 TVS/ESD，产品要过 IEC 61000-4-2 静电测试时基本是必需',
		caveat: { zh: '只看线上有没有保护器件，不评估器件等级和摆放位置', en: 'Only checks that a protection device exists, not its rating or placement' },
	},
	defaults: {},
	messages: {
		bare: {
			zh: '{ic} 的 {pins} 经 {connector} 出板，线上没有 TVS/ESD 保护，插拔静电容易打坏收发器。在连接器附近加一颗对应接口的 ESD 器件',
			en: '{pins} of {ic} leave the board through {connector} with no TVS/ESD protection; hot-plug ESD can kill the transceiver. Add an ESD device for this interface near the connector',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		for (const ic of snapshot.components) {
			if (ic.kind !== 'ic')
				continue;
			const rs485 = RS485_PART.test(`${ic.mpn ?? ''} ${ic.description ?? ''}`);
			const pins = ic.pins.filter(p => p.net && (BUS_PIN.test(p.name) || (rs485 && RS485_PIN.test(p.name))));
			const bare: string[] = [];
			const nets: string[] = [];
			let connector: string | undefined;
			for (const pin of pins) {
				const line = follow(pin.net!, ic, topo);
				const conn = line.parts.find(p => p.kind === 'connector');
				if (!conn || line.parts.some(p => isProtection(p, topo)))
					continue;
				connector ??= conn.ref;
				bare.push(pin.name);
				nets.push(...line.nets);
			}
			if (bare.length)
				report({ message: 'bare', confidence: 'heuristic', refs: [ic.ref, connector!], nets, params: { ic: ic.ref, pins: listRefs(bare), connector: connector! } });
		}
	},
});

function follow(start: string, from: Component, topo: Topology): { nets: string[]; parts: Component[] } {
	const nets = [start];
	const parts = new Set<Component>();
	for (let i = 0; i < nets.length && i < 4; i++) {
		for (const { component } of topo.pins(nets[i]!)) {
			if (component === from || parts.has(component))
				continue;
			parts.add(component);
			if (component.kind === 'resistor' || component.kind === 'inductor' || component.kind === 'ferrite') {
				const next = topo.otherEnd(component, nets[i]!);
				if (next && !topo.isGround(next) && !nets.includes(next))
					nets.push(next);
			}
		}
	}
	return { nets, parts: [...parts] };
}

function isProtection(c: Component, topo: Topology): boolean {
	if (c.kind !== 'diode' && c.kind !== 'ic' && c.kind !== 'other')
		return false;
	const text = `${c.mpn ?? ''} ${c.description ?? ''} ${c.params.Type ?? ''}`;
	return PROTECTION.test(text) && c.pins.some(p => topo.isGround(p.net)) && !c.pins.some(p => /^(?:TXD|RXD|VCC|VDD)$/i.test(p.name));
}
