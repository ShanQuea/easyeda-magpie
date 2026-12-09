import type { Quantity, Range } from './quantity';
import type { Snapshot, SnapshotSource } from './snapshot';

export type Locale = 'zh' | 'en';
export type Localized = Record<Locale, string>;

export type Severity = 'error' | 'warning' | 'info';

export type Confidence = 'computed' | 'heuristic' | 'library';

export type RuleCategory = 'power' | 'connectivity' | 'decoupling' | 'protection' | 'interface' | 'derating' | 'bom' | 'layout';

export interface Finding {
	ruleId: string;
	severity: Severity;
	confidence: Confidence;
	text: Localized;
	/** 涉及的位号，用于在画布上定位 */
	refs: string[];
	nets: string[];
	fingerprint: string;
	fix?: Fix;
}

export type FixAction
	= | { kind: 'changeValue'; ref: string; value: Quantity }
		| { kind: 'usePart'; refs: string[]; lcsc: string };

export interface Fix {
	text: Localized;
	actions: FixAction[];
}

export type RuleStatus = 'ok' | 'disabled' | 'failed' | 'skipped';

export type RuleNeed = 'pcb' | 'stock';

export type BasisKind = 'standard' | 'vendor' | 'datasheet' | 'physics' | 'practice' | 'heuristic';

export interface RuleBasis {
	kind: BasisKind;
	source?: string;
	/** 和出处相比做了哪些近似 */
	caveat?: Localized;
}

export interface RuleResult {
	id: string;
	category: RuleCategory;
	title: Localized;
	basis: RuleBasis;
	status: RuleStatus;
	error?: string;
	missing?: RuleNeed[];
	unchecked?: Array<{ reason: Localized; items: string[] }>;
	findings: number;
}

export interface RegulatorInsight {
	ref: string;
	mpn?: string;
	kind: 'adjustable' | 'fixed';
	topology: 'linear' | 'switching';
	inputNet?: string;
	outputNet?: string;
	vinRange?: Range;
	/** 线性稳压器按估算负载算出的发热 */
	dissipation?: Quantity;
	vout?: Quantity;
	vref?: Quantity;
	divider?: { top: string[]; bottom: string[] };
}

export interface RailInsight {
	net: string;
	voltage: Quantity;
	source: 'config' | 'regulator' | 'name' | 'pin';
	/** 网络名里的标称电压 */
	nominal?: Quantity;
	loads: number;
	current?: { typ: Quantity; peak: Quantity; partial: boolean };
}

export interface BomInsight {
	components: number;
	lines: number;
	basicKinds: number;
	extendedKinds: number;
	unknownKinds: number;
}

export interface Insights {
	regulators: RegulatorInsight[];
	rails: RailInsight[];
	bom: BomInsight;
}

export interface ReviewReport {
	tool: { name: 'jlc-magpie'; version: string };
	source: SnapshotSource;
	/** 做过在线复核才有 */
	catalog?: Snapshot['catalog'];
	stats: { components: number; nets: number };
	findings: Finding[];
	rules: RuleResult[];
	insights: Insights;
}
