import type { Board } from '@jlc-magpie/model';
import type { ProjectSource } from './host';
import type { SilkText } from './manufacturing-check';
import { readLog } from '@jlc-magpie/source';

const MIL = 0.0254;
const TOP_SILK = 3;
const BOTTOM_SILK = 4;

export function fromBase64(data: string): Uint8Array {
	const bin = atob(data);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++)
		out[i] = bin.charCodeAt(i);
	return out;
}

export function toBase64(bytes: Uint8Array): string {
	let bin = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}

export function decodeEdaText(bytes: Uint8Array): string {
	if (bytes[0] === 0xFF && bytes[1] === 0xFE)
		return new TextDecoder('utf-16le').decode(bytes.subarray(2));
	if (bytes[0] === 0xFE && bytes[1] === 0xFF)
		return new TextDecoder('utf-16be').decode(bytes.subarray(2));
	return new TextDecoder('utf-8').decode(bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? bytes.subarray(3) : bytes);
}

/** TAB 或逗号分隔，字段可以带双引号 */
export function parseTable(text: string): string[][] {
	const delimiter = (text.split(/\r?\n/, 1)[0] ?? '').includes('\t') ? '\t' : ',';
	const rows: string[][] = [];
	let row: string[] = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (quoted) {
			if (ch === '"' && text[i + 1] === '"') {
				field += '"';
				i++;
			}
			else if (ch === '"') {
				quoted = false;
			}
			else {
				field += ch;
			}
		}
		else if (ch === '"' && field === '') {
			quoted = true;
		}
		else if (ch === delimiter) {
			row.push(field);
			field = '';
		}
		else if (ch === '\n' || ch === '\r') {
			if (ch === '\r' && text[i + 1] === '\n')
				i++;
			row.push(field);
			if (row.some(f => f !== ''))
				rows.push(row);
			row = [];
			field = '';
		}
		else {
			field += ch;
		}
	}
	row.push(field);
	if (row.some(f => f !== ''))
		rows.push(row);
	return rows;
}

function csvField(value: string): string {
	return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toCsv(rows: string[][]): string {
	return `${rows.map(r => r.map(csvField).join(',')).join('\r\n')}\r\n`;
}

function column(header: string[], ...names: string[]): number {
	const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_#.]+/g, '');
	return header.findIndex(h => names.some(n => norm(h) === norm(n)));
}

export function jlcBom(text: string): { csv: string; lines: number } {
	const [header = [], ...rows] = parseTable(text);
	const comment = column(header, 'Comment', 'Value');
	const designator = column(header, 'Designator');
	const footprint = column(header, 'Footprint');
	const part = column(header, 'Supplier Part', 'LCSC Part', 'JLCPCB Part', 'LCSC');
	if (designator < 0)
		throw new Error('BOM has no Designator column');
	const out = [['Comment', 'Designator', 'Footprint', 'JLCPCB Part #']];
	for (const r of rows) {
		const refs = r[designator]?.trim();
		if (!refs)
			continue;
		out.push([r[comment] ?? '', refs, r[footprint] ?? '', part >= 0 ? (r[part] ?? '').trim() : '']);
	}
	return { csv: toCsv(out), lines: out.length - 1 };
}

export function jlcCpl(text: string): { csv: string; parts: number; bottom: number } {
	const [header = [], ...rows] = parseTable(text);
	const designator = column(header, 'Designator');
	const x = column(header, 'Mid X', 'Center-X(mm)', 'Center X');
	const y = column(header, 'Mid Y', 'Center-Y(mm)', 'Center Y');
	const layer = column(header, 'Layer');
	const rotation = column(header, 'Rotation');
	if ([designator, x, y, layer, rotation].includes(-1))
		throw new Error(`Pick-and-place file lacks expected columns (got ${header.join(', ')})`);
	const mm = (v: string | undefined) => {
		const s = (v ?? '').trim();
		const n = Number.parseFloat(s);
		if (!Number.isFinite(n))
			return s;
		return /mil$/i.test(s) ? (n * MIL).toFixed(4) : s.replace(/\s*mm$/i, '');
	};
	const out = [['Designator', 'Mid X', 'Mid Y', 'Layer', 'Rotation']];
	let bottom = 0;
	for (const r of rows) {
		const ref = r[designator]?.trim();
		if (!ref)
			continue;
		const side = /^b/i.test(r[layer]?.trim() ?? '') ? 'Bottom' : 'Top';
		if (side === 'Bottom')
			bottom++;
		out.push([ref, mm(r[x]), mm(r[y]), side, (r[rotation] ?? '0').trim()]);
	}
	return { csv: toCsv(out), parts: out.length - 1, bottom };
}

export function silkLabels(source: ProjectSource, board?: Board): SilkText[] {
	const docs = readLog('pcb' in source ? source.pcb : source.text).filter(d => d.head.docType === 'PCB');
	if (!docs.length)
		return [];
	const refs = new Set(board?.components.map(c => c.ref) ?? []);
	const designators = (doc: typeof docs[number]) => doc.records.filter(r => r.type === 'ATTR' && r.data.key === 'Designator' && r.data.parentId);
	const doc = docs.length === 1
		? docs[0]!
		: docs.map(d => ({ d, score: designators(d).filter(r => refs.has(r.data.value)).length })).sort((a, b) => b.score - a.score)[0]!.d;
	const out: SilkText[] = [];
	for (const r of designators(doc)) {
		const a = r.data;
		if (a.valueVisible === false || typeof a.x !== 'number' || typeof a.y !== 'number' || !(a.fontSize > 0) || typeof a.value !== 'string' || !a.value)
			continue;
		if (a.layerId !== TOP_SILK && a.layerId !== BOTTOM_SILK)
			continue;
		const h = a.fontSize * MIL;
		const w = h * 0.7 * a.value.length;
		const origin = String(a.origin ?? a.align ?? 'CENTER_MIDDLE').toUpperCase();
		const fx = origin.startsWith('LEFT') ? 0 : origin.startsWith('RIGHT') ? 1 : 0.5;
		const fy = origin.endsWith('BOTTOM') ? 0 : origin.endsWith('TOP') ? 1 : 0.5;
		const corners: Array<[number, number]> = [[-fx * w, -fy * h], [(1 - fx) * w, -fy * h], [(1 - fx) * w, (1 - fy) * h], [-fx * w, (1 - fy) * h]];
		const rad = (Number(a.angle ?? a.rotation) || 0) * Math.PI / 180;
		const pts = corners.map(([dx, dy]) => [a.x * MIL + dx * Math.cos(rad) - dy * Math.sin(rad), a.y * MIL + dx * Math.sin(rad) + dy * Math.cos(rad)] as [number, number]);
		const xs = pts.map(p => p[0]);
		const ys = pts.map(p => p[1]);
		out.push({
			ref: a.value,
			text: a.value,
			side: a.layerId === BOTTOM_SILK ? 'bottom' : 'top',
			box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
			height: h,
			...typeof a.strokeWidth === 'number' && { stroke: a.strokeWidth * MIL },
		});
	}
	return out;
}
