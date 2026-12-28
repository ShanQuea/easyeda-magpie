import type { LogDoc, LogRecord } from './easyeda-log';
import type { JlcNetlist, JlcNetlistComponent } from './jlc-netlist';
import { readLog } from './easyeda-log';
import { mainBoard } from './easyeda-project';

// 符号 META.docType
const SYM_NETFLAG = 18;
const SYM_NETPORT = 19;
const SYM_SHORT = 22;

type Attrs = Record<string, string | null>;

interface PlacedPin {
	node: string;
	number: string;
	name: string;
	noConnect: boolean;
}

interface Part {
	key: string;
	props: Record<string, string>;
	pins: PlacedPin[];
}

export function parseSchematicFromProject(text: string, board?: string): JlcNetlist {
	const docs = readLog(text);
	const byUuid = new Map(docs.map(d => [d.head.uuid, d]));
	const pages = schematicPages(docs, board);

	const nets = new UnionFind();
	const names: Array<{ node: string; name: string; rank: number }> = [];
	const nameNode = (node: string, name: string, rank: number) => {
		names.push({ node, name, rank });
		// 同名网络跨页相连
		nets.union(node, `name:${name}`);
	};
	const parts: Part[] = [];
	const grouped = new Map<string, Part>();
	const pageOfNode = new Map<string, number>();
	const wireIds: string[] = [];

	pages.forEach((page, index) => {
		const pageNo = index + 1;
		const at = (x: number, y: number) => {
			const node = `${pageNo}:${Math.round(x * 100)},${Math.round(y * 100)}`;
			if (!pageOfNode.has(node))
				pageOfNode.set(node, pageNo);
			return node;
		};
		const attrs = new Map<string, Attrs>();
		for (const a of page.records) {
			if (a.type !== 'ATTR' || typeof a.data.key !== 'string')
				continue;
			const parent = a.data.parentId ?? '';
			const map = attrs.get(parent) ?? {};
			map[a.data.key] = a.data.value ?? null;
			attrs.set(parent, map);
		}

		const wires = new Set(page.records.filter(r => r.type === 'WIRE').map(r => r.id));
		const lines = page.records.filter(r => r.type === 'LINE' && wires.has(r.data.lineGroup));
		const wireKey = (id: string) => `wire:${pageNo}:${id}`;
		wireIds.push(...[...wires].map(wireKey));
		for (const l of lines) {
			const a = at(l.data.startX, l.data.startY);
			const b = at(l.data.endX, l.data.endY);
			nets.union(a, b);
			nets.union(a, wireKey(l.data.lineGroup));
		}
		for (const id of wires) {
			const net = attrs.get(id)?.NET;
			const first = lines.find(l => l.data.lineGroup === id);
			if (net && first)
				nameNode(at(first.data.startX, first.data.startY), net, 1);
		}
		const onSegment = (x: number, y: number, skip: LogRecord) => {
			for (const l of lines) {
				if (l === skip || l.data.lineGroup === skip.data.lineGroup)
					continue;
				if (between(x, y, l.data.startX, l.data.startY, l.data.endX, l.data.endY))
					nets.union(at(x, y), at(l.data.startX, l.data.startY));
			}
		};
		for (const l of lines) {
			onSegment(l.data.startX, l.data.startY, l);
			onSegment(l.data.endX, l.data.endY, l);
		}

		for (const c of page.records) {
			if (c.type !== 'COMPONENT')
				continue;
			const own = attrs.get(c.id) ?? {};
			const symbol = byUuid.get(own.Symbol || deviceAttrs(byUuid.get(own.Device ?? '')).Symbol || '');
			if (!symbol)
				continue;
			const kind = meta(symbol)?.docType;
			const pins = placePins(symbol, c, attrs, at);
			if (kind === SYM_NETFLAG || kind === SYM_NETPORT) {
				const device = deviceAttrs(byUuid.get(own.Device ?? ''));
				const name = own['Global Net Name'] || own.Name || device['Global Net Name'] || device.Name;
				if (name) {
					for (const p of pins)
						nameNode(p.node, name, 0);
				}
				continue;
			}
			if (kind === SYM_SHORT) {
				for (const p of pins.slice(1))
					nets.union(pins[0]!.node, p.node);
				continue;
			}
			const props = componentProps(own, byUuid);
			if (!props.Designator)
				continue;
			const key = props['Unique ID'] || props.Designator;
			const group = `${key}\0${props.Designator}`;
			const part = grouped.get(group);
			if (part) {
				part.pins.push(...pins);
				continue;
			}
			const created = { key, props, pins };
			grouped.set(group, created);
			parts.push(created);
		}
	});

	const best = new Map<string, { name: string; rank: number }>();
	for (const n of names) {
		const root = nets.find(n.node);
		const prev = best.get(root);
		if (!prev || n.rank < prev.rank || (n.rank === prev.rank && n.name < prev.name))
			best.set(root, n);
	}
	const pinCount = new Map<string, number>();
	for (const part of parts) {
		for (const p of part.pins) {
			const root = nets.find(p.node);
			pinCount.set(root, (pinCount.get(root) ?? 0) + 1);
		}
	}
	const wired = new Set(wireIds.map(key => nets.find(key)));
	const autoName = new Map<string, string>();
	const counters = new Map<number, number>();
	const nameOf = (node: string): string => {
		const root = nets.find(node);
		const named = best.get(root)?.name ?? autoName.get(root);
		if (named)
			return named;
		if (!wired.has(root) && (pinCount.get(root) ?? 0) < 2)
			return '';
		const pageNo = pageOfNode.get(node) ?? 1;
		const n = (counters.get(pageNo) ?? 0) + 1;
		counters.set(pageNo, n);
		autoName.set(root, `$${pageNo}N${n}`);
		return autoName.get(root)!;
	};

	const components: Record<string, JlcNetlistComponent> = {};
	for (const part of parts) {
		const pinInfoMap: NonNullable<JlcNetlistComponent['pinInfoMap']> = {};
		for (const p of part.pins) {
			const net = p.noConnect ? '' : nameOf(p.node);
			const prev = pinInfoMap[p.number];
			if (!prev || (!prev.net && net))
				pinInfoMap[p.number] = { name: p.name, number: p.number, net };
		}
		let key = part.key;
		for (let i = 0; key in components; i++)
			key = `${part.key}_${i}`;
		components[key] = { props: { ...part.props, 'Unique ID': key }, pinInfoMap };
	}
	return { version: '2.0.0', components };
}

