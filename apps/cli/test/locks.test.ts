import type { LockDeps } from '../src/locks';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_PARKED, Parking } from '../../extension/src/cli-park';
import { CALLER } from '../src/eda/cli-host';
import { acquire, cleanTitle, describeHolder, findOpenSession, lockKeys, release } from '../src/locks';

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'magpie-locks-'));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function deps(pid: number, alive: number[] = [], host = 'pc1'): LockDeps {
	return { dir, pid, host, now: () => 1_000_000, alive: p => alive.includes(p) };
}

describe('锁的键', () => {
	it('窗口按会话 id，工程按路径（Windows 不分大小写）', () => {
		const a = lockKeys({ session: 'abc-1', project: 'C:\\Work\\Board.eprj3' }, 'win32');
		expect(a[0]).toBe('session-abc-1');
		expect(a[1]).toMatch(/^project-[0-9a-f]{16}$/);
		expect(lockKeys({ project: 'c:\\work\\board.eprj3' }, 'win32')).toEqual([a[1]]);
		expect(lockKeys({ session: '../evil' })).toEqual(['session-___evil']);
		expect(lockKeys({})).toEqual([]);
	});
});

describe('拿锁、过期、被占', () => {
	const keys = ['session-s1', 'project-p1'];

	it('空的直接拿到；锁文件记着进程号、主机、目标；放锁只删自己的', () => {
		const got = acquire(keys, '灵鹊测试', deps(100));
		expect(got).toEqual({ status: 'acquired', keys, stale: [] });
		const info = JSON.parse(readFileSync(join(dir, 'session-s1.lock'), 'utf8'));
		expect(info).toEqual({ pid: 100, startedAt: 1_000_000, host: 'pc1', target: '灵鹊测试', key: 'session-s1' });
		release(keys, deps(200));
		expect(readdirSync(dir).sort()).toEqual(['project-p1.lock', 'session-s1.lock']);
		release(keys, deps(100));
		expect(readdirSync(dir)).toEqual([]);
	});

	it('被活着的进程占着：报告是谁，已拿的退回去', () => {
		acquire(['project-p1'], '别的终端', deps(100));
		const got = acquire(keys, '我', deps(200, [100]));
		expect(got).toMatchObject({ status: 'held', by: { pid: 100, target: '别的终端' } });
		expect(existsSync(join(dir, 'session-s1.lock'))).toBe(false);
		expect(describeHolder((got as any).by, 1_000_000 + 5 * 60_000)).toBe('另一个灵鹊（进程 100 · pc1，5 分钟前开始）正在改 别的终端');
	});

	it('持有的进程不在了：静默接管，告诉调用方接管了谁', () => {
		acquire(keys, '崩了的那个', deps(100));
		const got = acquire(keys, '我', deps(200, []));
		expect(got.status).toBe('acquired');
		expect((got as any).stale.map((s: any) => s.pid)).toEqual([100, 100]);
		expect(JSON.parse(readFileSync(join(dir, 'project-p1.lock'), 'utf8')).pid).toBe(200);
	});

	it('自己以前留下的锁（同进程号）直接接着用；坏的锁文件当过期', () => {
		acquire(keys, 'x', deps(100));
		expect(acquire(keys, 'x', deps(100, [100]))).toMatchObject({ status: 'acquired', stale: [] });
		writeFileSync(join(dir, 'session-s2.lock'), '{oops');
		expect(acquire(['session-s2'], 'y', deps(300, [])).status).toBe('acquired');
	});

	it('别的主机的锁查不了进程，当它还在；强制接管', () => {
		acquire(keys, '另一台电脑', deps(100, [], 'pc2'));
		expect(acquire(keys, '我', deps(200, [], 'pc1')).status).toBe('held');
		const forced = acquire(keys, '我', deps(200, [], 'pc1'), true);
		expect(forced.status).toBe('acquired');
		expect(JSON.parse(readFileSync(join(dir, 'session-s1.lock'), 'utf8')).pid).toBe(200);
	});
});

describe('工程已经开着就接上', () => {
	const sessions = [
		{ sessionId: 'old', status: 'closed', path: 'C:\\Work\\Board.eprj3' },
		{ sessionId: 'gui', status: 'alive', path: 'c:\\work\\board.eprj3', title: 'Board' },
		{ sessionId: 'other', status: 'alive', path: 'C:\\Work\\Other.eprj3' },
	];
	it('只认没关的、路径一样的（Windows 不分大小写）', () => {
		expect(findOpenSession(sessions, 'C:\\Work\\Board.eprj3', 'win32')?.sessionId).toBe('gui');
		expect(findOpenSession(sessions, 'C:\\Work\\None.eprj3', 'win32')).toBeUndefined();
		expect(findOpenSession(sessions.slice(0, 1), 'C:\\Work\\Board.eprj3', 'win32')).toBeUndefined();
	});
});

describe('分段取回的大结果按调用方分开', () => {
	it('两个命令行轮流停结果：互不清掉；键带调用方', () => {
		const p = new Parking();
		const a1 = p.park('111-aaa', 'readProject', 'A'.repeat(30));
		const b1 = p.park('222-bbb', 'readProject', 'B'.repeat(30));
		expect(a1).not.toBe(b1);
		expect(a1.startsWith('111-aaa:')).toBe(true);
		expect(p.take(a1, 0, 10)).toBe('A'.repeat(10));
		// A 再停一个：只清 A 自己的旧结果
		const a2 = p.park('111-aaa', 'readNetlist', 'C'.repeat(5));
		expect(() => p.take(a1, 1, 10)).toThrow(/gone/);
		expect(p.take(b1, 1, 10)).toBe('B'.repeat(10));
		expect(p.take(a2, 0, 10)).toBe('CCCCC');
		expect(p.parked.has(a2)).toBe(false);
	});

	it('总数有上限，最老的先丢', () => {
		const p = new Parking();
		for (let i = 0; i < MAX_PARKED + 3; i++)
			p.park(`caller-${i}`, 'm', 'x');
		expect(p.parked.size).toBe(MAX_PARKED);
	});

	it('本进程的调用方标记带进程号和随机数', () => {
		expect(CALLER).toMatch(new RegExp(`^${process.pid}-[a-z0-9]+$`));
	});
});

describe('窗口标题', () => {
	it('去掉嘉立创加在后面的「 | 嘉立创EDA(专业版) - 版本」', () => {
		expect(cleanTitle('灵鹊测试 | 嘉立创EDA(专业版) - V4.1.105')).toBe('灵鹊测试');
		expect(cleanTitle('Board | EasyEDA Pro - V3')).toBe('Board');
		expect(cleanTitle('纯标题')).toBe('纯标题');
		expect(cleanTitle(null)).toBeUndefined();
		expect(cleanTitle(' | 嘉立创EDA')).toBeUndefined();
	});
});
