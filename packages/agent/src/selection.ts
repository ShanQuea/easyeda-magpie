import type { PartCandidate } from './host';

export type PartLifecycle = 'active' | 'nrnd' | 'obsolete' | 'unknown';

const LIFECYCLE_RANK: Record<PartLifecycle, number> = { active: 0, unknown: 1, nrnd: 2, obsolete: 3 };
const CLASS_RANK = { basic: 0, preferred: 1, extended: 2, unknown: 3 };
const CURATED_LIFECYCLE: Array<{ pattern: RegExp; status: Exclude<PartLifecycle, 'unknown'>; evidence: string }> = [
	{
		pattern: /\bESP32-C3-MINI-1-(?:N4|H4|H4-AZ)\b/i,
		status: 'nrnd',
		evidence: 'Espressif ESP32-C3-MINI-1 datasheet v2.2 (2026-05): this exact module variant is marked NRND; the N4X/H4X variants are recommended.',
	},
	{
		pattern: /\bESP32-C3-MINI-1U-(?:N4|H4)\b/i,
		status: 'nrnd',
		evidence: 'Espressif ESP32-C3-MINI-1 datasheet v2.2 (2026-05): this exact module variant is marked NRND; the N4X/H4X variants are recommended.',
	},
];

export function partLifecycle(part: Pick<PartCandidate, 'lifecycle' | 'lifecycleEvidence' | 'description' | 'mpn'>): { status: PartLifecycle; evidence?: string } {
	const curated = CURATED_LIFECYCLE.find(item => item.pattern.test(`${part.mpn ?? ''} ${part.description ?? ''}`));
	if (curated)
		return { status: curated.status, evidence: curated.evidence };
	if (part.lifecycle === 'nrnd' || part.lifecycle === 'obsolete' || part.lifecycle === 'active')
		return { status: part.lifecycle, ...part.lifecycleEvidence && { evidence: part.lifecycleEvidence } };
	const text = `${part.lifecycleEvidence ?? ''} ${part.description ?? ''}`;
	if (/\bNRND\b|not recommended for new designs|不推荐用于新设计/i.test(text))
		return { status: 'nrnd', evidence: text.trim() };
	if (/\bEOL\b|end[- ]of[- ]life|discontinued|obsolete|停产|已淘汰|生命周期终止/i.test(text))
		return { status: 'obsolete', evidence: text.trim() };
	return { status: 'unknown' };
}

export function comparePartCandidates(a: PartCandidate, b: PartCandidate): number {
	return LIFECYCLE_RANK[partLifecycle(a).status] - LIFECYCLE_RANK[partLifecycle(b).status]
		|| CLASS_RANK[a.partClass] - CLASS_RANK[b.partClass]
		|| (a.stock === undefined ? 1 : b.stock === undefined ? -1 : b.stock - a.stock);
}

export function needsLifecycleReview(part: Pick<PartCandidate, 'mpn' | 'description' | 'specs'>): boolean {
	const text = `${part.mpn ?? ''} ${part.description ?? ''} ${Object.values(part.specs ?? {}).join(' ')}`;
	return /\b(?:MCU|microcontroller|Wi-?Fi|Bluetooth|wireless|RF|module|sensor|regulator|LDO|buck|boost|DC.?DC|CO2|PM2\.?5|processor)\b/i.test(text)
		|| /二氧化碳|传感器|稳压|无线|蓝牙|射频|微控制器|模块/.test(text);
}

export function isDeprecatedLifecycle(part: Pick<PartCandidate, 'lifecycle' | 'lifecycleEvidence' | 'description' | 'mpn'>): boolean {
	const { status } = partLifecycle(part);
	return status === 'nrnd' || status === 'obsolete';
}

export function lifecycleWarning(part: PartCandidate, locale: 'zh' | 'en'): string | undefined {
	const lifecycle = partLifecycle(part);
	if (lifecycle.status === 'nrnd')
		return locale === 'zh' ? '厂家状态标记为 NRND（不建议用于新设计）' : 'Manufacturer status is NRND (not recommended for new designs)';
	if (lifecycle.status === 'obsolete')
		return locale === 'zh' ? '器件资料标记为停产或生命周期结束' : 'Part data marks this device discontinued or end-of-life';
	if (lifecycle.status === 'unknown' && needsLifecycleReview(part))
		return locale === 'zh' ? '该关键器件的厂家生命周期状态未核实' : 'Lifecycle status is unverified for this critical part';
	return undefined;
}
