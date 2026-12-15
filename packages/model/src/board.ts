export type CopperLayer = string;

export interface BoardPad {
	number: string;
	net?: string;
	x: number;
	y: number;
	/** 外接矩形的宽高（已按旋转换算） */
	width: number;
	height: number;
	polygon?: Array<[number, number]>;
	layer: CopperLayer | 'all';
	/** 孔径，贴片焊盘没有 */
	drill?: number;
}

export interface BoardComponent {
	ref: string;
	uniqueId?: string;
	x: number;
	y: number;
	angle: number;
	side: 'top' | 'bottom';
	pads: BoardPad[];
	body?: [number, number, number, number];
	label?: { text: string; size: number; angle: number };
	holes?: Array<[number, number, number, number]>;
}

export interface Track {
	id?: string;
	net?: string;
	layer: CopperLayer;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	width: number;
}

export interface Via {
	net?: string;
	x: number;
	y: number;
	drill: number;
	diameter: number;
}

/** 铺铜区域，只记网络和层，面积按外框估 */
export interface Pour {
	net?: string;
	layer: CopperLayer;
	bbox: [number, number, number, number];
	fills?: Array<Array<Array<[number, number]>>>;
	spokes?: Array<{ x1: number; y1: number; x2: number; y2: number; width: number }>;
}

export interface DesignRules {
	clearance?: number;
	/** 铜到板框的最小距离 */
	edge?: number;
	hole?: number;
	holeToHole?: number;
	track?: { min: number; default: number };
	via?: { diameter: number; drill: number; minDiameter?: number; minDrill?: number };
	diffPair?: { width: number; gap: number };
}

export interface Board {
	/** 板框包围盒，没画板框时为空 */
	outline?: [number, number, number, number];
	outlineShape?: Array<[number, number]>;
	/** 铜层，从上到下 */
	copperLayers: CopperLayer[];
	layerIds?: Partial<Record<CopperLayer, number>>;
	/** 每层铜厚（mm），拿不到时为空 */
	copperThickness: Record<CopperLayer, number | undefined>;
	/** 板厚（mm） */
	thickness?: number;
	dielectric?: { height: number; permittivity?: number };
	ruleTemplate?: string;
	rules?: DesignRules;
	components: BoardComponent[];
	tracks: Track[];
	vias: Via[];
	pours: Pour[];
}
