import { describe, expect, it } from 'vitest';
import { builtinRules, ConfigError, defineRule, review } from '../src';
import { buck, SnapshotBuilder } from './builder';

const broken = buck(new SnapshotBuilder(), 'U1', '+3V3', '200k', '100k').build();

describe('review', () => {
	it('规则可以关闭', () => {
		const report = review(broken, { config: { rules: { 'PWR-001': false } } });
		expect(report.findings.some(f => f.ruleId === 'PWR-001')).toBe(false);
		expect(report.rules.find(r => r.id === 'PWR-001')?.status).toBe('disabled');
	});

	it('可以覆盖严重度', () => {
		const report = review(broken, { config: { rules: { 'PWR-001': { severity: 'warning' } } } });
		expect(report.findings.find(f => f.ruleId === 'PWR-001')?.severity).toBe('warning');
	});

	it('指纹稳定且可以忽略', () => {
		const first = review(broken).findings.find(f => f.ruleId === 'PWR-001')!;
		expect(review(broken).findings.find(f => f.ruleId === 'PWR-001')?.fingerprint).toBe(first.fingerprint);
		const report = review(broken, { config: { ignore: [first.fingerprint] } });
		expect(report.findings.some(f => f.fingerprint === first.fingerprint)).toBe(false);
	});

	it('单条规则出错不影响其它规则', () => {
		const boom = defineRule({
			id: 'TST-001',
			category: 'power',
			severity: 'error',
			title: { zh: '', en: '' },
			description: { zh: '', en: '' },
			basis: { kind: 'heuristic' },
			defaults: {},
			messages: {},
			run() {
				throw new Error('boom');
			},
		});
		const report = review(broken, { rules: [boom, ...builtinRules] });
		expect(report.rules[0]).toMatchObject({ status: 'failed', error: 'boom' });
		expect(report.findings.some(f => f.ruleId === 'PWR-001')).toBe(true);
	});

	it('错误排在前面', () => {
		const order = { error: 0, warning: 1, info: 2 };
		const severities = review(broken).findings.map(f => order[f.severity]);
		expect(severities).toEqual([...severities].sort());
	});

	it('配置里的非法电压直接报错', () => {
		expect(() => review(broken, { config: { rails: { VIN: 'abc' } } })).toThrow(ConfigError);
	});

	it('每条内置规则都有完整的中英文文案', () => {
		const ids = new Set<string>();
		for (const rule of builtinRules) {
			expect(rule.id).toMatch(/^[A-Z]{2,4}-\d{3}$/);
			expect(ids.has(rule.id)).toBe(false);
			ids.add(rule.id);
			expect(rule.basis.source).toBeTruthy();
			for (const text of [rule.title, rule.description, ...Object.values(rule.messages), ...rule.basis.caveat ? [rule.basis.caveat] : []]) {
				expect(text.zh).not.toBe('');
				expect(text.en).not.toBe('');
			}
		}
	});
});
