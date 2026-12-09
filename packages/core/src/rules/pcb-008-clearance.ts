import type { Localized } from '@jlc-magpie/model';
import type { Copper } from '../analyses/geometry';
import type { Layout } from '../analyses/layout';
import type { Rails } from '../analyses/rails';
import { boxGap, copperOf, gap, sharedLayers } from '../analyses/geometry';
import { defineRule } from '../engine/types';

const VOLTS = [15, 30, 50, 100, 150, 170, 250, 300, 500];

const TABLE = {
	B1: [0.05, 0.05, 0.1, 0.1, 0.2, 0.2, 0.2, 0.2, 0.25, 0.0025],
	B2: [0.1, 0.1, 0.6, 0.6, 0.6, 1.25, 1.25, 1.25, 2.5, 0.005],
	B4: [0.05, 0.05, 0.13, 0.13, 0.4, 0.4, 0.4, 0.4, 0.8, 0.00305],
	A5: [0.13, 0.13, 0.13, 0.13, 0.4, 0.4, 0.4, 0.4, 0.8, 0.00305],
	A6: [0.13, 0.25, 0.4, 0.5, 0.8, 0.8, 0.8, 0.8, 1.5, 0.00305],
	A7: [0.13, 0.13, 0.13, 0.13, 0.4, 0.4, 0.4, 0.8, 0.8, 0.00305],
} as const;
export type SpacingClass = keyof typeof TABLE;

const CLASS_NAME: Record<SpacingClass, Localized> = {
	B1: { zh: 'B1 内层', en: 'B1 internal' },
	B2: { zh: 'B2 外层无阻焊', en: 'B2 external uncoated' },
	B4: { zh: 'B4 外层有阻焊', en: 'B4 external with solder mask' },
	A5: { zh: 'A5 外层涂三防漆', en: 'A5 external conformal coated' },
	A6: { zh: 'A6 外露焊盘', en: 'A6 exposed termination' },
	A7: { zh: 'A7 涂三防漆的焊盘', en: 'A7 coated termination' },
};

export type Coating = 'mask' | 'none' | 'conformal';

export function ipc2221Spacing(cls: SpacingClass, volts: number): number {
	const row = TABLE[cls];
	const i = VOLTS.findIndex(v => volts <= v);
	return i >= 0 ? row[i]! : row[8]! + (volts - 500) * row[9]!;
}

function classOf(c: Copper, layer: string, coating: Coating): SpacingClass {
	if (layer !== 'top' && layer !== 'bottom')
		return 'B1';
	if (c.what === 'pad')
		return coating === 'conformal' ? 'A7' : 'A6';
	return coating === 'conformal' ? 'A5' : coating === 'mask' ? 'B4' : 'B2';
}

export interface ClearanceSpot {
	nets: [string, string];
	volts: number;
	gap: number;
	need: number;
	cls: SpacingClass;
	layer: string;
	x: number;
	y: number;
	parts: [Copper, Copper];
}

export function clearances(pcb: Layout, rails: Rails, coating: Coating, only?: (a: string, b: string) => boolean, includePassing = false): ClearanceSpot[] {
	const volts = new Map<string, number>();
	const items = copperOf(pcb.board).filter((c) => {
		if (!volts.has(c.net))
			volts.set(c.net, rails.voltageOf(c.net)?.value ?? Number.NaN);
		return !Number.isNaN(volts.get(c.net)!);
	});
	if (items.length < 2)
		return [];
	const values = [...volts.values()].filter(v => !Number.isNaN(v));
	const span = Math.max(...values) - Math.min(...values);
	const reach = includePassing ? Infinity : Math.max(...(Object.keys(TABLE) as SpacingClass[]).map(c => ipc2221Spacing(c, span)));
	items.sort((a, b) => a.box[0] - b.box[0]);
	const worst = new Map<string, ClearanceSpot>();
	for (let i = 0; i < items.length; i++) {
		const a = items[i]!;
		for (let j = i + 1; j < items.length && items[j]!.box[0] - a.box[2] <= reach; j++) {
			const b = items[j]!;
			if (a.net === b.net || (a.ref && a.ref === b.ref))
				continue;
			if (only && !only(a.net, b.net))
				continue;
			const dv = Math.abs(volts.get(a.net)! - volts.get(b.net)!);
			if (!dv || boxGap(a.box, b.box) > reach)
				continue;
			for (const layer of sharedLayers(a, b, pcb.board.copperLayers)) {
				const ca = classOf(a, layer, coating);
				const cb = classOf(b, layer, coating);
				const [cls, need] = [ca, cb].map(c => [c, ipc2221Spacing(c, dv)] as const).sort((x, y) => y[1] - x[1])[0]!;
				if (!includePassing && boxGap(a.box, b.box) >= need)
					continue;
				const g = gap(a.shape, b.shape);
				// 重叠是短路，归 DRC 管
				if (g.d <= 0 || (!includePassing && g.d >= need))
					continue;
				const key = [a.net, b.net].sort().join('\0');
				const prev = worst.get(key);
				if (!prev || g.d / need < prev.gap / prev.need)
					worst.set(key, { nets: [a.net, b.net].sort() as [string, string], volts: dv, gap: g.d, need, cls, layer, x: g.x, y: g.y, parts: [a, b] });
			}
		}
	}
	return [...worst.values()].sort((a, b) => a.gap / a.need - b.gap / b.need);
}

