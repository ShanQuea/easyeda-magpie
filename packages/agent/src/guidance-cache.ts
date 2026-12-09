import type { GuidanceSummary } from './documents';

export const GUIDANCE_CACHE_DAYS = 90;
export const GUIDANCE_CACHE_DAY_OPTIONS = [7, 14, 30, 90, 180, 365];
export const GUIDANCE_MAX_RECORDS = 500;
export const GUIDANCE_MAX_BYTES = 8 * 1024 * 1024;
/** 记录格式的版本，两边对不上就不同步 */
export const GUIDANCE_SCHEMA = 1;

export interface GuidanceRecord {
	key: string;
	savedAt: number;
	size: number;
	summary: GuidanceSummary;
	markdown: string;
}

const DAY = 24 * 60 * 60 * 1000;

export function guidanceTtl(days: number): number {
	return (GUIDANCE_CACHE_DAY_OPTIONS.includes(days) ? days : GUIDANCE_CACHE_DAYS) * DAY;
}

export function validGuidanceSummary(value: unknown): value is GuidanceSummary {
	if (!value || typeof value !== 'object')
		return false;
	const summary = value as Partial<GuidanceSummary>;
	return typeof summary.partNumber === 'string'
		&& !!summary.partNumber
		&& typeof summary.documentUrl === 'string'
		&& typeof summary.contentHash === 'string'
		&& !!summary.contentHash
		&& ['exact', 'shared-family', 'mismatch', 'unclear'].includes(String(summary.applicability?.status))
		&& ['extracted', 'no-relevant-text', 'analyst-unavailable'].includes(String(summary.status))
		&& Array.isArray(summary.claims)
		&& Array.isArray(summary.unknowns);
}

export function validGuidanceRecord(value: unknown): value is GuidanceRecord {
	if (!value || typeof value !== 'object')
		return false;
	const record = value as Partial<GuidanceRecord>;
	return typeof record.key === 'string' && !!record.key
		&& typeof record.savedAt === 'number' && Number.isFinite(record.savedAt)
		&& typeof record.size === 'number'
		&& typeof record.markdown === 'string'
		&& validGuidanceSummary(record.summary);
}

export function guidanceRecord(key: string, summary: GuidanceSummary, savedAt = Date.now()): GuidanceRecord | undefined {
	if (!validGuidanceSummary(summary))
		return undefined;
	const markdown = guidanceMarkdown(summary);
	const record = { key, savedAt, size: utf8Length(markdown), summary, markdown };
	return record.size > GUIDANCE_MAX_BYTES ? undefined : record;
}

export function freshGuidance(record: GuidanceRecord, ttl: number, now = Date.now()): boolean {
	return now - record.savedAt <= ttl && validGuidanceSummary(record.summary);
}

export function guidanceEvictions(records: GuidanceRecord[], keepKey: string | undefined, ttl: number, now = Date.now()): string[] {
	let bytes = 0;
	let count = 0;
	const remove: string[] = [];
	for (const record of [...records].sort((a, b) => b.savedAt - a.savedAt)) {
		if (record.key === keepKey || (now - record.savedAt <= ttl && count < GUIDANCE_MAX_RECORDS && bytes + record.size <= GUIDANCE_MAX_BYTES)) {
			bytes += record.size;
			count++;
		}
		else {
			remove.push(record.key);
		}
	}
	return remove;
}

export function newerGuidance(a: GuidanceRecord | undefined, b: GuidanceRecord | undefined): GuidanceRecord | undefined {
	if (!a)
		return b;
	if (!b)
		return a;
	return b.savedAt > a.savedAt ? b : a;
}

export function mergeGuidance(...lists: GuidanceRecord[][]): GuidanceRecord[] {
	const merged = new Map<string, GuidanceRecord>();
	for (const list of lists) {
		for (const record of list)
			merged.set(record.key, newerGuidance(merged.get(record.key), record)!);
	}
	return [...merged.values()];
}

export function guidanceMemoryMarkdown(records: GuidanceRecord[], ttl: number, now = Date.now()): string {
	const fresh = records
		.filter(record => freshGuidance(record, ttl, now))
		.sort((a, b) => a.summary.partNumber.localeCompare(b.summary.partNumber) || a.key.localeCompare(b.key));
	return [
		'# 灵鹊器件资料记忆 / Magpie Component Guidance Memory',
		'',
		'本文件由本机已验证的器件资料摘要生成。每项按料号、PDF 内容哈希及可选设计问题缓存；不包含 PDF 原文。',
		'Generated from validated local guidance summaries. Entries are cached by part number, PDF content hash and optional design question; raw PDFs are not included.',
		'',
		...fresh.flatMap(record => [`<!-- ${record.key} -->`, record.markdown, '']),
	].join('\n');
}

export function guidanceMarkdown(summary: GuidanceSummary): string {
	const applicability = summary.applicability;
	const question = summary.question?.replace(/\s+/g, ' ').trim().replace(/`/g, '\'');
	const claims = summary.claims.length
		? summary.claims.map((claim) => {
				const evidence = claim.basis === 'text' ? `“${claim.quote ?? ''}”` : claim.visualDescription ?? '';
				return `- **${claim.topic} · p.${claim.page}** ${claim.requirement}${evidence ? ` (${claim.basis}: ${evidence})` : ''}`;
			})
		: ['- No validated design claims.'];
	return [
		`## ${summary.partNumber}`,
		`- Applicability: **${applicability.status}** — ${applicability.explanation}`,
		`- Source: ${summary.documentUrl}`,
		...(summary.version ? [`- Version: ${summary.version}`] : []),
		...(question ? [`- Design question: \`${question}\``] : []),
		`- PDF SHA-256: \`${summary.contentHash}\``,
		'',
		'### Evidence',
		...claims,
		...applicationMarkdown(summary.application),
		...(summary.unknowns.length ? ['', '### Unknowns', ...summary.unknowns.map(item => `- ${item}`)] : []),
	].join('\n');
}

function applicationMarkdown(app: GuidanceSummary['application']): string[] {
	if (!app)
		return [];
	const ratings = (part: NonNullable<typeof app>['parts'][number]) => [part.value, part.voltage, part.current, part.tolerance, part.dielectric, part.package].filter(Boolean).join(' ');
	return [
		'',
		`### Typical application${app.title ? ` — ${app.title}` : ''}`,
		...app.parts.map(part => `- **${part.ref}** ${part.role}${ratings(part) ? ` · ${ratings(part)}` : ''} · ${part.nets.join(' ↔ ')} · p.${part.page}`),
		...app.ties.map(tie => `- ${tie.pin} → ${tie.node} · p.${tie.page}`),
		...app.formulas.map(formula => `- Formula: \`${formula.expression}\`${formula.vref ? ` (Vref ${formula.vref})` : ''} · p.${formula.page}`),
		...app.layout.map(note => `- Layout: ${note.note} · p.${note.page}`),
	];
}

export function utf8Length(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		}
		else if (code < 0x800) {
			bytes += 2;
		}
		else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xFC00) === 0xDC00) {
			bytes += 4;
			i++;
		}
		else {
			bytes += 3;
		}
	}
	return bytes;
}
