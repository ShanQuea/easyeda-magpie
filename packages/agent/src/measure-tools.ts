import type { AnalysisContext, Coating, ComponentFactConfig, Layout } from '@jlc-magpie/core';
import type { Board, BoardComponent } from '@jlc-magpie/model';
import type { DrcResult } from './host';
import type { Tool } from './tools';
import type { Workspace } from './workspace';
import { clearances, ConfigError, decouplingSamples, describeCopper, designConstraints, distance, ipc2221, planSatellites, resolveConfig, routingPlan, trackLength } from '@jlc-magpie/core';
import { formatQuantity, quantity } from '@jlc-magpie/model';
import { atNarrowPad, NECK_REACH } from '@jlc-magpie/router/post';
import { edgeReport } from './board-edge';
import { isConnectionError } from './host';
import { measurePaths, pathChecksSchema, readPathChecks } from './route-paths';
import { existingConnectivity } from './routing-diagnostics';

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });

const amps = (a: number) => formatQuantity(quantity(Number(a.toPrecision(3)), 'A'));
const mm = (v: number) => `${Number(v.toFixed(2))}mm`;

function short(nets: string[]): string {
	return nets.length > 4 ? `${nets.slice(0, 4).join(', ')} +${nets.length - 4}` : nets.join(', ');
}

async function needBoard(ctx: AnalysisContext, status: string): Promise<Layout> {
	const pcb = ctx.get('layout');
	if (!pcb)
		throw new Error(`No PCB data (${status}). Ask the user to open the project with its PCB, or review the schematic only.`);
	return pcb;
}

const pf = (f: number) => `${Number((f * 1e12).toPrecision(2))}pF`;
const volts = (v: number) => `${Number(v.toFixed(2))}V`;

const WAY_BACK = 'An earlier version of this board passed every check. If one or two repairs do not bring it back to clean, adjust_board with back: true returns to that version exactly; do not leave the board worse than it was.';