function schematicPages(docs: LogDoc[], board?: string): LogDoc[] {
	const pages = docs.filter(d => d.head.docType === 'SCH_PAGE');
	const schematics = docs.filter(d => d.head.docType === 'SCH');
	for (const uuid of schematics.length ? [] : new Set(pages.map(p => String(meta(p)?.schematic ?? ''))))
		schematics.push({ head: { docType: 'SCH', uuid }, records: [] });
	const pagesOf = (sch: LogDoc) => pages
		.filter(d => String(meta(d)?.schematic ?? '') === String(sch.head.uuid ?? ''))
		.sort((a, b) => (meta(a)?.zIndex ?? 0) - (meta(b)?.zIndex ?? 0));
	const componentCount = (sch: LogDoc) => pagesOf(sch).reduce((n, p) => n + p.records.filter(r => r.type === 'COMPONENT').length, 0);
	let sch: LogDoc | undefined;
	board ||= mainBoard(docs);
	if (board) {
		const boardUuid = docs.find(d => d.head.docType === 'BOARD' && meta(d)?.title === board)?.head.uuid;
		sch = schematics.find(d => (boardUuid && meta(d)?.board === boardUuid) || meta(d)?.title === board);
	}
	sch ??= schematics.reduce<LogDoc | undefined>((best, d) => !best || componentCount(d) > componentCount(best) ? d : best, undefined);
	return sch ? pagesOf(sch) : [];
}

export function symbolPins(source: string): Array<{ number: string; name: string }> {
	const pins: Array<{ number: string; name: string }> = [];
	for (const doc of readLog(source)) {
		const attrs = new Map<string, Record<string, string>>();
		for (const r of doc.records) {
			if (r.type === 'ATTR' && typeof r.data.key === 'string')
				attrs.set(r.data.parentId, { ...attrs.get(r.data.parentId), [r.data.key]: String(r.data.value ?? '') });
		}
		for (const r of doc.records) {
			const a = r.type === 'PIN' ? attrs.get(r.id) : undefined;
			if (a?.['Pin Number'])
				pins.push({ number: a['Pin Number'], name: a['Pin Name'] ?? '' });
		}
	}
	return pins;
}

