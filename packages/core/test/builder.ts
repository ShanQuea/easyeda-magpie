import type { Alternative, Board, Component, ComponentKind, PartClass, Snapshot, Supply, Unit } from '@jlc-magpie/model';
import { parseQuantity, SNAPSHOT_SCHEMA_VERSION } from '@jlc-magpie/model';

interface PartOptions {
	mpn?: string;
	lcsc?: string;
	partClass?: PartClass;
	footprint?: string;
	hasFootprint?: boolean;
	params?: Record<string, string>;
	supply?: Supply;
	alternatives?: Alternative[];
}

const UNIT: Partial<Record<ComponentKind, Unit>> = { resistor: 'Ω', capacitor: 'F', inductor: 'H' };

/** 用几行代码描述一个测试电路 */
export class SnapshotBuilder {
	private components: Component[] = [];

	ic(ref: string, pins: Record<string, string>, options: PartOptions = {}): this {
		return this.add('ic', ref, undefined, Object.entries(pins), options);
	}

	r(ref: string, value: string, a: string, b: string, options: PartOptions = {}): this {
		return this.add('resistor', ref, value, [['1', a], ['2', b]], options);
	}

	c(ref: string, value: string, a: string, b: string, options: PartOptions = {}): this {
		return this.add('capacitor', ref, value, [['1', a], ['2', b]], { footprint: '0603', ...options });
	}

	part(kind: ComponentKind, ref: string, nets: string[], options: PartOptions = {}): this {
		return this.add(kind, ref, undefined, nets.map((net, i) => [String(i + 1), net]), options);
	}

	add2(kind: ComponentKind, ref: string, pins: Array<[string, string]>, params: Record<string, string> = {}): this {
		return this.add(kind, ref, undefined, pins, { params });
	}

	build(): Snapshot {
		return { schemaVersion: SNAPSHOT_SCHEMA_VERSION, source: { tool: 'jlceda', format: 'test' }, components: this.components };
	}

	private add(kind: ComponentKind, ref: string, value: string | undefined, pins: Array<[string, string]>, o: PartOptions): this {
		const unit = UNIT[kind];
		this.components.push({
			ref,
			kind,
			value: value && unit ? parseQuantity(value, unit) : undefined,
			mpn: o.mpn,
			lcsc: o.lcsc,
			partClass: o.partClass ?? 'unknown',
			footprint: o.footprint,
			inBom: true,
			params: o.params ?? {},
			pins: pins.map(([name, net], i) => ({ number: String(i + 1), name, net: net || undefined })),
			...o.hasFootprint !== undefined && { hasFootprint: o.hasFootprint },
			...o.supply && { supply: o.supply },
			...o.alternatives && { alternatives: o.alternatives },
		});
		return this;
	}
}

export function buck(b: SnapshotBuilder, ref: string, out: string, rTop: string, rBottom: string, vin = 'VIN'): SnapshotBuilder {
	const fb = `FB_${ref}`;
	return b
		.ic(ref, { VIN: vin, GND: 'GND', FB: fb, SW: `SW_${ref}` }, {
			mpn: 'TPS54360BDDAR',
			params: { 'Output Voltage': '800mV~58.8V', 'Voltage - Supply': '4.5V~60V' },
		})
		.r(`${ref}_RT`, rTop, out, fb)
		.r(`${ref}_RB`, rBottom, fb, 'GND');
}

export class BoardBuilder {
	private board: Board = { copperLayers: ['top', 'bottom'], copperThickness: {}, components: [], tracks: [], vias: [], pours: [] };

	constructor(private snapshot: Snapshot) {}

	outline(x1: number, y1: number, x2: number, y2: number): this {
		this.board.outline = [x1, y1, x2, y2];
		return this;
	}

	place(ref: string, x: number, y: number, pads: Record<string, [number, number]> = { 1: [-0.8, 0], 2: [0.8, 0] }, drill?: number): this {
		const component = this.snapshot.components.find(c => c.ref === ref);
		this.board.components.push({
			ref,
			x,
			y,
			angle: 0,
			side: 'top',
			pads: Object.entries(pads).map(([number, [dx, dy]]) => ({
				number,
				net: component?.pins.find(p => p.number === number)?.net,
				x: x + dx,
				y: y + dy,
				width: 0.8,
				height: 0.8,
				layer: drill ? 'all' : 'top',
				drill,
			})),
		});
		return this;
	}

	track(net: string, layer: string, x1: number, y1: number, x2: number, y2: number, width: number): this {
		this.board.tracks.push({ net, layer, x1, y1, x2, y2, width });
		return this;
	}

	via(net: string, x: number, y: number, drill = 0.3): this {
		this.board.vias.push({ net, x, y, drill, diameter: drill + 0.3 });
		return this;
	}

	pour(net: string, layer = 'bottom'): this {
		this.board.pours.push({ net, layer, bbox: [0, 0, 10, 10] });
		return this;
	}

	build(): Snapshot {
		return { ...this.snapshot, board: this.board };
	}
}
