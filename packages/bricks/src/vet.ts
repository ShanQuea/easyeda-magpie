import type { Brick, BrickStatus } from './types';

export function brickCore(brick: Brick): unknown {
	const { parts, ports, count, place, layout, amps } = brick;
	return { id: brick.id, parts: parts.map(({ role: _role, ...part }) => part), ports, count, place, layout, amps };
}

function canonical(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map(canonical).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/** 积木电路的指纹 */
export async function brickHash(brick: Brick): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(brickCore(brick)))));
	return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

export type VetGate = 'structure' | 'parts' | 'manual' | 'board';

/** 机器查出来的一条证据 */
export interface MachineProof {
	kind: 'machine';
	hash: string;
	gate: VetGate;
	ok: boolean;
	/** 没过的原因、过了的要点 */
	notes: string[];
	at: string;
}

export interface BuildReport {
	kind: 'build';
	hash: string;
	/** 谁做的：匿名公钥的指纹，不是名字 */
	maker: string;
	works: boolean;
	receipt?: string;
	photo?: string;
	note?: string;
	at: string;
	/** 维护的人看过、认了 */
	approved?: boolean;
}

export type Proof = MachineProof | BuildReport;

export interface BrickStanding {
	level: BrickStatus;
	/** 有人报做不成、还没解决：先别用 */
	withdrawn: boolean;
	/** 认过的实板数（不同的人） */
	builds: number;
	/** 说不行的人数 */
	failures: number;
	/** 离下一级还差什么 */
	next: string[];
}

const GATES: Array<[VetGate, string]> = [
	['structure', '结构检查'],
	['parts', '料号和引脚要和器件库对上'],
	['manual', '每个电源口、I2C 地址要有手册原文'],
	['board', '自动画一块测试板并通过检查'],
];

/** 要几个不同的人做成了，才算实板验证 */
export const BUILDS_NEEDED = 2;

export function standingOf(hash: string, proofs: Proof[], author?: string): BrickStanding {
	const mine = proofs.filter(p => p.hash === hash);
	const latest = new Map<VetGate, MachineProof>();
	for (const p of mine) {
		if (p.kind === 'machine' && (!latest.has(p.gate) || latest.get(p.gate)!.at <= p.at))
			latest.set(p.gate, p);
	}
	const missing = GATES.filter(([gate]) => !latest.get(gate)?.ok).map(([, name]) => name);
	// 一个人只算一次，以最后一次为准
	const byMaker = new Map<string, BuildReport>();
	for (const p of mine) {
		if (p.kind === 'build' && (!byMaker.has(p.maker) || byMaker.get(p.maker)!.at <= p.at))
			byMaker.set(p.maker, p);
	}
	const reports = [...byMaker.values()];
	const good = reports.filter(p => p.works && p.approved && !!p.receipt);
	const others = good.filter(p => p.maker !== author).length;
	const builds = good.length;
	const failures = reports.filter(p => !p.works && p.approved !== false).length;
	const withdrawn = failures > 0 && failures >= builds;
	const machine = !missing.length;
	const proven = machine && builds >= BUILDS_NEEDED && others >= 1;
	const next = [
		...missing,
		...machine && !proven ? [`还要 ${Math.max(BUILDS_NEEDED - builds, others ? 0 : 1)} 个人打样做成并通过自检`] : [],
		...withdrawn ? ['有人报告做出来不能用，先查清原因'] : [],
	];
	return { level: withdrawn ? 'draft' : proven ? 'board-verified' : machine ? 'community' : 'draft', withdrawn, builds, failures, next };
}
