import type { Finding, ReviewReport, RuleNeed, RuleResult, Severity, Snapshot } from '@jlc-magpie/model';
import type { MagpieConfig } from './config';
import type { AnyRule, Issue } from './types';
import { buildInsights } from '../insights';
import { builtinRules } from '../rules';
import { VERSION } from '../version';
import { createAnalysisContext } from './analysis';
import { resolveConfig } from './config';
import { fill, hash } from './text';

export interface ReviewOptions {
	config?: MagpieConfig;
	/** 默认使用全部内置规则 */
	rules?: AnyRule[];
}

function has(snapshot: Snapshot, need: RuleNeed): boolean {
	return need === 'pcb' ? !!snapshot.board : snapshot.components.some(c => c.supply);
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export function review(snapshot: Snapshot, options: ReviewOptions = {}): ReviewReport {
	const config = resolveConfig(options.config);
	const ctx = createAnalysisContext(snapshot, config);
	const findings: Finding[] = [];
	const results: RuleResult[] = [];

	for (const rule of options.rules ?? builtinRules) {
		const ruleConfig = config.rules[rule.id];
		const result: RuleResult = { id: rule.id, category: rule.category, title: rule.title, basis: rule.basis, status: 'ok', findings: 0 };
		results.push(result);
		if (ruleConfig === false) {
			result.status = 'disabled';
			continue;
		}

		const missing = (rule.needs ?? []).filter(n => !has(snapshot, n));
		if (missing.length) {
			result.status = 'skipped';
			result.missing = missing;
			continue;
		}

		const issues: Issue<string>[] = [];
		const unchecked: NonNullable<RuleResult['unchecked']> = [];
		try {
			rule.run({
				...ctx,
				options: mergeOptions(rule.defaults, ruleConfig?.options),
				report: issue => issues.push(issue),
				unchecked: (items, reason) => {
					if (!items.length)
						return;
					const same = unchecked.find(u => u.reason.en === reason.en);
					if (same)
						same.items.push(...items.filter(i => !same.items.includes(i)));
					else unchecked.push({ reason, items: [...new Set(items)] });
				},
			});
			if (unchecked.length)
				result.unchecked = unchecked;
		}
		catch (e) {
			// 单条规则出错不影响整份报告
			result.status = 'failed';
			result.error = e instanceof Error ? e.message : String(e);
			continue;
		}

		for (const issue of issues) {
			const finding = toFinding(rule, issue, ruleConfig?.severity);
			if (config.ignore.has(finding.fingerprint))
				continue;
			findings.push(finding);
			result.findings++;
		}
	}

	findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

	const nets = new Set(snapshot.components.flatMap(c => c.pins.map(p => p.net).filter(Boolean)));
	return {
		tool: { name: 'jlc-magpie', version: VERSION },
		source: snapshot.source,
		...snapshot.catalog && { catalog: snapshot.catalog },
		stats: { components: snapshot.components.length, nets: nets.size },
		findings,
		rules: results,
		insights: buildInsights(ctx),
	};
}

function message(rule: AnyRule, key: string) {
	const template = rule.messages[key];
	if (!template)
		throw new Error(`${rule.id} 没有定义文案 ${key}`);
	return template;
}

function toFinding(rule: AnyRule, issue: Issue<string>, severityOverride?: Severity): Finding {
	const template = message(rule, issue.message);
	const refs = [...new Set(issue.refs ?? [])];
	const nets = [...new Set(issue.nets ?? [])];
	return {
		ruleId: rule.id,
		severity: severityOverride ?? issue.severity ?? rule.severity,
		confidence: issue.confidence,
		text: fill(template, issue.params),
		refs,
		nets,
		fingerprint: hash([rule.id, issue.message, [...refs].sort().join(','), [...nets].sort().join(',')].join('|')),
		...issue.fix && { fix: { text: fill(message(rule, issue.fix.message), issue.fix.params), actions: issue.fix.actions } },
	};
}

function mergeOptions<T extends object>(defaults: T, override?: Record<string, unknown>): T {
	if (!override)
		return defaults;
	const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
	for (const [k, v] of Object.entries(override)) {
		const base = out[k];
		out[k] = isPlainObject(base) && isPlainObject(v) ? { ...base, ...v } : v;
	}
	return out as T;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}
