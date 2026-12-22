import type { Quantity } from '@jlc-magpie/model';
import type { AnalysisContext } from '../engine/types';
import type { Topology } from './topology';
import { quantity } from '@jlc-magpie/model';

export interface Rail {
	net: string;
	voltage: Quantity;
	source: 'config' | 'regulator' | 'name' | 'pin';
	nominal?: Quantity;
}

export interface Rails {
	readonly all: readonly Rail[];
	get: (net: string) => Rail | undefined;
	voltageOf: (net: string | undefined) => Quantity | undefined;
}

// +3V3、VDD_1V8
const SPLIT_RE = /(?:^|[^A-Z0-9.])[+-]?(\d+)V(\d+)(?!\d)/i;
const PLAIN_RE = /(?:^|[^A-Z0-9.])[+-]?(\d+(?:\.\d+)?)V(?![A-Z0-9])/i;
// V3P3、1P8V
const P_RE = /(?:^|[^A-Z0-9.])[+-]?V?(\d+)P(\d+)V?(?![A-Z0-9])/i;

const SIGNAL_PREFIXES = new Set([
	'PWM',
	'EN',
	'ENA',
	'ENABLE',
	'GATE',
	'SENSE',
	'SNS',
	'VSNS',
	'LEVEL',
	'TX',
	'RX',
	'SDA',
	'SCL',
	'SCK',
	'MOSI',
	'MISO',
	'CS',
	'SS',
	'INT',
	'IRQ',
	'INTR',
	'RST',
	'RESET',
	'DIR',
	'STEP',
	'CLK',
	'CLOCK',
	'ALERT',
	'FAULT',
	'FLAG',
	'IO',
	'GPIO',
	'TRIG',
	'SYNC',
	'CTRL',
	'DATA',
	'DIN',
	'DOUT',
	'SIG',
	'DRV',
	'FB',
	'COMP',
	'ADC',
	'DAC',
	'SWD',
	'SWDIO',
	'SWCLK',
]);
const SIGNAL_SUFFIXES = new Set([
	'EN',
	'ENABLE',
	'ON',
	'OFF',
	'FB',
	'PG',
	'OK',
	'DET',
	'SENSE',
	'PGOOD',
	'PWRGD',
	'PGD',
	'GOOD',
	'SNS',
	'MON',
	'DETECT',
	'CTRL',
	'CTL',
	'SHDN',
	'RESET',
	'RST',
	'NEN',
]);

export function voltageFromNetName(net: string): Quantity | undefined {
	const negative = /^(?:-|NEG|\(-\))/i.test(net);
	net = net.replace(/^(?:NEG|\(-\))/i, '');
	let value: number | undefined;
	let at = -1;
	let len = 0;
	for (const [re, read] of [[SPLIT_RE, (m: RegExpExecArray) => Number(`${m[1]}.${m[2]}`)], [P_RE, (m: RegExpExecArray) => Number(`${m[1]}.${m[2]}`)], [PLAIN_RE, (m: RegExpExecArray) => Number(m[1])]] as const) {
		const m = re.exec(net);
		if (m) {
			value = read(m);
			at = m.index;
			len = m[0].length;
			break;
		}
	}
	if (value === undefined)
		return undefined;
	const words = (text: string) => text.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
	if (words(net.slice(0, at)).some(w => SIGNAL_PREFIXES.has(w.replace(/\d+$/, ''))))
		return undefined;
	const next = words(net.slice(at + len))[0];
	if (next && SIGNAL_SUFFIXES.has(next))
		return undefined;
	return quantity(negative ? -value : value, 'V');
}

const USB_VBUS = /^VBUS(?:$|[^A-Z])/i;
const USB_CC = /^CC\d?$/i;
const USB_DATA = /^(?:D[+\-]|D[PMN]\d?|USB_?D[PMN+\-])$/i;

function isUsbSupply(topo: Topology, net: string): boolean {
	return topo.pins(net).some(({ component, pin }) => {
		if (component.kind !== 'connector' || !USB_VBUS.test(pin.name))
			return false;
		const cc = component.pins.filter(p => USB_CC.test(p.name));
		if (!cc.length && !component.pins.some(p => USB_DATA.test(p.name)))
			return false;
		return !cc.some(p => p.net && !topo.isGround(p.net) && topo.pins(p.net).some(o => o.component.kind === 'ic'));
	});
}

export function rails(ctx: AnalysisContext): Rails {
	const topo = ctx.get('topology');
	const map = new Map<string, Rail>();

	for (const net of topo.netNames) {
		if (topo.isGround(net))
			continue;
		const nominal = voltageFromNetName(net);
		if (nominal) {
			map.set(net, { net, voltage: nominal, source: 'name', nominal });
			continue;
		}
		const fromPin = topo.pins(net).map(({ component, pin }) => component.kind === 'ic' ? voltageFromNetName(pin.name) : undefined).find(Boolean);
		if (fromPin)
			map.set(net, { net, voltage: fromPin, source: 'pin' });
		else if (isUsbSupply(topo, net))
			map.set(net, { net, voltage: quantity(5, 'V'), source: 'pin' });
	}
	for (const reg of ctx.get('regulators')) {
		if (!reg.outputNet || !reg.vout)
			continue;
		const nominal = map.get(reg.outputNet)?.nominal;
		map.set(reg.outputNet, { net: reg.outputNet, voltage: reg.vout, source: 'regulator', nominal });
	}
	for (const [net, voltage] of ctx.config.rails) {
		map.set(net, { net, voltage, source: 'config', nominal: map.get(net)?.nominal });
	}

	const ZERO = quantity(0, 'V');
	return {
		all: [...map.values()],
		get: net => map.get(net),
		voltageOf: net => topo.isGround(net) ? ZERO : net ? map.get(net)?.voltage : undefined,
	};
}