export const measureTools: Tool[] = [
	{
		name: 'measure_route_paths',
		description: 'Measure named PCB pad-to-pad paths on the current board. Compare two legs for geometric length skew or check one leg for length and via count. Use separate entries for alternate connector pins, main paths and branches. Measures straight-track centerlines and through transitions. Does not certify impedance, delay, or copper-pour continuity.',
		input: { type: 'object', properties: { paths: pathChecksSchema }, required: ['paths'] },
		async run({ workspace }, { paths }) {
			const checks = readPathChecks(paths);
			if (!checks.length)
				throw new Error('Provide paths to measure');
			await workspace.refresh({ pcbOnly: true });
			const board = (await workspace.analysis()).snapshot.board;
			if (!board)
				throw new Error(`No PCB data (${workspace.boardStatus})`);
			return { paths: measurePaths(board, checks), method: 'Shortest connected track centerline. Length excludes vertical plating; vias count transitions through via objects.' };
		},
	},
	{
		name: 'set_assumptions',
		description: 'Record verified circuit facts for this session when static heuristics lack context: net voltages (e.g. {"VBAT":"7.4V", "VNEG":"-5V"}), loads ({"U5":"300mA", "M1":{"typ":"0.5A","peak":"2A"}}), extra ground/return net names (groundNets), component facts by ref/LCSC/MPN (components: regulator vref/vout/topology/inputNet/outputNet/feedbackNet or regulator:false, and pinRoles: supply | power-out | ground | internal-bypass | feedback | switch | enable | analog | clock | nc), or verified heuristic false-positive suppressions with explicit reasons (ignore: {findingId: "datasheet reason"}). Pass reset: true to clear session assumptions, or empty string/null to remove an entry. Re-runs checks immediately.',
		input: {
			type: 'object',
			properties: {
				voltages: { type: 'object', description: 'Net name → voltage (or ""/null to remove)' },
				loads: { type: 'object', description: 'Designator or net → current, or {typ, peak} (or ""/null to remove)' },
				groundNets: { type: 'array', items: { type: 'string' }, description: 'Additional ground/return net names, e.g. ["COM", "RTN"]' },
				components: { type: 'object', description: 'Designator, LCSC or MPN → {regulator?: false | {topology?, inputNet?, outputNet?, feedbackNet?, vref?, vout?}, pinRoles?: Record<pinNumberOrName, role>}' },
				ignore: { type: 'object', description: 'Finding id → concise verified engineering reason to suppress a false positive in this session' },
				internalBypass: { type: 'array', items: { type: 'string' }, description: 'Exact LCSC part and physical pin as C1234.5 for internal-regulator bypass outputs. An empty array clears session entries.' },
				reset: { type: 'boolean', description: 'Clear all session assumptions before applying new fields' },
			},
		},
		async run({ workspace }, { voltages, loads, groundNets, components, ignore, internalBypass, reset }) {
			const base = reset === true ? { rails: {}, loads: {} } : workspace.assumptions;
			let bypass = base.internalBypass;
			if (internalBypass !== undefined) {
				if (!Array.isArray(internalBypass) || internalBypass.some(id => typeof id !== 'string' || !/^C\d+\.[\w-]+$/i.test(id)))
					throw new Error('internalBypass must contain exact C1234.pin entries');
				const { snapshot } = await workspace.current();
				bypass = [...new Set((internalBypass as string[]).map(id => id.replace(/^c/i, 'C')))];
				for (const id of bypass) {
					const [lcsc, number] = id.split('.');
					if (!snapshot.components.some(c => c.kind === 'ic' && c.lcsc === lcsc && c.pins.some(p => p.number === number)))
						throw new Error(`No matching IC pin for ${id} in the current schematic`);
				}
			}
			const mergeRemovable = <T>(prev: Record<string, T>, raw: unknown, normalize: (val: unknown) => T | undefined): Record<string, T> => {
				const out = { ...prev };
				if (!raw || typeof raw !== 'object' || Array.isArray(raw))
					return out;
				for (const [k, v] of Object.entries(raw)) {
					if (v === null || v === '') {
						delete out[k];
					}
					else {
						const parsed = normalize(v);
						if (parsed !== undefined)
							out[k] = parsed;
					}
				}
				return out;
			};
			const nextRails = mergeRemovable(base.rails, voltages, v => String(v));
			const nextLoads = mergeRemovable(base.loads, loads, v => (typeof v === 'object' && v ? v as { typ: string | number; peak?: string | number } : String(v)));
			const nextGrounds = groundNets === undefined
				? base.groundNets
				: [...new Set((Array.isArray(groundNets) ? groundNets : []).map(n => String(n).trim()).filter(Boolean))];
			let nextComponents = base.components ? { ...base.components } : undefined;
			if (components !== undefined) {
				if (!components || typeof components !== 'object' || Array.isArray(components))
					throw new Error('components must be an object mapping ref/LCSC/MPN to component facts');
				nextComponents ??= {};
				for (const [k, v] of Object.entries(components)) {
					if (v === null)
						delete nextComponents[k];
					else
						nextComponents[k] = v as ComponentFactConfig;
				}
			}
			let nextIgnore = base.ignore ? { ...base.ignore } : undefined;
			if (ignore !== undefined) {
				if (!ignore || typeof ignore !== 'object' || Array.isArray(ignore))
					throw new Error('ignore must map finding IDs to non-empty verification reasons');
				nextIgnore ??= {};
				for (const [id, reason] of Object.entries(ignore)) {
					if (reason === null || reason === '') {
						delete nextIgnore[id];
						continue;
					}
					const text = String(reason).trim();
					if (!text)
						throw new Error(`Provide a non-empty verification reason to ignore finding ${id}`);
					nextIgnore[id] = text;
				}
			}
			const next: typeof workspace.assumptions = {
				rails: nextRails,
				loads: nextLoads,
				...nextGrounds?.length && { groundNets: nextGrounds },
				...nextComponents && Object.keys(nextComponents).length > 0 && { components: nextComponents },
				...nextIgnore && Object.keys(nextIgnore).length > 0 && { ignore: nextIgnore },
				...bypass?.length && { internalBypass: bypass },
			};
			const previous = workspace.assumptions;
			workspace.assumptions = next;
			try {
				resolveConfig(workspace.effectiveConfig());
			}
			catch (e) {
				workspace.assumptions = previous;
				throw new Error(e instanceof ConfigError ? e.message : String(e));
			}
			await workspace.refresh();
			return { assumptions: workspace.assumptions, note: 'Session only. Call review_design to see what changed.' };
		},
	},
	{
		name: 'get_design_constraints',
		description: 'Before placing or routing: the numbers the layout must meet, from the same formulas magpie checks the finished board with. Minimum width and via count per high-current net (IPC-2221, peak current), spacing between voltage levels (IPC-2221B Table 6-1), USB differential pairs (90Ω, width from IPC-2141), the longest crystal trace that keeps the load within CL, and power nets whose voltage is unknown (fix those with set_assumptions first). Write them into EasyEDA as net classes and rules before routing.',
		input: {
			type: 'object',
			properties: {
				rise: num('Allowed temperature rise °C, default 10'),
				coating: str('mask (default), none, or conformal'),
				viaDrill: num('Via drill in mm, default the most common on the board or 0.3'),
			},
		},
		async run({ workspace }, { rise, coating, viaDrill }) {
			const ctx = await workspace.analysis();
			const c = designConstraints(ctx, {
				rise: typeof rise === 'number' && rise > 0 ? rise : undefined,
				coating: coating === 'none' || coating === 'conformal' ? coating : 'mask',
				viaDrill: typeof viaDrill === 'number' && viaDrill > 0 ? viaDrill : undefined,
			});
			const up = (v: number) => `${Math.ceil(v * 100) / 100}mm`;
			return {
				basis: `IPC-2221 width at ${c.rise}°C rise, IPC-2221B Table 6-1 spacing, IPC-2141 impedance; stackup ${c.stackup.layers} layers, outer ${Math.round(c.stackup.outerCopper * 1000)}µm, h ${mm(c.stackup.h)}, εr ${c.stackup.er}${c.stackup.assumed.length ? ` (assumed: ${c.stackup.assumed.join(', ')})` : ''}; via drill ${mm(c.viaDrill)}`,
				...c.unknownVoltage.length && { unknownVoltage: c.unknownVoltage },
				widths: c.widths.map(w => [w.net, `${amps(w.current)}${w.lowerBound ? '+' : ''}`, up(w.outer), w.inner === undefined ? '-' : up(w.inner), w.vias].join(' | ')),
				widthColumns: 'net | peak current (+ = lower bound) | IPC min outer width | IPC min inner width | min vias per layer change. Never go below the DRC minimum of the board.',
				spacing: c.spacing.map(s => `${volts(s.a.volts)} [${short(s.a.nets)}] ↔ ${volts(s.b.volts)} [${short(s.b.nets)}]: track ${mm(s.track)}, pad ${mm(s.pad)}${s.inner === undefined ? '' : `, inner ${mm(s.inner)}`}`),
				...c.diffPairs.length && {
					diffPairs: c.diffPairs.map(d => `${d.nets.join('/')}: ${d.standard}; ${d.width ? `width = gap ≈ ${mm(d.width)} on the outer layer` : 'not reachable with sensible widths on this stackup: keep the pair short, parallel and equal length (fine for 12 Mbps full-speed; 480 Mbps needs a 4-layer board)'}`),
				},
				...c.crystals.length && {
					crystals: c.crystals.map(x => `${x.ref} (CL ${pf(x.cl)}, caps ${pf(x.caps[0])}/${pf(x.caps[1])}): ${x.maxTrace ? `each trace ≤ ${Math.floor(x.maxTrace)}mm before chip pin capacitance` : 'load caps already exceed CL'}`),
				},
			};
		},
	},
	{
		name: 'get_power_budget',
		description: 'Estimated current on every power rail: each load with its source (config / part library / built-in table / computed from the circuit / downstream regulator), chips with no current data (the total is then a lower bound), and for linear regulators the heat (Vin−Vout)·I. Use it to judge regulator sizing, heat and trace widths; refine with datasheet values you are sure of.',
		input: { type: 'object', properties: {} },
		async run({ workspace }) {
			const ctx = await workspace.analysis();
			const rails = ctx.get('rails');
			const budget = ctx.get('loads');
			return {
				rails: [...budget.rails.values()].filter(r => r.loads.length || r.unknown.length).map(r => ({
					net: r.net,
					voltage: rails.voltageOf(r.net) && formatQuantity(rails.voltageOf(r.net)!),
					average: amps(r.typ),
					peak: amps(r.peak),
					lowerBound: r.unknown.length > 0,
					loads: r.loads.map(l => ({ from: l.label, average: amps(l.typ), peak: amps(l.peak), source: l.source, ...l.note && { note: l.note } })),
					noData: r.unknown.map(c => `${c.ref} ${c.mpn ?? ''}`.trim()),
				})),
				regulators: ctx.get('regulators').map((reg) => {
					const out = budget.outputOf(reg);
					const vin = rails.voltageOf(reg.inputNet)?.value;
					const vout = reg.vout?.value;
					const heat = reg.topology === 'linear' && vin && vout && out ? (vin - vout) * out.typ : undefined;
					return {
						ref: reg.component.ref,
						mpn: reg.component.mpn,
						type: reg.topology,
						input: reg.inputNet,
						output: reg.outputNet,
						rated: reg.component.params['Output Current'],
						package: reg.component.footprint,
						...heat !== undefined && { heat: formatQuantity(quantity(Number(heat.toPrecision(2)), 'W')) },
					};
				}),
			};
		},
	},
	{
		name: 'get_board',
		description: 'PCB overview: size, copper layers and thickness, dielectric to the first inner layer, design-rule template, counts of parts, tracks, vias and pours. Returns an error if no PCB was read.',
		input: { type: 'object', properties: {} },
		async run({ workspace }) {
			const ctx = await workspace.analysis();
			const pcb = await needBoard(ctx, workspace.boardStatus);
			const b = pcb.board;
			return {
				size: b.outline ? `${mm(b.outline[2] - b.outline[0])} × ${mm(b.outline[3] - b.outline[1])}` : 'no outline',
				layers: b.copperLayers,
				copper: Object.fromEntries(Object.entries(b.copperThickness).map(([k, v]) => [k, v ? `${Math.round(v * 1000)}µm` : 'unknown'])),
				thickness: b.thickness && mm(b.thickness),
				dielectric: b.dielectric ? { height: mm(b.dielectric.height), er: b.dielectric.permittivity } : 'unknown',
				ruleTemplate: b.ruleTemplate,
				parts: b.components.length,
				partArea: `${Math.round(b.components.reduce((sum, c) => sum + footprintArea(c), 0))}mm²`,
				tracks: b.tracks.length,
				vias: b.vias.length,
				pours: b.pours.map(p => `${p.net ?? '?'}@${p.layer}`),
				...edgeReport(b, ref => ctx.get('topology').component(ref)?.kind === 'connector'),
			};
		},
	},
	{
		name: 'measure_net',
		description: 'Measure how a net is routed on the PCB: track length and width per layer, the narrowest segment longer than 1 mm with its IPC-2221 current capacity (a short neck right at a fine pin is listed apart as neckAtPin), vias (count, drill, capacity per via), copper pours, connected pads, and the estimated current if it is a power rail. Use it to judge whether a power or high-current path is adequate.',
		input: { type: 'object', properties: { net: str('Net name'), rise: num('Allowed temperature rise in °C for the capacity figures, default 10') }, required: ['net'] },
		async run({ workspace }, { net, rise }) {
			const ctx = await workspace.analysis();
			const pcb = await needBoard(ctx, workspace.boardStatus);
			const name = String(net);
			const dt = typeof rise === 'number' && rise > 0 ? rise : 10;
			const tracks = pcb.tracks(name);
			const layers = new Map<string, { length: number; min: number; max: number }>();
			for (const t of tracks) {
				const l = layers.get(t.layer) ?? { length: 0, min: Infinity, max: 0 };
				l.length += trackLength(t);
				l.min = Math.min(l.min, t.width);
				l.max = Math.max(l.max, t.width);
				layers.set(t.layer, l);
			}
			const widest = Math.max(0, ...tracks.map(t => t.width));
			const long = tracks.filter(t => trackLength(t) >= 1).sort((a, b) => a.width - b.width);
			const neck = long.find(t => atNarrowPad(pcb.board, t, widest));
			const narrowest = long.find(t => !atNarrowPad(pcb.board, t, widest)) ?? long[0];
			const outer = (layer: string) => layer === 'top' || layer === 'bottom';
			const vias = pcb.vias(name);
			const drill = vias.length ? Math.min(...vias.map(v => v.drill)) : undefined;
			const load = ctx.get('loads').rails.get(name);
			return {
				net: name,
				routing: [...layers].map(([layer, l]) => ({ layer, length: mm(l.length), width: l.min === l.max ? mm(l.min) : `${mm(l.min)}–${mm(l.max)}` })),
				narrowest: narrowest && {
					width: mm(narrowest.width),
					layer: narrowest.layer,
					length: mm(trackLength(narrowest)),
					capacity: amps(ipc2221(narrowest.width, pcb.copper(narrowest.layer), outer(narrowest.layer), dt)),
				},
				...neck && neck !== narrowest && neck.width < narrowest!.width && { neckAtPin: { width: mm(neck.width), length: mm(trackLength(neck)), note: `Within ${NECK_REACH} mm of a pin narrower than the wire, so it cannot be wider there. A neck this short sheds its heat into the pad and the wide copper; do not reroute the net for it.` } },
				vias: vias.length ? { count: vias.length, drill: mm(drill!), capacityEach: amps(ipc2221(Math.PI * drill!, 0.018, false, dt)) } : 0,
				pours: pcb.board.pours.filter(p => p.net === name).map(p => p.layer),
				pads: pcb.pads(name).map(p => `${p.component.ref}.${p.number}`),
				...load?.peak && { estimatedCurrent: { average: amps(load.typ), peak: amps(load.peak), lowerBound: load.unknown.length > 0 } },
				note: `IPC-2221 at ${dt}°C rise, ${Object.entries(pcb.board.copperThickness).map(([k, v]) => `${k} ${v ? Math.round(v * 1000) : '?'}µm`).join(', ')}; via plating assumed 18µm. Pours carry most of the current when present.`,
			};
		},
	},
	{
		name: 'measure_distance',
		description: 'Distance on the PCB between two components: centre to centre, and the closest pair of pads (optionally only pads on a given net). Use it for decoupling, crystal, ESD-near-connector and similar placement questions.',
		input: { type: 'object', properties: { from: str('Designator'), to: str('Designator'), net: str('Only consider pads on this net (optional)') }, required: ['from', 'to'] },
		async run({ workspace }, { from, to, net }) {
			const pcb = await needBoard(await workspace.analysis(), workspace.boardStatus);
			const a = pcb.component(String(from));
			const b = pcb.component(String(to));
			if (!a || !b)
				throw new Error(`${!a ? String(from) : String(to)} is not on the PCB`);
			const pick = (pads: typeof a.pads) => net ? pads.filter(p => p.net === net) : pads;
			let best: { d: number; a: string; b: string } | undefined;
			for (const p of pick(a.pads)) {
				for (const q of pick(b.pads)) {
					const d = distance(p, q);
					if (!best || d < best.d)
						best = { d, a: p.number, b: q.number };
				}
			}
			return {
				centres: mm(distance(a, b)),
				sides: a.side === b.side ? a.side : `${a.side} / ${b.side}`,
				...best && { closestPads: `${a.ref}.${best.a} ↔ ${b.ref}.${best.b} ${mm(best.d)}` },
			};
		},
	},
	{
		name: 'run_drc',
		description: 'Run EasyEDA native DRC after PCB edits. Returns violation counts, samples (positions in mm from the outline bottom-left; the ids work in get_tracks, edit_tracks and repair_track_clearance, the short e123 numbers are only EasyEDA screen labels) and, for reported open nets, a copper-geometry cross-check. For poured nets, inspect check_ground. For openInGeometry, inspect the board and fix the actual route. For connectedInGeometry, inspect the reported pads and possible EasyEDA refresh/index issues before ripping up any copper. Geometry alone never clears native DRC.',
		input: { type: 'object', properties: { reloadOnConnectionError: { type: 'boolean', description: 'If native connection errors persist after a refresh, save the PCB, reopen its tab once and run native DRC again. Default false.' } } },
		write: true,
		async run({ workspace }, input) {
			const drc = await verifyPcbDrc(workspace, input.reloadOnConnectionError === true);
			if (drc.passed) {
				await keepGood(workspace);
				return drc;
			}
			return workspace.made && sameCircuit(workspace.good, workspace.snapshot?.board) ? { ...drc, wayBack: WAY_BACK } : drc;
		},
	},
	{
		name: 'check_schematic',
		description: 'Run the EasyEDA schematic DRC: pins whose endpoints overlap without being connected (two parts dropped on top of each other), dangling net labels, pins left unconnected, duplicate designators and similar. review_design does not see these; update_pcb refuses to run while the schematic has errors. Run it after drawing and fix every error (move or delete the stacked part, wire or remove the dangling label) before update_pcb.',
		input: { type: 'object', properties: {} },
		async run({ workspace }) {
			if (!workspace.host.runSchematicDrc)
				throw new Error('This host cannot run the schematic DRC; update the extension');
			const r = await workspace.host.runSchematicDrc();
			return r.passed ? { passed: true } : { ...r, ...blocking(r).length && { blocking: blocking(r) } };
		},
	},
	{
		name: 'measure_clearance',
		description: 'Copper spacing between nets of different voltage vs IPC-2221B Table 6-1. No args: violations. With net: its tightest spot to each other net, passing or not. Editable straight tracks include native track IDs for repair_track_clearance previews. Pass voltage for a net Magpie does not know (mains: AC peak). Functional spacing only; mains products also need IEC 62368-1 creepage.',
		input: {
			type: 'object',
			properties: {
				net: str('Only spacing from this net (optional)'),
				voltage: num('Voltage of that net in volts (DC or AC peak), if magpie does not know it'),
				coating: str('mask (solder mask, JLCPCB default), none, or conformal'),
			},
		},
		async run({ workspace }, { net, voltage, coating }) {
			const ctx = await workspace.analysis();
			const pcb = await needBoard(ctx, workspace.boardStatus);
			const rails = ctx.get('rails');
			const name = typeof net === 'string' && net ? net : undefined;
			const known = name && typeof voltage === 'number'
				? { ...rails, voltageOf: (n: string | undefined) => n === name ? { value: Math.abs(voltage), unit: 'V' as const } : rails.voltageOf(n) }
				: rails;
			if (name && !known.voltageOf(name))
				throw new Error(`Voltage of ${name} is unknown; pass voltage`);
			const finish: Coating = coating === 'none' || coating === 'conformal' ? coating : 'mask';
			const spots = clearances(pcb, known, finish, name ? (a, b) => a === name || b === name : undefined, !!name);
			return {
				standard: 'IPC-2221B Table 6-1',
				thresholdBasis: 'Magpie uses the stricter table value of the two copper classes. The native PCB DRC uses the project rules.',
				spots: spots.slice(0, 30).map(s => ({
					nets: s.nets,
					voltageDifference: `${Number(s.volts.toFixed(1))}V`,
					layer: s.layer,
					gap: mm(s.gap),
					required: mm(s.need),
					class: s.cls,
					ok: s.gap >= s.need,
					objects: s.parts.map(p => ({
						kind: p.what,
						net: p.net,
						...p.ref && { ref: p.ref, pad: p.pad },
						...p.trackId && { trackId: p.trackId },
					})),
					where: `${s.parts.map(p => describeCopper(p).en).join(' and ')} near (${mm(s.x)}, ${mm(s.y)})`,
				})),
				note: 'Nets of unknown voltage are skipped; copper pours are not checked; pads are measured by their bounding box.',
			};
		},
	},
	{
		name: 'plan_placement',
		description: 'Where to put the support parts of one chip on the PCB: its decoupling capacitors next to the supply pins (supply pad facing the pin), its crystal next to the clock pins and the crystal load caps beyond it, avoiding other parts and staying inside the outline. Parts already closer than the plan are left alone. Returns positions in mm and in EasyEDA units (mil, rotation in degrees); apply_placement carries them out. It keeps clear of part bodies (outline and silkscreen in the footprint) but not of tracks or 3D height: check tall parts yourself.',
		input: { type: 'object', properties: { ref: str('Designator of the chip, e.g. U1') }, required: ['ref'] },
		async run({ workspace }, { ref }) {
			const ctx = await workspace.analysis();
			await needBoard(ctx, workspace.boardStatus);
			const plan = planSatellites(ctx, String(ref));
			const mil = (v: number) => Math.round(v / 0.0254 * 100) / 100;
			return {
				moves: plan.moves.map(m => ({ ref: m.ref, role: m.role, serves: m.serves, mm: `${mm(m.x)}, ${mm(m.y)}`, easyeda: { x: mil(m.x), y: mil(m.y), rotation: m.angle }, toPin: mm(m.distance) })),
				...plan.kept.length && { kept: plan.kept.map(k => `${k.ref} already ${mm(k.distance)} from its pin`) },
				...plan.skipped.length && { skipped: plan.skipped.map(s => `${s.ref}: ${s.why}`) },
				next: 'Look for module bodies or tall parts in the way, then call apply_placement (refs to leave some out); it moves them and reads the distances back.',
			};
		},
	},
	{
		name: 'get_decoupling',
		description: 'For every chip supply net on the PCB: the nearest ceramic capacitor and its distance from the supply pins, the chip size, and the board median. Judge each against the chip (switching speed, current, datasheet layout advice) rather than one fixed number.',
		input: { type: 'object', properties: {} },
		async run({ workspace }) {
			const ctx = await workspace.analysis();
			const pcb = await needBoard(ctx, workspace.boardStatus);
			const samples = decouplingSamples(ctx.snapshot.components, ctx.get('topology'), pcb);
			const sorted = samples.map(s => s.distance).sort((a, b) => a - b);
			return {
				median: sorted.length ? mm(sorted[Math.floor(sorted.length / 2)]!) : undefined,
				samples: samples.sort((a, b) => b.distance - a.distance).map(s => ({ chip: s.ic, net: s.net, nearestCap: s.cap, distance: mm(s.distance), chipRadius: mm(s.radius) })),
			};
		},
	},
];

