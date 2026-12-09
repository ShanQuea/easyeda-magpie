import type { Board } from './board';
import type { Quantity } from './quantity';

export const SNAPSHOT_SCHEMA_VERSION = 1;

export type ComponentKind
	= | 'resistor'
		| 'capacitor'
		| 'inductor'
		| 'ferrite'
		| 'diode'
		| 'led'
		| 'transistor'
		| 'ic'
		| 'connector'
		| 'fuse'
		| 'crystal'
		| 'switch'
		| 'other';

export type PartClass = 'basic' | 'preferred' | 'extended' | 'unknown';

/** 在线复核查到的供货情况 */
export interface Supply {
	/** 嘉立创还查得到这个编号 */
	found: boolean;
	stock?: number;
	/** 最小档单价 */
	price?: number;
}

export interface Alternative {
	lcsc: string;
	mpn?: string;
	partClass: PartClass;
	stock?: number;
	params: Record<string, string>;
}

export interface Pin {
	number: string;
	name: string;
	/** 未连接时为 undefined */
	net?: string;
}

export interface Component {
	ref: string;
	kind: ComponentKind;
	value?: Quantity;
	mpn?: string;
	manufacturer?: string;
	lcsc?: string;
	partClass: PartClass;
	footprint?: string;
	datasheet?: string;
	description?: string;
	inBom: boolean;
	/** 会不会转到 PCB，不知道时为空 */
	inPcb?: boolean;
	hasFootprint?: boolean;
	params: Record<string, string>;
	pins: Pin[];
	/** 以下由在线复核填写 */
	supply?: Supply;
	alternatives?: Alternative[];
}

export interface SnapshotSource {
	tool: 'jlceda';
	format: string;
	projectId?: string;
	boardName?: string;
}

export interface Snapshot {
	schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
	source: SnapshotSource;
	components: Component[];
	/** 做过在线复核时记下数据来源和时间 */
	catalog?: { source: string; checkedAt: string; hasStock: boolean };
	board?: Board;
}
