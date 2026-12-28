import type { Tool } from './tools';

interface Guide {
	/** 什么时候该读，列在系统提示词的目录里 */
	when: string;
	body: string;
}

export const GUIDES: Record<string, Guide> = {
	'layout': {
		when: 'before placing parts on any PCB, and when judging a layout',
		body: `How experienced designers lay out a board:
- Floorplan first, in words: connectors and anything the user touches on the edges, facing out; power enters at one place and flows one way (connector → protection → regulator → loads); the main chip in the middle of what it talks to; noisy parts (switching regulators, relays, motor drivers) on one side, sensitive parts (crystal, analog inputs, antenna) on the other.
- Group by function, one block per function, and keep each block compact. Parts that connect directly sit next to each other; long ratsnest lines across the board mean the floorplan is wrong, not that the router has work to do.
- Every crossing ratsnest line becomes a via pair on a 2-layer board. Before applying a layout, look for nets that cross each other (get_layout image) and fix them by turning or swapping parts: turn the chip so the pins of each block face that block, mirror a row of passives, swap which side of the chip a block sits on.
- Leave routing room: around fine-pitch chips (QFP/QFN) keep the first 1-2 mm outside the pins free of other parts so tracks can fan out; between a connector and its chip leave a channel as wide as the tracks that run through it.
- Orientation follows the connections: a two-pin part's pads point toward what each end connects to, so a resistor between a pin above and a pin below stands vertically; tidy rows do not mean every part lies the same way. get_layout turnParts lists parts lying across their connections.
- Make it look deliberate: passives of a block in rows or columns with their centres aligned and, where they connect the same way, the same orientation, the same spacing between neighbours, decoupling caps all facing their pins the same way. Odd angles (45°) only when there is a reason. arrange does rows and columns with an even gap; place_by_pin puts a part at the pin it serves.
- Order of work: connectors and big parts (place_parts), then the main chip, then block by block the small parts (place_by_pin, arrange), looking at get_layout after each block. Small parts belong to a block next to their chip; never leave them scattered along the board edges or around mounting holes because that is where there was space. If a block does not fit, move the block or turn its chip, do not spread its parts out.
- Connectors are fixed first and by hand (place_parts): on the edge the enclosure or the user expects, plug side facing out, flush with the edge or overhanging it. get_layout lists which way each plug faces and how far it is from its edge; every connectorIssues line is a mistake to fix before routing. When the plug side is unknown, look at the part in view_3d or ask the user.
- Keep parts off the board edge by at least the copper-to-outline rule (get_design_rules edge), except connectors that overhang on purpose. Leave the corners free for mounting holes when the board will be screwed down.
- Designators: readable in at most two directions (0° and 90°), next to their part, never on pads, vias or other parts (place_designators).`,
	},
	'decoupling': {
		when: 'before placing decoupling / bulk capacitors or judging get_decoupling',
		body: `Decoupling placement:
- One small cap (typically 100 nF) per supply pin or pin pair, on the same side as the chip, as close to that pin as the pads allow. The path that matters is supply pin → cap → ground return: keep both short, with the cap between the pin and the rest of the supply net, not hanging off a branch.
- On a 2-layer board with a ground pour, the cap's ground pad needs its own via to the pour right at the pad (route_board gives a via to pads its tracks would close in, check_ground stitches the rest; name a pad in stitchPads only when it must have the closest via); a cap whose ground goes a long way round does little.
- Smallest value closest to the pin. Bulk caps (µF) can sit a few mm away, near where the supply enters the chip's area or at the regulator output.
- Analog supplies (VDDA, AVCC, VREF) get their own cap at their pin; follow the datasheet when it asks for a ferrite or extra filtering.
- Judge "close enough" from the chip's speed and the datasheet's layout example, not from a fixed distance.`,
	},
	'switching-regulator': {
		when: 'before placing or routing a buck / boost / DC-DC converter',
		body: `Switching regulator layout (the most layout-sensitive block on most boards):
- Read the regulator datasheet's layout guidelines and example first and follow them over anything here.
- Hot loop: for a buck, the input capacitor, the switch (or the IC's VIN and GND pins) and back to the cap carry pulsed current. Make that loop as small as possible: input cap right at VIN/GND pins, same layer, no vias in the loop.
- Switch node (SW / LX): as small an area of copper as the current allows, short to the inductor. It radiates; keep it away from the feedback pin, the crystal, antennas and analog inputs, and do not run other signals under it.
- Inductor next to the SW pin; output cap next to the inductor's output, its ground near the input cap's ground.
- Feedback divider right at the FB pin, connected to the output at the output cap (after the inductor), routed away from SW and the inductor. The FB node is high-impedance and picks up noise easily.
- Solid ground under the whole block; exposed pads need thermal vias to the ground pour on the other layer.
- In set_routing_plan, mark SW as switch-node and the power path as high-current so they get width and keep-away.`,
	},
	'motor': {
		when: 'before choosing parts for anything that drives a motor (FOC, gimbal, force-feedback knob, stepper, brushed) or measures motor current',
		body: `Motor drivers: the parts have to fit each other, and the mistakes do not show in any rule check.
- Decide how current is measured before choosing the main chip, because they depend on each other:
  - Low-side shunts (resistor between the half-bridge and ground) only carry the phase current while the low-side switch is on, so every ADC reading must be triggered by the PWM timer in the middle of that window. That takes a motor-control timer tied to the ADC: STM32 advanced timers, MCPWM on ESP32 / ESP32-S3 / ESP32-C6. ESP32-C3 and ESP32-S2 have no MCPWM, and SimpleFOC does not support low-side sensing on them.
  - In-line shunts (resistor in series with the motor lead) can be read at any moment and work with any chip that has enough ADC pins, including ESP32-C3. The amplifier sees the full PWM swing on both inputs, so it must be made for that (such as INA240); an ordinary op-amp or current-sense amplifier is not.
  - Two phases are enough for FOC, the third is minus the sum of the other two; measure three when the user asks for it or pins allow.
- Current flows both ways: bias the amplifier output at half its supply, then check the range: peak amps × shunt ohms × gain must stay within what is left on each side, and not so small that noise wins. Also check the shunt's power, I²R at peak.
- Count pins first: PWM per phase (3 or 6), enable, fault, one ADC per measured phase, the encoder bus, plus everything else on the board. Avoid ADC pins the chip cannot use together with its radio; the chip manual says which.
- The driver's supply range, its peak and continuous current, and its logic levels all come from its manual. A driver that needs 8 V will not run from a 5 V USB port: say so if the user expects that.
- A motor that is braked or turned by hand pushes energy back into the supply. Put the bulk capacitance the driver manual asks for (usually an electrolytic of 100 µF or more besides the ceramics) right at its supply pins, and check that nothing on that rail is destroyed when it rises.
- The motor must stay off while the main chip boots: pull the enable (or the PWM inputs) to the off level with a resistor.
- Magnetic angle sensor: its centre sits on the shaft axis, on the board side that faces the magnet, at the gap the manual gives; keep steel screws and heavy-current tracks away from it. Interfaces differ in speed: I2C is fine for a knob, a fast motor wants SPI or ABZ.
- State the amps of motor outputs, shunt ends and switch nodes in the brick (amps), keep each shunt's amplifier beside it, and use 4 layers when small analog signals share the board with the motor current.`,
	},
	'crystal': {
		when: 'before placing a crystal or oscillator, or checking its load capacitors',
		body: `Crystals:
- Crystal as close to the MCU's oscillator pins as possible, on the same side, with the two traces short and similar in length; load caps right at the crystal, their grounds together and straight to ground.
- Nothing else routed between the crystal and the MCU or under the crystal on the other layer; keep switching nodes and clock-rich signals away.
- Load caps: C = 2 × (CL − Cstray), where CL is the crystal's load capacitance from its datasheet and Cstray is the board and pin capacitance, commonly taken as 2-5 pF. If CL is not known, say so and ask the user to check the crystal datasheet; do not guess.
- Keep the crystal away from the board edge and from mounting holes (mechanical stress).`,
	},
	'usb': {
		when: 'before placing or routing USB (connector, ESD, MCU USB pins)',
		body: `USB:
- Full speed (12 Mbit/s, e.g. STM32F1/F4 FS, ESP32-S3 native USB, CH32): edges of a few ns over a few cm of trace, so impedance control is not needed. Route D+ and D- side by side, similar length, on one layer, as short as possible, no stubs and preferably no vias. Do not ask the user to change differential pair rules for full-speed USB.
- High speed (480 Mbit/s): 90 Ω differential impedance needs a controlled stackup (usually 4 layers); tell the user it is an order-time setting and check the board for it.
- ESD protection (e.g. USBLC6) right at the connector, the lines passing through its pads on the way to the chip, not branched off.
- A Type-C plug whose footprint passes the design rules by itself: C165948 (16 pins, used by the built-in bricks). Several others in the library have pads closer to their slots than the rule allows, and no layout can fix that.
- Type-C as a device: CC1 and CC2 each need their own 5.1 kΩ to ground. Some MCUs (STM32F103 family) need an external 1.5 kΩ pull-up on D+ to 3.3 V.
- Connector on the board edge, plug side out; the chip's USB pins turned toward it.`,
	},
	'antenna': {
		when: 'before placing a WiFi/Bluetooth/LoRa module or any part with a PCB antenna',
		body: `RF placement is part-specific; the selected manufacturer's module datasheet and hardware design guide take precedence over generic rules.
- Identify the exact antenna end, antenna type, reference-board placement, keepout dimensions, and whether the host PCB is allowed under or beside the antenna. If the document is unavailable, do not invent orientation or keepout geometry; report it as unverified before approving placement.
- Put the antenna end at a board edge, preferably extending beyond the base-board outline as the vendor recommends. Do not place the module centrally and excavate an unnecessarily large copper void if a board-edge placement can satisfy the same documented clearance.
- Apply the vendor's exact copper/track/component keepout on every required layer; delete existing copper in that region and verify the actual pour after refill. Preserve solid ground under the rest of the radio module where the reference design calls for it.
- Keep metal parts, batteries and noisy switching circuits away only by the documented or justified distance. Place the module's supply decoupling at its power pins.`,
	},
	'power': {
		when: 'before placing or routing power input, protection, regulators (linear) or power distribution',
		body: `Power input and distribution:
- Input connector → reverse-polarity protection → TVS / fuse → bulk cap → regulator, placed in that order along the edge, short and wide.
- TVS and input protection right at the connector so a surge is clamped before it travels across the board.
- Power tracks sized for their current (measure_net reports what a track carries; route_board sizes by the routing plan). Prefer short and wide over long and thin; a pour is fine for high current.
- Linear regulators: estimate dissipation (Vin − Vout) × I and give the tab copper; place the input and output caps at the pins as the datasheet asks.
- Two supplies feeding one rail (USB and DC jack) need diodes or a power-path part so neither back-feeds the other.`,
	},
	'interfaces': {
		when: 'before placing RS485/CAN transceivers, relays, I2C buses, buttons, LEDs or external connectors',
		body: `Interfaces:
- RS485 / CAN: transceiver near its connector; TVS at the connector; termination resistor near the connector (with a jumper if the board may sit mid-bus); A/B (H/L) routed side by side.
- Relays: flyback diode across the coil, right at the coil pins; driver transistor gate/base has a pull-down so it stays off during boot. Keep the coil driver and the contact side apart; if the contacts can carry mains voltage, ask the user and keep the creepage and clearance their safety standard requires, widening contact tracks for the load current.
- I2C: pull-ups once per bus, near the master or the connector; keep SDA/SCL away from switching nodes.
- Buttons and LEDs where the user can reach and see them, usually an edge; ESD-sensitive inputs from outside the board get series resistors or TVS near the connector.`,
	},
	'routing': {
		when: 'before route_board, and when judging the routing result or fixing DRC errors',
		body: `Routing and fixing DRC (the router draws the tracks; your job is the plan, the order and the judgement):
- Before routing: get_routing_plan, fix classes and widths with set_routing_plan (switch nodes, high current, clocks, analog, pairs), and plan room for a continuous ground reference.
- Then write a strategy with set_routing_strategy, the way you would brief a human layout engineer: on 2 layers usually top horizontal and bottom vertical; sensitive or fast nets (USB, clocks, feedback) on one layer with maxVias 0; keepouts over antennas and switching nodes for the nets that must stay away; order for the nets that need the best paths.
- Work in rounds: use route_board's open-net pads, nearbyExistingCopper and picture (or get_layout and measure_net) to diagnose the corridor. If an existing track is in the way, include that blocking net and the open net in nets and name the blocking net in reroute. Try a different order, layer or waypoint for that corridor. If pad escapes are crowded, preview a small translation or rotation of a nearby part with route_board placement. Compare opens and clearance before using place_parts to commit a better option. After moving, include the returned rerouteNets in the next run. Stop after a few materially different attempts without improvement and report the remaining blockers.
- Read powerPinches even when all nets are connected. The router tries the planned power width first. If a long section still necks down, use the reported layer, location and nearby copper to try a short full-width detour or move a nearby part. Keep the current-carrying minimum on every segment.
- A good 2-layer board keeps the bottom layer mostly a solid ground: bottom tracks should be short jumpers. Many vias or long bottom tracks mean crossing nets: fix the placement (turn or swap parts) and route again rather than accepting it.
- Tracks are horizontal and vertical with 45° corners; parallel tracks should run together with even spacing. If the result has long diagonals or tangles, the placement is usually the cause.
- Ground on 2 layers: route signals and supplies while leaving room for a continuous bottom reference. Pour after routing on a new board. On an existing board retain the pours and refill after wiring. Run check_ground on the actual fill and stitch only cut-off groups with reachable main copper. For an isolated pad group with no local via landing, adjust the nearby tracks, components or pour. Use stitchPads when a specific pad needs a via for a datasheet or return-current requirement.
- If check_ground still lists cut-off pads after stitching, move the tracks or parts that box them in.
- Read run_drc by type: clearance errors at one spot or an actual open → inspect and fix that corridor; unconnected pour net → check_ground; connectedInGeometry → inspect the exact pads, layers and native refresh state before editing copper. Treat the native DRC result as authoritative. Never relax design rules to make DRC pass; discuss a suspected incorrect rule with the user in chat.
- After apply_routing the pours are refilled automatically; run_drc again until it passes, and say what DRC cannot check (impedance, thermal, antenna keep-out).`,
	},
};

export const guideTools: Tool[] = [
	{
		name: 'read_guide',
		description: `Read a design guide: how experienced designers handle one kind of block or task. Read the relevant guide before doing that task (the system prompt lists when). Topics: ${Object.keys(GUIDES).join(', ')}.`,
		input: {
			type: 'object',
			properties: { topic: { type: 'string', enum: Object.keys(GUIDES) } },
			required: ['topic'],
		},
		async run(_ctx, input) {
			const guide = GUIDES[String(input.topic)];
			if (!guide)
				throw new Error(`No guide "${String(input.topic)}"; topics: ${Object.keys(GUIDES).join(', ')}`);
			return { topic: input.topic, guide: guide.body };
		},
	},
];

/** 系统提示词里的目录 */
export function guideIndex(): string {
	return Object.entries(GUIDES).map(([name, g]) => `- ${name}: ${g.when}`).join('\n');
}