function footprintArea(c: BoardComponent): number {
	if (c.body)
		return (c.body[2] - c.body[0]) * (c.body[3] - c.body[1]);
	if (!c.pads.length)
		return 0;
	const xs = c.pads.map(p => p.x);
	const ys = c.pads.map(p => p.y);
	return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
}

export function blocking(r: DrcResult): string[] {
	return r.categories.filter(c => !/warn|警告/i.test(c.name)).map(c => c.name);
}

export function locatable(result: DrcResult, outline?: [number, number, number, number]): DrcResult {
	return {
		...result,
		categories: result.categories.map(({ spots, ...category }) => ({
			...category,
			samples: category.samples.map((sample, i) => {
				const spot = spots?.[i];
				if (!spot)
					return sample;
				const at = outline && spot.x !== undefined && spot.y !== undefined ? ` at (${Number((spot.x - outline[0]).toFixed(2))}, ${Number((spot.y - outline[1]).toFixed(2))}) mm` : undefined;
				return `${at ? sample.replace(/ at \([^()]*\)$/, '') + at : sample}${spot.ids.length ? `, ids: ${spot.ids.join(', ')}` : ''}`;
			}),
		})),
	};
}

/** 查错全过：这一版记下来 */
export async function keepGood(workspace: Workspace): Promise<void> {
	if (!workspace.snapshot?.board?.tracks.length)
		return;
	await workspace.refresh({ pcbOnly: true });
	workspace.good = workspace.snapshot.board;
}

