import { defineRule } from '../engine/types';

const ACTIVE_HIGH = /^(?:EN\d*|CE|RUN|ON|EN\/UVLO|ENABLE)$/i;
const ACTIVE_LOW = /^(?:[~N]?SHDN|[~N]?SD|[~N]?STBY|[~N]?SLEEP)#?$/i;

export default defineRule({
	id: 'PWR-004',
	category: 'power',
	severity: 'warning',
	title: {
		zh: '稳压器使能脚悬空或接死',
		en: 'Regulator enable pin floating or tied off',
	},
	description: {
		zh: '稳压器的 EN / CE / SHDN 脚没连、或者只连了自己（标签写错），很多芯片没有内部上拉，悬空时不启动或时好时坏；高有效的 EN 接地则永远不会启动。',
		en: 'A regulator EN / CE / SHDN pin that is unconnected, or alone on its net (often a mistyped label). Many parts have no internal pull-up and will not start, or start erratically. An active-high EN tied to ground never starts.',
	},
	basis: {
		kind: 'practice',
		source: '稳压器使能脚不要悬空，除非手册写明有内部上拉',
	},
	defaults: {},
	messages: {
		floating: {
			zh: '{ref} 的 {pin} 脚悬空，确认手册里有内部上拉，否则接到输入电源或控制脚',
			en: '{ref} pin {pin} is floating; unless the datasheet shows an internal pull-up, tie it to the input or a control signal',
		},
		grounded: {
			zh: '{ref} 的 {pin} 脚接地，芯片永远不会启动',
			en: '{ref} pin {pin} is grounded, so the regulator never starts',
		},
	},
	run({ get, report }) {
		const topo = get('topology');
		for (const { component: c } of get('regulators')) {
			for (const pin of c.pins) {
				const high = ACTIVE_HIGH.test(pin.name);
				if (!high && !ACTIVE_LOW.test(pin.name))
					continue;
				const params = { ref: c.ref, pin: pin.name };
				if (!pin.net || topo.pins(pin.net).length < 2)
					report({ message: 'floating', confidence: 'heuristic', refs: [c.ref], nets: pin.net ? [pin.net] : [], params });
				else if (high && topo.isGround(pin.net))
					report({ message: 'grounded', severity: 'error', confidence: 'heuristic', refs: [c.ref], nets: [pin.net], params });
			}
		}
	},
});