export interface SchematicBlock {
	/** 原理图上写的块名，如“电源”“主控” */
	title: string;
	page: number;
	refs: string[];
}

const dist = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function isTitle(text: string): boolean {
	const t = text.trim();
	return !!t && !/[\n\r]/.test(t) && !/[，。；;：:！？!?]|https?:\/\//.test(t);
}

function unescape(text: string): string {
	return text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

export function schematicBlocks(text: string, board?: string): SchematicBlock[] {
	const blocks: SchematicBlock[] = [];
	const seen = new Map<string, number>();
	schematicPages(readLog(text), board).forEach((page, index) => {
		const wires = new Set(page.records.filter(r => r.type === 'WIRE').map(r => r.id));
		const walls: Segment[] = [];
		for (const r of page.records) {
			const d = r.data;
			if (r.type === 'RECT' && [d.dotX1, d.dotY1, d.dotX2, d.dotY2].every(Number.isFinite)) {
				const c: Array<[number, number]> = [[d.dotX1, d.dotY1], [d.dotX2, d.dotY1], [d.dotX2, d.dotY2], [d.dotX1, d.dotY2]];
				c.forEach((p, i) => walls.push([p, c[(i + 1) % 4]!]));
			}
			else if (r.type === 'POLY' && Array.isArray(d.points)) {
				const pts = (d.points as Array<{ x: number; y: number }>).filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.y)).map(p => [p.x, p.y] as [number, number]);
				for (let i = 1; i < pts.length; i++)
					walls.push([pts[i - 1]!, pts[i]!]);
				if (d.closed && pts.length > 2)
					walls.push([pts.at(-1)!, pts[0]!]);
			}
			else if (r.type === 'LINE' && !wires.has(d.lineGroup) && [d.startX, d.startY, d.endX, d.endY].every(Number.isFinite)) {
				walls.push([[d.startX, d.startY], [d.endX, d.endY]]);
			}
		}
		const sizes = page.records.filter(r => r.type === 'TEXT').map(r => Number(r.data.fontSize)).filter(v => v > 0).sort((a, b) => a - b);
		const typical = sizes[sizes.length >> 1] ?? 0;
		const titles = page.records
			.filter(r => r.type === 'TEXT' && typeof r.data.value === 'string' && isTitle(unescape(r.data.value)) && Number.isFinite(r.data.x) && Number.isFinite(r.data.y))
			.map(r => ({ title: unescape(r.data.value).trim(), at: [r.data.x, r.data.y] as [number, number], size: Number(r.data.fontSize) > 0 ? Number(r.data.fontSize) : typical, refs: new Set<string>() }));
		if (!titles.length)
			return;
		const refOf = new Map<string, string>();
		for (const a of page.records) {
			if (a.type === 'ATTR' && a.data.key === 'Designator' && a.data.value)
				refOf.set(a.data.parentId, String(a.data.value));
		}
		for (const c of page.records) {
			const ref = c.type === 'COMPONENT' ? refOf.get(c.id) : undefined;
			if (!ref || !Number.isFinite(c.data.x) || !Number.isFinite(c.data.y))
				continue;
			const p: [number, number] = [c.data.x, c.data.y];
			const sorted = [...titles].sort((a, b) => dist(p, a.at) - dist(p, b.at));
			const visible = sorted.find(t => !walls.some(w => segmentDistance(t.at, w) >= t.size && crosses([p, t.at], w)));
			visible?.refs.add(ref);
		}
		for (const t of titles.filter(t => t.refs.size)) {
			const n = (seen.get(t.title) ?? 0) + 1;
			seen.set(t.title, n);
			blocks.push({ title: n > 1 ? `${t.title} (${n})` : t.title, page: index + 1, refs: [...t.refs].sort() });
		}
	});
	return blocks;
}

type Segment = [[number, number], [number, number]];

