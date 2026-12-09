const MM_PER_MIL = 0.0254;
const MATCH = 1e-3;
const COPPER_ROWS = 7;

type Table = unknown[][];

type Row = Record<string, unknown>;

function inUse<T extends { isSetDefault?: boolean }>(sets: Record<string, T>): T[] {
	const all = Object.values(sets).filter(Boolean);
	return all.some(s => s.isSetDefault) ? all.filter(s => s.isSetDefault) : all;
}

function layerRows(table: unknown): Row[] {
	const data = (table as { data?: Record<string, Row> } | undefined)?.data;
	return data && typeof data === 'object' ? Object.values(data).filter(r => r && typeof r === 'object') : [];
}

function setDefault(row: Row, v: number): void {
	row.defaultValue = v;
	if (typeof row.minValue === 'number' && row.minValue > v)
		row.minValue = v;
}

/** 配置里在用的间距表 */
function spacingTables(config: unknown): Table[] {
	const out: Table[] = [];
	const walk = (node: unknown) => {
		if (Array.isArray(node))
			return node.forEach(walk);
		if (!node || typeof node !== 'object')
			return;
		const o = node as Record<string, unknown>;
		for (const [k, v] of Object.entries(o)) {
			if (k === 'safeSpacing' && Array.isArray(v)) {
				for (const t of v as Array<{ content?: Table }>)
					t.content && out.push(t.content);
			}
			else if (/^safe ?spacing$/i.test(k) && v && typeof v === 'object') {
				for (const s of inUse(v as Record<string, { isSetDefault?: boolean; tables?: Record<string, { content?: Table }> }>)) {
					for (const t of Object.values(s?.tables ?? {}))
						t?.content && out.push(t.content);
				}
			}
			else {
				walk(v);
			}
		}
	};
	walk(config);
	return out;
}

export function unitOf(config: unknown, clearanceMm: number): 'mil' | 'mm' | undefined {
	const max = Math.max(0, ...spacingTables(config).flatMap(t => t.slice(0, COPPER_ROWS).flat()).filter((v): v is number => typeof v === 'number'));
	if (Math.abs(max * MM_PER_MIL - clearanceMm) < MATCH)
		return 'mil';
	if (Math.abs(max - clearanceMm) < MATCH)
		return 'mm';
	return undefined;
}

export interface RuleChanges {
	/** mm，间距表里铜与铜之间的每一格 */
	clearance?: number;
	trackMin?: number;
	trackDefault?: number;
	/** mm，差分对的线宽和对内间距 */
	pairWidth?: number;
	pairGap?: number;
}

/** 原地改，返回各项改了几张表 */
export function changeRules(config: unknown, changes: RuleChanges, unit: 'mil' | 'mm' = 'mil'): { spacing: number; track: number; pair: number } {
	const to = (mm: number) => Math.round((unit === 'mm' ? mm : mm / MM_PER_MIL) * 1e4) / 1e4;
	const touched = { spacing: 0, track: 0, pair: 0 };
	if (changes.clearance !== undefined) {
		for (const table of spacingTables(config)) {
			table.slice(0, COPPER_ROWS).forEach(row => row.forEach((_, i) => (row[i] = to(changes.clearance!))));
			touched.spacing++;
		}
	}
	const walk = (node: unknown) => {
		if (Array.isArray(node))
			return node.forEach(walk);
		if (!node || typeof node !== 'object')
			return;
		const o = node as Record<string, unknown>;
		// 接口格式
		if ((changes.trackMin !== undefined || changes.trackDefault !== undefined) && o.Track && typeof o.Track === 'object') {
			for (const set of inUse(o.Track as Record<string, { isSetDefault?: boolean; form?: unknown }>)) {
				const rows = layerRows(set.form);
				for (const row of rows) {
					if (changes.trackMin !== undefined)
						row.minValue = to(changes.trackMin);
					if (changes.trackDefault !== undefined)
						setDefault(row, to(changes.trackDefault));
				}
				touched.track += rows.length ? 1 : 0;
			}
		}
		const pair = o['Differential Pair'];
		if ((changes.pairWidth !== undefined || changes.pairGap !== undefined) && pair && typeof pair === 'object') {
			for (const set of inUse(pair as Record<string, { isSetDefault?: boolean; form?: { strokeWidthTables?: unknown; diffPairSpacingTables?: unknown } }>)) {
				const widths = layerRows(set.form?.strokeWidthTables);
				const gaps = layerRows(set.form?.diffPairSpacingTables);
				if (!widths.length || !gaps.length)
					continue;
				if (changes.pairWidth !== undefined)
					widths.forEach(r => setDefault(r, to(changes.pairWidth!)));
				if (changes.pairGap !== undefined)
					gaps.forEach(r => setDefault(r, to(changes.pairGap!)));
				touched.pair++;
			}
		}
		// 工程文件格式
		const track = o.track as { content?: Array<Record<string, unknown>> } | undefined;
		if ((changes.trackMin !== undefined || changes.trackDefault !== undefined) && Array.isArray(track?.content) && track!.content!.some(r => 'stroDef' in r)) {
			for (const row of track!.content!) {
				if (changes.trackMin !== undefined)
					row.stroMin = to(changes.trackMin);
				if (changes.trackDefault !== undefined)
					row.stroDef = to(changes.trackDefault);
			}
			touched.track++;
		}
		const width = o.stroWidth as { content?: Array<Record<string, unknown>> } | undefined;
		const spacing = o.spacing as { content?: Array<Record<string, unknown>> } | undefined;
		if ((changes.pairWidth !== undefined || changes.pairGap !== undefined) && Array.isArray(width?.content) && Array.isArray(spacing?.content)) {
			for (const row of changes.pairWidth !== undefined ? width!.content! : [])
				row.stroDef = to(changes.pairWidth!);
			for (const row of changes.pairGap !== undefined ? spacing!.content! : [])
				row.spacDef = to(changes.pairGap!);
			touched.pair++;
		}
		for (const [k, v] of Object.entries(o)) {
			if (!['track', 'stroWidth', 'spacing', 'Track', 'Differential Pair'].includes(k) && !/^safe ?spacing$/i.test(k))
				walk(v);
		}
	};
	walk(config);
	return touched;
}

/** 要改的项里哪些在配置里没找到表 */
export function missingTables(changes: RuleChanges, touched: { spacing: number; track: number; pair: number }): string[] {
	return [
		...changes.clearance !== undefined && !touched.spacing ? ['clearance'] : [],
		...(changes.trackMin !== undefined || changes.trackDefault !== undefined) && !touched.track ? ['track width'] : [],
		...(changes.pairWidth !== undefined || changes.pairGap !== undefined) && !touched.pair ? ['differential pair'] : [],
	];
}
