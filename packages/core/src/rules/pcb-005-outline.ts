import { defineRule } from '../engine/types';
import { listRefs } from './util';

export default defineRule({
	id: 'PCB-005',
	category: 'layout',
	severity: 'error',
	title: {
		zh: '板框',
		en: 'Board outline',
	},
	description: {
		zh: '没有板框嘉立创无法生产；器件中心落在板框外，多半是摆件时忘了拖进来。',
		en: 'Without a board outline the board cannot be made; parts centred outside the outline were usually forgotten during placement.',
	},
	basis: {
		kind: 'vendor',
		source: '嘉立创按板框层生产',
	},
	needs: ['pcb'],
	defaults: {},
	messages: {
		missing: {
			zh: 'PCB 上没有板框，嘉立创无法生产。在板框层画出板子外形',
			en: 'The PCB has no board outline and cannot be manufactured. Draw the board shape on the outline layer',
		},
		outside: {
			zh: '{refs} 在板框外面',
			en: '{refs} sit outside the board outline',
		},
	},
	run({ get, report }) {
		const pcb = get('layout');
		if (!pcb)
			return;
		const box = pcb.board.outline;
		if (!box) {
			if (pcb.board.components.length)
				report({ message: 'missing', confidence: 'computed' });
			return;
		}
		const [x1, y1, x2, y2] = box;
		const outside = pcb.board.components.filter(c => c.x < x1 || c.x > x2 || c.y < y1 || c.y > y2).map(c => c.ref);
		if (outside.length)
			report({ message: 'outside', severity: 'warning', confidence: 'computed', refs: outside, params: { refs: listRefs(outside) } });
	},
});
