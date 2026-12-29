import type { BoardComponent, Component } from '@jlc-magpie/model';
import { defineRule } from '../engine/types';

const SENSOR = /\b(?:AHT[1-3]\d|SHT[2-4]\d|SHTC\d|DHT\d\d|HDC\d{3,4}|HTU2\d|GXHT\d|BM[EP][23]\d\d|LM75|TMP1\d\d|DS18B20|MCP9808)/i;
const HOT = /\b(?:WS28\d\d|SK68\d\d|ESP32|ESP8266|ESP8285)/i;
const textOf = (c: Component) => `${c.mpn ?? ''} ${c.description ?? ''}`;

export default defineRule({
	id: 'PCB-010',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '温度探头挨着发热的件',
		en: 'Temperature sensor next to a heat source',
	},
	description: {
		zh: '温湿度、温度芯片量的是自己身上的温度。旁边几毫米就是彩灯、线性稳压器或者无线模组，读数会跟着它们升高，温度偏高、湿度偏低。',
		en: 'A temperature or humidity chip measures its own temperature. With RGB LEDs, a linear regulator or a radio module a few millimetres away the reading drifts up with them, and humidity reads low.',
	},
	basis: {
		kind: 'heuristic',
		source: '温湿度芯片手册的布局建议：远离发热器件，必要时开槽隔热',
		caveat: { zh: '5 mm 是经验值；发热多少看灯的亮度和负载，要准就再远些或者开槽', en: '5 mm is a rule of thumb; the real error depends on LED brightness and load. Move farther or cut a slot for accuracy' },
	},
	needs: ['pcb'],
	defaults: {
		/** 两个件边到边至少这么远，mm */
		minGap: 5,
	},
	messages: {
		close: {
			zh: '{ref}（{mpn}）离发热的 {hot} 只有 {gap}，量出来的温度会偏高。挪到离灯、稳压芯片和主控远的板边',
			en: '{ref} ({mpn}) is only {gap} from {hot}, which gets warm, so it will read high. Move it to a board edge away from LEDs, the regulator and the MCU',
		},
	},
	run({ snapshot, get, options, report }) {
		const placed = new Map(snapshot.board?.components.map(c => [c.ref, c]));
		const linear = new Set(get('regulators').filter(r => r.topology === 'linear').map(r => r.component.ref));
		const hot = snapshot.components.filter(c => linear.has(c.ref) || HOT.test(textOf(c)));
		for (const c of snapshot.components) {
			const at = c.kind === 'ic' || c.kind === 'other' ? placed.get(c.ref) : undefined;
			if (!at || !SENSOR.test(textOf(c)))
				continue;
			const near = hot.flatMap((h) => {
				const p = h.ref === c.ref ? undefined : placed.get(h.ref);
				return p ? [{ ref: h.ref, gap: gapOf(at, p) }] : [];
			}).filter(h => h.gap < options.minGap).sort((a, b) => a.gap - b.gap);
			if (!near.length)
				continue;
			report({
				message: 'close',
				confidence: 'computed',
				refs: [c.ref, ...near.map(h => h.ref)],
				params: { ref: c.ref, mpn: c.mpn ?? '?', hot: near.slice(0, 3).map(h => h.ref).join('、'), gap: `${near[0]!.gap.toFixed(1)}mm` },
			});
		}
	},
});

function gapOf(a: BoardComponent, b: BoardComponent): number {
	const [p, q] = [boxOf(a), boxOf(b)];
	return Math.hypot(Math.max(0, p[0] - q[2], q[0] - p[2]), Math.max(0, p[1] - q[3], q[1] - p[3]));
}

function boxOf(c: BoardComponent): readonly [number, number, number, number] {
	if (c.body)
		return c.body;
	const xs = c.pads.flatMap(p => [p.x - p.width / 2, p.x + p.width / 2]);
	const ys = c.pads.flatMap(p => [p.y - p.height / 2, p.y + p.height / 2]);
	return xs.length ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] : [c.x, c.y, c.x, c.y];
}