export function describe(c: Copper): Localized {
	if (c.what === 'pad')
		return { zh: `${c.ref}.${c.pad} 焊盘`, en: `pad ${c.ref}.${c.pad}` };
	if (c.trackId)
		return { zh: `走线 ${c.trackId}`, en: `track ${c.trackId}` };
	return c.what === 'via' ? { zh: '过孔', en: 'a via' } : { zh: '走线', en: 'a track' };
}

const mm = (v: number) => `${Number(v.toFixed(2))}mm`;

export default defineRule({
	id: 'PCB-008',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '不同电压网络间距不够',
		en: 'Clearance too small for the voltage',
	},
	description: {
		zh: '按 IPC-2221B 表 6-1，两个网络之间的最小电气间距随压差和位置变：内层用 B1，外层走线和过孔有阻焊用 B4，外露焊盘用 A6，涂三防漆时用 A5/A7。电压取自电源分析（电源轨、地、配置里写的网络电压），不知道电压的网络不查。量的是同一层上铜到铜的最近距离；铺铜只有外框，不参与。',
		en: 'IPC-2221B Table 6-1 sets the minimum spacing between nets by their voltage difference and where the copper is: B1 internal, B4 for masked outer tracks and vias, A6 for exposed pads, A5/A7 with conformal coating. Voltages come from the power analysis (rails, ground and configured net voltages); nets of unknown voltage are skipped. Measures copper-to-copper distance on each layer; pours are not included.',
	},
	basis: {
		kind: 'standard',
		source: 'IPC-2221B 表 6-1 电气间距',
		caveat: {
			zh: '这是功能间距，接市电等需要安规认证的产品还要按 IEC 62368-1 查爬电距离和电气间隙；焊盘按外接矩形算，斜放的焊盘偏近；铺铜不查；2023 年的 IPC-2221C 对阻焊层的取值更严',
			en: 'This is functional spacing; mains products also need IEC 62368-1 creepage and clearance. Pads use their bounding box, so rotated pads read closer; pours are not checked; IPC-2221C (2023) is stricter for solder-masked copper',
		},
	},
	needs: ['pcb'],
	defaults: {
		coating: 'mask' as Coating,
	},
	messages: {
		close: {
			zh: '{a} 和 {b} 压差 {volts}，在 {layer} 上 {what} 附近的间距为 {gap}，低于灵鹊按 IPC-2221B 表 6-1 查得的审查阈值 {need}（取两对象中较严的 {cls}）',
			en: '{a} and {b} differ by {volts}; on {layer} near {what} their gap is {gap}, below Magpie’s {need} review threshold (the stricter of the two IPC-2221B Table 6-1 classes, {cls})',
		},
	},
	run({ get, options, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		for (const s of clearances(pcb, get('rails'), options.coating)) {
			const [p, q] = s.parts.map(describe) as [Localized, Localized];
			report({
				message: 'close',
				confidence: 'computed',
				refs: [...new Set(s.parts.flatMap(c => c.ref ? [c.ref] : []))],
				nets: s.nets,
				params: {
					a: s.nets[0],
					b: s.nets[1],
					volts: `${Number(s.volts.toFixed(1))}V`,
					layer: s.layer,
					what: { zh: `${p.zh}和${q.zh}（${mm(s.x)}, ${mm(s.y)}）`, en: `${p.en} and ${q.en} (${mm(s.x)}, ${mm(s.y)})` },
					gap: mm(s.gap),
					need: mm(s.need),
					cls: CLASS_NAME[s.cls],
				},
			});
		}
	},
});