export function sameCircuit(a: Board | undefined, b: Board | undefined): boolean {
	const wiring = (board: Board) => board.components.map(c => `${c.ref} ${c.pads.map(p => `${p.number}=${p.net ?? ''}`).sort().join(' ')}`).sort().join('\n');
	return !!a && !!b && wiring(a) === wiring(b);
}

export async function verifyPcbDrc(workspace: Workspace, reloadOnConnectionError = false) {
	if (!workspace.host.runDrc)
		throw new Error('This host cannot run EasyEDA DRC; update the extension');
	const native = await workspace.host.runDrc(reloadOnConnectionError);
	if (native.passed)
		return { passed: true, ...native.reload && { reload: native.reload } };
	const result = locatable(native, (await workspace.analysis().catch(() => undefined))?.snapshot.board?.outline);
	const nets = [...new Set(result.categories.filter(category => isConnectionError(category.name)).flatMap(category => Object.keys(category.nets ?? {})))];
	if (!nets.length)
		return result;
	await workspace.refresh({ pcbOnly: true });
	const analysis = await workspace.analysis();
	const board = analysis.snapshot.board;
	if (!board)
		return result;
	const { open, connected, poured } = existingConnectivity(board, routingPlan(analysis), nets);
	for (const sample of native.categories.filter(category => isConnectionError(category.name)).flatMap(category => category.samples ?? [])) {
		const pad = /\(([^()]+)\): (\w+)_([^\W_]+)/.exec(String(sample));
		if (pad && poured.includes(pad[1]!))
			workspace.strandedPads.add(`${pad[2]}.${pad[3]}`);
	}
	return {
		...result,
		connectivity: { openInGeometry: open, connectedInGeometry: connected, poured, unverified: nets.filter(net => !open.includes(net) && !connected.includes(net) && !poured.includes(net)) },
		...connected.length && { next: 'The copper model connects these pads but EasyEDA still reports them open. Inspect the reported objects and refresh/reopen the PCB if necessary before changing copper. Native DRC has not passed.' },
	};
}

export function fatal(r: DrcResult): string[] {
	return r.categories.filter(c => /fatal|致命/i.test(c.name)).map(c => c.name);
}
