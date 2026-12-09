import type { Confidence, FixAction, Localized, RuleBasis, RuleCategory, RuleNeed, Severity, Snapshot } from '@jlc-magpie/model';
import type { Layout } from '../analyses/layout';
import type { LedPath } from '../analyses/leds';
import type { PowerBudget } from '../analyses/loads';
import type { Rails } from '../analyses/rails';
import type { Regulator } from '../analyses/regulators';
import type { Topology } from '../analyses/topology';
import type { ResolvedConfig } from './config';

export interface Analyses {
	topology: Topology;
	regulators: Regulator[];
	rails: Rails;
	leds: LedPath[];
	loads: PowerBudget;
	layout: Layout | undefined;
}

export type AnalysisId = keyof Analyses;

export interface AnalysisContext {
	readonly snapshot: Snapshot;
	readonly config: ResolvedConfig;
	/** 惰性计算并缓存 */
	get: <K extends AnalysisId>(id: K) => Analyses[K];
}

export type AnalysisFn<K extends AnalysisId> = (ctx: AnalysisContext) => Analyses[K];

export type TextParam = string | number | Localized;

export interface Issue<M extends string> {
	message: M;
	params?: Record<string, TextParam>;
	refs?: string[];
	nets?: string[];
	/** 不填则用规则默认严重度 */
	severity?: Severity;
	confidence: Confidence;
	/** 改法，文案同样取自 messages */
	fix?: {
		message: M;
		params?: Record<string, TextParam>;
		actions: FixAction[];
	};
}

export interface RuleContext<O, M extends string> extends AnalysisContext {
	readonly options: O;
	report: (issue: Issue<M>) => void;
	unchecked: (items: string[], reason: Localized) => void;
}

export interface RuleDef<O extends object = object, M extends string = string> {
	/** 形如 PWR-001，发布后不再改动 */
	id: string;
	category: RuleCategory;
	severity: Severity;
	title: Localized;
	description: Localized;
	basis: RuleBasis;
	/** 缺了就整条跳过，并在报告里说明 */
	needs?: RuleNeed[];
	/** 可被配置覆盖的阈值 */
	defaults: O;
	messages: Record<M, Localized>;
	run: (ctx: RuleContext<O, M>) => void;
}

export type AnyRule = RuleDef<any, string>;

export function defineRule<O extends object, M extends string>(def: RuleDef<O, M>): RuleDef<O, M> {
	return def;
}
