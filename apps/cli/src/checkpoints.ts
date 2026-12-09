import type { Snapshot } from '@jlc-magpie/model';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { formatQuantity } from '@jlc-magpie/model';

export const KEEP_CHECKPOINTS = 10;
const DESIGN_DIRS = ['sch', 'pcb', 'panel'];

export interface ModelSummary {
	parts: Record<string, { value?: string; lcsc?: string; footprint?: string; x?: number; y?: number; angle?: number; side?: string }>;
	/** 「位号.引脚」→ 网络 */
	pins: Record<string, string>;
	tracks: Record<string, { count: number; length: number }>;
	vias: Record<string, number>;
	pages: string[];
}

export interface CheckpointMeta {
	n: number;
	at: number;
	label: string;
	board: string;
	files: number;
	model?: ModelSummary;
}

export function checkpointsRoot(home = homedir()): string {
	return join(home, '.magpie', 'checkpoints');
}

function copyDir(from: string, to: string): number {
	mkdirSync(to, { recursive: true });
	let n = 0;
	for (const e of readdirSync(from, { withFileTypes: true })) {
		const a = join(from, e.name);
		const b = join(to, e.name);
		if (e.isDirectory()) {
			n += copyDir(a, b);
		}
		else if (e.isFile()) {
			copyFileSync(a, b);
			n++;
		}
	}
	return n;
}

function listFiles(dir: string, prefix = ''): string[] {
	if (!existsSync(dir))
		return [];
	return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? listFiles(join(dir, e.name), join(prefix, e.name)) : e.isFile() ? [join(prefix, e.name)] : []);
}

export function pageNames(projectDir: string): string[] {
	const sch = join(projectDir, 'sch');
	return listFiles(sch).filter(f => f.endsWith('.esch2')).map(f => f.replace(/\.esch2$/, '').replace(/\\/g, '/')).sort();
}

const round = (v: number) => Math.round(v * 1000) / 1000;
const angle = (a: number) => round(((a % 360) + 360) % 360) % 360;

export function summarize(snapshot: Snapshot | undefined, pages: string[] = []): ModelSummary {
	const parts: ModelSummary['parts'] = {};
	const pins: ModelSummary['pins'] = {};
	for (const c of snapshot?.components ?? []) {
		parts[c.ref] = { ...c.value && { value: formatQuantity(c.value) }, ...c.lcsc && { lcsc: c.lcsc }, ...c.footprint && { footprint: c.footprint } };
		for (const p of c.pins) {
			if (p.net)
				pins[`${c.ref}.${p.number}`] = p.net;
		}
	}
	for (const b of snapshot?.board?.components ?? [])
		parts[b.ref] = { ...parts[b.ref], x: round(b.x), y: round(b.y), angle: angle(b.angle), side: b.side };
	const tracks: ModelSummary['tracks'] = {};
	for (const t of snapshot?.board?.tracks ?? []) {
		const k = t.net ?? '(无网络)';
		const e = tracks[k] ??= { count: 0, length: 0 };
		e.count++;
		e.length += Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
	}
	const vias: ModelSummary['vias'] = {};
	for (const v of snapshot?.board?.vias ?? [])
		vias[v.net ?? '(无网络)'] = (vias[v.net ?? '(无网络)'] ?? 0) + 1;
	return { parts, pins, tracks, vias, pages };
}

function list(names: string[], max = 6): string {
	return names.length > max ? `${names.slice(0, max).join('、')} 等 ${names.length} 个` : names.join('、');
}

