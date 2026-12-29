import type { ChatMessage } from './llm';
import type { Tool } from './tools';

export type ToolGroup = 'core' | 'bricks' | 'community' | 'shape' | 'schematic-edit' | 'layout' | 'routing' | 'copper-edit' | 'measure' | 'datasheet' | 'manufacturing' | 'calc';

export const TOOL_GROUPS: Record<ToolGroup, { when: string; tools: string[] }> = {
	'core': {
		when: 'always loaded: reading the design, parts, guides, questions, plan and memory',
		tools: ['review_design', 'get_component', 'get_net', 'search_parts', 'keep_out_of_stock', 'get_board', 'get_layout', 'read_guide', 'ask_user', 'locate', 'apply_fix', 'load_tools', 'update_plan', 'remember', 'switch_board', 'design_gift'],
	},
	'bricks': {
		when: 'building a new board from verified circuit bricks (USB-C power, regulators, MCU, LEDs, buttons, displays, sensors) and trying it out in a browser simulator before it is made: the most reliable way to create a design, especially for beginners',
		tools: ['find_bricks', 'get_brick', 'plan_bricks', 'draw_bricks', 'make_board', 'adjust_board', 'new_brick', 'check_brick', 'verify_bricks', 'simulate_board', 'play_on_phone'],
	},
	'community': {
		when: 'the online brick community: finding and installing circuits other people made, sharing the user\'s own, confirming on a real board that one works',
		tools: ['find_community_bricks', 'install_brick', 'share_brick', 'brick_self_test', 'report_build', 'review_community'],
	},
	'shape': {
		when: 'shaped boards: a heart, star, cloud, cat or a traced picture as the board outline, LEDs in a ring along the edge, pictures on the silkscreen',
		tools: ['preview_shape', 'set_shape_outline', 'place_along_outline', 'add_silkscreen_image'],
	},
	'schematic-edit': {
		when: 'drawing blocks and editing the schematic, then syncing it to the PCB',
		tools: ['get_schematic_blocks', 'get_part_pins', 'draw_block', 'add_part', 'connect_pin', 'disconnect_pin', 'rename_net', 'rename_part', 'move_part', 'delete_parts', 'change_value', 'replace_part', 'set_sheet_size', 'rename_page', 'check_schematic', 'update_pcb'],
	},
	'layout': {
		when: 'board outline and placing parts on the PCB, judging placement',
		tools: ['get_layout_context', 'set_board_outline', 'compare_board_sizes', 'choose_assembly', 'choose_test_access', 'place_parts', 'place_by_pin', 'arrange', 'place_designators', 'plan_layout', 'apply_layout', 'plan_placement', 'apply_placement', 'preview_layout', 'compare_layouts', 'get_decoupling', 'view_3d'],
	},
	'routing': {
		when: 'routing plan, autorouting, pours, design rules and native DRC',
		tools: ['get_routing_plan', 'set_routing_plan', 'set_routing_strategy', 'route_board', 'apply_routing', 'get_design_rules', 'set_design_rules', 'add_keepout', 'set_copper_layer_count', 'pour_ground', 'check_ground', 'connect_ground', 'repair_track_clearance', 'run_drc'],
	},
	'copper-edit': {
		when: 'hand-editing tracks and vias, drawing or deleting copper',
		tools: ['get_tracks', 'edit_tracks', 'draw_copper', 'delete_copper'],
	},
	'measure': {
		when: 'measuring nets, distances and clearances, power budget, recording verified assumptions',
		tools: ['measure_net', 'measure_distance', 'measure_clearance', 'measure_route_paths', 'get_design_constraints', 'get_power_budget', 'set_assumptions'],
	},
	'datasheet': {
		when: 'reading a part\'s datasheet for a specific decision',
		tools: ['get_component_guidance'],
	},
	'manufacturing': {
		when: 'fabrication and assembly output and checks',
		tools: [],
	},
	'calc': {
		when: 'engineering calculators: dividers, filters, LED resistor, trace/via current, crystal caps, regulator thermal, microstrip impedance',
		tools: ['calc_voltage_divider', 'calc_feedback_divider', 'calc_filter', 'calc_led_resistor', 'calc_trace_current', 'calc_via_current', 'calc_crystal_caps', 'calc_regulator_thermal', 'calc_microstrip'],
	},
};

const MEMBER = new Map<string, ToolGroup>(Object.entries(TOOL_GROUPS).flatMap(([group, g]) => g.tools.map(name => [name, group as ToolGroup] as const)));

export const isToolGroup = (name: unknown): name is ToolGroup => typeof name === 'string' && Object.hasOwn(TOOL_GROUPS, name);

export function groupOf(tool: Pick<Tool, 'name' | 'group'>): ToolGroup | undefined {
	return tool.group ?? MEMBER.get(tool.name);
}

export function loadedGroups(history: ChatMessage[], tools: Tool[], preload: Iterable<string> = []): Set<ToolGroup> {
	const byName = new Map(tools.map(t => [t.name, t]));
	const loaded = new Set<ToolGroup>(['core']);
	for (const g of preload) {
		if (isToolGroup(g))
			loaded.add(g);
	}
	for (const message of history) {
		if (message.role !== 'assistant')
			continue;
		for (const block of message.content) {
			if (block.type !== 'tool_use')
				continue;
			if (block.name === 'load_tools') {
				for (const g of Array.isArray(block.input.groups) ? block.input.groups : []) {
					if (isToolGroup(g))
						loaded.add(g);
				}
			}
			const tool = byName.get(block.name);
			const group = tool && groupOf(tool);
			if (group)
				loaded.add(group);
		}
	}
	return loaded;
}

export function isLoaded(tool: Tool, loaded: Set<ToolGroup>): boolean {
	const group = groupOf(tool);
	return !group || loaded.has(group);
}

export function toolCatalog(tools: Tool[]): string {
	const lines = (Object.keys(TOOL_GROUPS) as ToolGroup[]).flatMap((group) => {
		const names = tools.filter(t => groupOf(t) === group).map(t => t.name);
		return names.length ? [`- ${group}: ${TOOL_GROUPS[group].when}. ${names.join(', ')}`] : [];
	});
	return `\n\nTool groups (only core is loaded at the start; call load_tools with every group the next stage needs, several at once, before that stage; loaded groups stay for the whole conversation. Calling a listed tool whose group is not loaded loads it automatically. Keep small requests on core):\n${lines.join('\n')}`;
}
