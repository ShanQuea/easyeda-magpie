import { defineRule } from '../engine/types';

export default defineRule({
	id: 'PCB-007',
	category: 'layout',
	severity: 'warning',
	title: {
		zh: '钻孔密度超出嘉立创常规',
		en: 'Drill density above the JLCPCB standard',
	},
	description: {
		zh: '嘉立创按每平米孔数收费，超过上限要加收钻孔费，小板过孔打得密时很容易踩到。数过孔和通孔焊盘的孔，除以板框面积（板框不是矩形时面积按外接矩形算，结果偏小）。上限取自嘉立创收费说明，下单前以官网为准。',
		en: 'JLCPCB charges extra once holes per square metre exceed its standard, which small boards with dense vias hit easily. Counts via and through-hole pad drills over the outline area (bounding box for non-rectangular boards, which under-counts). The limit is from JLCPCB’s pricing notes; check the site before ordering.',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创钻孔密度加收标准（2026-09 核对）',
		caveat: { zh: '非矩形板按外接矩形算面积，结果偏小', en: 'Non-rectangular boards use the bounding box, so density is underestimated' },
	},
	needs: ['pcb'],
	defaults: {
		holesPerSquareMetre: 150000,
	},
	messages: {
		dense: {
			zh: '板上 {holes} 个孔，面积 {area}，折合每平米 {density} 个，超过嘉立创 {limit} 个/㎡ 的常规上限，会加收钻孔费。去掉多余的过孔，或把板子做大一点',
			en: '{holes} holes over {area} is {density} per m², above JLCPCB’s {limit}/m² standard, so a drilling surcharge applies. Remove redundant vias or enlarge the board',
		},
	},
	run({ get, options, report }) {
		const pcb = get('layout');
		const box = pcb?.board.outline;
		if (!pcb || !box)
			return;
		const area = ((box[2] - box[0]) * (box[3] - box[1])) / 1e6;
		if (area <= 0)
			return;
		const holes = new Set<string>();
		const add = (x: number, y: number) => holes.add(`${x.toFixed(2)},${y.toFixed(2)}`);
		for (const v of pcb.board.vias)
			add(v.x, v.y);
		for (const c of pcb.board.components) {
			for (const p of c.pads) {
				if (p.drill)
					add(p.x, p.y);
			}
		}
		const density = holes.size / area;
		if (density <= options.holesPerSquareMetre)
			return;
		report({
			message: 'dense',
			confidence: 'computed',
			params: {
				holes: holes.size,
				area: `${(area * 1e4).toFixed(1)}cm²`,
				density: Math.round(density),
				limit: options.holesPerSquareMetre,
			},
		});
	},
});