export function describeDiff(before: ModelSummary, after: ModelSummary): string[] {
	const lines: string[] = [];
	const refsBefore = Object.keys(before.parts);
	const refsAfter = Object.keys(after.parts);
	const added = refsAfter.filter(r => !(r in before.parts));
	const removed = refsBefore.filter(r => !(r in after.parts));
	if (added.length)
		lines.push(`新增器件：${list(added)}`);
	if (removed.length)
		lines.push(`删除器件：${list(removed)}`);
	const moved: string[] = [];
	const rotated: string[] = [];
	const flipped: string[] = [];
	const changed: string[] = [];
	for (const ref of refsAfter.filter(r => r in before.parts)) {
		const a = before.parts[ref]!;
		const b = after.parts[ref]!;
		if (a.x !== undefined && b.x !== undefined && (Math.abs(a.x - b.x!) > 0.01 || Math.abs(a.y! - b.y!) > 0.01))
			moved.push(`${ref} (${a.x.toFixed(1)}, ${a.y!.toFixed(1)}) → (${b.x!.toFixed(1)}, ${b.y!.toFixed(1)})`);
		if (a.angle !== undefined && b.angle !== undefined && Math.abs(a.angle - b.angle) > 0.01)
			rotated.push(`${ref} ${a.angle}° → ${b.angle}°`);
		if (a.side && b.side && a.side !== b.side)
			flipped.push(`${ref} 到${b.side === 'bottom' ? '底层' : '顶层'}`);
		if (a.lcsc !== b.lcsc && (a.lcsc || b.lcsc))
			changed.push(`${ref} 换料 ${a.lcsc ?? '无'} → ${b.lcsc ?? '无'}`);
		else if (a.value !== b.value && (a.value || b.value))
			changed.push(`${ref} ${a.value ?? '无'} → ${b.value ?? '无'}`);
	}
	if (moved.length)
		lines.push(`移动 ${moved.length} 个器件：${list(moved, 4)}`);
	if (rotated.length)
		lines.push(`旋转：${list(rotated, 4)}`);
	if (flipped.length)
		lines.push(`翻面：${list(flipped, 4)}`);
	if (changed.length)
		lines.push(`改了器件：${list(changed, 4)}`);
	// 网络改名：同一组引脚换了名字
	const groups = (pins: Record<string, string>) => {
		const m = new Map<string, string[]>();
		for (const [pin, net] of Object.entries(pins))
			m.set(net, [...m.get(net) ?? [], pin]);
		return m;
	};
	const gb = groups(before.pins);
	const ga = groups(after.pins);
	const renamed: string[] = [];
	for (const [net, pins] of gb) {
		if (ga.has(net))
			continue;
		const key = [...pins].sort().join(',');
		const to = [...ga].find(([n, p]) => !gb.has(n) && [...p].sort().join(',') === key)?.[0];
		if (to)
			renamed.push(`${net} → ${to}`);
	}
	if (renamed.length)
		lines.push(`网络改名：${list(renamed, 4)}`);
	const renamedFrom = new Set(renamed.map(r => r.split(' → ')[0]));
	const rewired = Object.keys({ ...before.pins, ...after.pins }).filter((pin) => {
		const a = before.pins[pin];
		const b = after.pins[pin];
		return a !== b && !(a && renamedFrom.has(a)) && pin.split('.')[0]! in before.parts && pin.split('.')[0]! in after.parts;
	});
	if (rewired.length)
		lines.push(`改了连接：${list(rewired.map(p => `${p} ${before.pins[p] ?? '未连'} → ${after.pins[p] ?? '未连'}`), 4)}`);
	// 走线和过孔
	const sum = (r: Record<string, { count: number }>) => Object.values(r).reduce((s, x) => s + x.count, 0);
	const tb = sum(before.tracks);
	const ta = sum(after.tracks);
	if (tb !== ta) {
		const nets = [...new Set([...Object.keys(before.tracks), ...Object.keys(after.tracks)])]
			.map(n => [n, (after.tracks[n]?.count ?? 0) - (before.tracks[n]?.count ?? 0)] as const)
			.filter(([, d]) => d)
			.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
		lines.push(`走线 ${tb} → ${ta} 段（${list(nets.map(([n, d]) => `${n} ${d > 0 ? '+' : ''}${d}`), 4)}）`);
	}
	const vb = Object.values(before.vias).reduce((s, x) => s + x, 0);
	const va = Object.values(after.vias).reduce((s, x) => s + x, 0);
	if (vb !== va)
		lines.push(`过孔 ${vb} → ${va} 个`);
	// 图页
	const pa = after.pages.filter(p => !before.pages.includes(p));
	const pr = before.pages.filter(p => !after.pages.includes(p));
	if (pa.length === 1 && pr.length === 1 && dirname(pa[0]!) === dirname(pr[0]!)) {
		lines.push(`图页改名：${basename(pr[0]!)} → ${basename(pa[0]!)}`);
	}
	else {
		if (pa.length)
			lines.push(`新增图页：${list(pa.map(p => basename(p)))}`);
		if (pr.length)
			lines.push(`删除图页：${list(pr.map(p => basename(p)))}`);
	}
	return lines;
}

/** 某段对话的检查点目录 */
export function checkpointDir(session: string, root = checkpointsRoot()): string {
	return join(root, session.replace(/[^\w-]/g, '_'));
}

export function listCheckpoints(dir: string): CheckpointMeta[] {
	if (!existsSync(dir))
		return [];
	const out: CheckpointMeta[] = [];
	for (const name of readdirSync(dir)) {
		try {
			out.push(JSON.parse(readFileSync(join(dir, name, 'meta.json'), 'utf8')) as CheckpointMeta);
		}
		catch {}
	}
	return out.sort((a, b) => b.n - a.n);
}

export function createCheckpoint(eprj3: string, dir: string, meta: Omit<CheckpointMeta, 'n' | 'files'>, keep = KEEP_CHECKPOINTS): CheckpointMeta {
	const project = dirname(eprj3);
	const n = (listCheckpoints(dir)[0]?.n ?? 0) + 1;
	const target = join(dir, String(n));
	const files = join(target, 'files');
	mkdirSync(files, { recursive: true });
	copyFileSync(eprj3, join(files, basename(eprj3)));
	let count = 1;
	for (const sub of DESIGN_DIRS) {
		if (existsSync(join(project, sub)))
			count += copyDir(join(project, sub), join(files, sub));
	}
	const full: CheckpointMeta = { ...meta, n, files: count };
	writeFileSync(join(target, 'meta.json'), JSON.stringify(full));
	for (const old of listCheckpoints(dir).slice(keep))
		rmSync(join(dir, String(old.n)), { recursive: true, force: true });
	return full;
}

export function restoreCheckpoint(eprj3: string, dir: string, n: number): { written: number; removed: string[] } {
	const project = dirname(eprj3);
	const files = join(dir, String(n), 'files');
	if (!existsSync(files))
		throw new Error(`没有第 ${n} 个检查点`);
	const removed: string[] = [];
	for (const sub of DESIGN_DIRS) {
		const keep = new Set(listFiles(join(files, sub)));
		for (const f of listFiles(join(project, sub))) {
			if (!keep.has(f)) {
				rmSync(join(project, sub, f), { force: true });
				removed.push(join(sub, f));
			}
		}
	}
	let written = 0;
	for (const e of readdirSync(files, { withFileTypes: true })) {
		if (e.isDirectory()) {
			written += copyDir(join(files, e.name), join(project, e.name));
		}
		else {
			copyFileSync(join(files, e.name), join(project, e.name));
			written++;
		}
	}
	return { written, removed };
}

export function projectMtime(eprj3: string): number {
	const project = dirname(eprj3);
	let latest = statSync(eprj3).mtimeMs;
	for (const sub of DESIGN_DIRS) {
		for (const f of listFiles(join(project, sub)))
			latest = Math.max(latest, statSync(join(project, sub, f)).mtimeMs);
	}
	return latest;
}