/** 两条线段严格相交（端点碰上不算） */
function crosses(a: Segment, b: Segment): boolean {
	const side = (p: [number, number], q: [number, number], r: [number, number]) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
	return side(a[0], a[1], b[0]) * side(a[0], a[1], b[1]) < 0 && side(b[0], b[1], a[0]) * side(b[0], b[1], a[1]) < 0;
}

function segmentDistance(p: [number, number], [a, b]: Segment): number {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const t = dx || dy ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy))) : 0;
	return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function meta(doc: LogDoc | undefined): Record<string, any> | undefined {
	return doc?.records.find(r => r.type === 'META')?.data;
}

function deviceAttrs(device: LogDoc | undefined): Record<string, string> {
	return meta(device)?.attributes ?? {};
}

const INTERNAL_KEYS = new Set(['SymbolName', 'Symbols', 'Devices', 'Footprints']);

function componentProps(own: Attrs, byUuid: Map<string | undefined, LogDoc>): Record<string, string> {
	const device = byUuid.get(own.Device ?? '');
	const props: Record<string, string> = { ...deviceAttrs(device) };
	for (const [k, v] of Object.entries(own))
		props[k] = v ?? props[k] ?? '';
	for (const k of INTERNAL_KEYS)
		delete props[k];
	const deviceName = meta(device)?.title;
	if (deviceName)
		props.DeviceName = deviceName;
	const footprintName = meta(byUuid.get(props.Footprint))?.title;
	if (footprintName)
		props.FootprintName = footprintName;
	return props;
}

function placePins(symbol: LogDoc, c: LogRecord, pageAttrs: Map<string, Attrs>, at: (x: number, y: number) => string): PlacedPin[] {
	const pins = symbol.records.filter(r => r.type === 'PIN');
	const ownPart = pins.some(p => p.data.partId === c.data.partId);
	const pinAttrs = new Map<string, Attrs>();
	for (const a of symbol.records) {
		if (a.type !== 'ATTR' || !a.data.parentId)
			continue;
		const map = pinAttrs.get(a.data.parentId) ?? {};
		map[a.data.key] = a.data.value ?? null;
		pinAttrs.set(a.data.parentId, map);
	}
	const angle = (-(c.data.rotation ?? 0) * Math.PI) / 180;
	const cos = Math.round(Math.cos(angle) * 1e9) / 1e9;
	const sin = Math.round(Math.sin(angle) * 1e9) / 1e9;
	const placed: PlacedPin[] = [];
	for (const p of pins) {
		if (ownPart && p.data.partId !== c.data.partId)
			continue;
		const lx = p.data.x ?? 0;
		const ly = p.data.y ?? 0;
		let x = lx * cos - ly * sin;
		const y = lx * sin + ly * cos;
		if (c.data.isMirror)
			x = -x;
		const sym = pinAttrs.get(p.id) ?? {};
		const inst = pageAttrs.get(`${c.id}-${p.id}`) ?? {};
		placed.push({
			node: at(c.data.x + x, c.data.y + y),
			number: inst['Pin Number'] ?? sym['Pin Number'] ?? '',
			name: inst['Pin Name'] ?? sym['Pin Name'] ?? '',
			noConnect: (inst.NO_CONNECT ?? sym.NO_CONNECT) === 'yes',
		});
	}
	return placed;
}

function between(x: number, y: number, x1: number, y1: number, x2: number, y2: number): boolean {
	const eps = 1e-6;
	if (Math.abs((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) > eps * Math.max(1, Math.hypot(x2 - x1, y2 - y1)))
		return false;
	return x >= Math.min(x1, x2) - eps && x <= Math.max(x1, x2) + eps && y >= Math.min(y1, y2) - eps && y <= Math.max(y1, y2) + eps;
}

class UnionFind {
	private parent = new Map<string, string>();

	find(a: string): string {
		let root = a;
		while (true) {
			const p = this.parent.get(root);
			if (p === undefined || p === root)
				break;
			root = p;
		}
		let cur = a;
		while (cur !== root) {
			const next = this.parent.get(cur)!;
			this.parent.set(cur, root);
			cur = next;
		}
		return root;
	}

	union(a: string, b: string): void {
		const ra = this.find(a);
		const rb = this.find(b);
		if (ra !== rb)
			this.parent.set(ra, rb);
	}
}
