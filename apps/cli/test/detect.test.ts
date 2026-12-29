import type { DetectDeps } from '../src/detect';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autoLceda, chooseLceda, detectEnvironment, findLceda, findProjects, lcedaPlaces, listSessions, openSessions, parseRegistry, verifyLceda } from '../src/detect';

const HELP = '\r\nJLCEDA Pro 4.1.105.0339a6cd\r\n\r\nUsage:\r\n  lceda-pro <command> [options]\r\n';
const SESSIONS = `\r\n${JSON.stringify({ ok: true, value: [
	{ sessionId: 'aaa', status: 'open', origin: 'user', path: 'D:\\work\\board.eprj3', title: 'board' },
	{ sessionId: 'bbb', status: 'closed', origin: 'cli', path: 'D:\\old\\gone.eprj3', title: null },
] })}\n`;

function fakeDeps(options: { platform?: NodeJS.Platform; files?: string[]; dirs?: Record<string, Array<{ name: string; dir: boolean }>>; env?: Record<string, string>; good?: string[]; reg?: string; calls?: string[][] } = {}): DetectDeps {
	const files = new Set((options.files ?? []).map(f => resolve(f).toLowerCase()));
	const good = new Set(options.good ?? []);
	return {
		platform: options.platform ?? 'win32',
		env: options.env ?? {},
		home: resolve('/home/u'),
		cwd: resolve('/work'),
		exists: p => files.has(resolve(p).toLowerCase()) || /^[CD]:\\$/i.test(p),
		list: dir => options.dirs?.[resolve(dir)] ?? [],
		mtime: p => p.includes('new') ? 2000 : 1000,
		run: async (file, args) => {
			options.calls?.push([file, ...args]);
			if (file === 'reg')
				return { status: 0, stdout: options.reg ?? '' };
			if (args[0] === '--help')
				return good.has(file) ? { status: 0, stdout: HELP } : { status: 1, stdout: 'nope' };
			if (args[0] === 'session')
				return { status: 0, stdout: SESSIONS };
			return undefined;
		},
	};
}

describe('找 lceda-pro', () => {
	it('读注册表卸载项', () => {
		const out = parseRegistry([
			'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\lceda-pro_is1',
			'    InstallLocation    REG_SZ    D:\\lceda-pro\\',
			'    DisplayIcon    REG_SZ    "E:\\Apps\\JLCEDA Pro\\lceda-pro.exe",0',
			'    UninstallString    REG_SZ    "F:\\x\\unins000.exe"',
			'    DisplayName    REG_SZ    嘉立创EDA',
		].join('\r\n'));
		expect(out).toEqual([join('D:\\lceda-pro\\', 'lceda-pro.exe'), 'E:\\Apps\\JLCEDA Pro\\lceda-pro.exe', join('F:\\x', 'lceda-pro.exe')]);
	});

	it.runIf(process.platform === 'win32')('按 MAGPIE_LCEDA、PATH、安装目录、注册表的顺序列出', async () => {
		const deps = fakeDeps({
			env: { MAGPIE_LCEDA: 'X:\\env\\lceda-pro.exe', PATH: 'C:\\bin;C:\\tools' },
			files: ['C:\\tools\\lceda-pro.exe', 'D:\\lceda-pro\\lceda-pro.exe', 'C:\\Program Files\\JLCEDA Pro\\lceda-pro.exe'],
			reg: '    InstallLocation    REG_SZ    D:\\lceda-pro\\\r\n',
		});
		const places = await lcedaPlaces(deps);
		expect(places.map(p => [p.source, p.path])).toEqual([
			['env', 'X:\\env\\lceda-pro.exe'],
			['path', 'C:\\tools\\lceda-pro.exe'],
			['dir', 'C:\\Program Files\\JLCEDA Pro\\lceda-pro.exe'],
			['dir', 'D:\\lceda-pro\\lceda-pro.exe'],
			['registry', 'D:\\lceda-pro\\lceda-pro.exe'],
			['registry', 'D:\\lceda-pro\\lceda-pro.exe'],
			['registry', 'D:\\lceda-pro\\lceda-pro.exe'],
		]);
	});

	it.runIf(process.platform === 'win32')('验证要看到 JLCEDA Pro，同一个文件只验一次', async () => {
		const calls: string[][] = [];
		const deps = fakeDeps({ files: ['D:\\lceda-pro\\lceda-pro.exe', 'C:\\lceda-pro\\lceda-pro.exe'], good: ['D:\\lceda-pro\\lceda-pro.exe'], reg: '    InstallLocation    REG_SZ    D:\\LCEDA-PRO\\\r\n', calls });
		const found = await findLceda(deps);
		expect(found).toEqual([
			{ path: 'C:\\lceda-pro\\lceda-pro.exe', source: 'dir', ok: false, error: '不是嘉立创EDA 专业版命令行' },
			{ path: 'D:\\lceda-pro\\lceda-pro.exe', source: 'dir', ok: true, version: '4.1.105.0339a6cd' },
		]);
		expect(calls.filter(c => c[1] === '--help')).toHaveLength(2);
		expect(await autoLceda(deps)).toBe('D:\\lceda-pro\\lceda-pro.exe');
	});

	it('文件不在、跑不起来都给原因', async () => {
		const deps = fakeDeps();
		expect(await verifyLceda('Q:\\none\\lceda-pro.exe', 'manual', deps)).toMatchObject({ ok: false, error: '文件不存在' });
		deps.run = async () => undefined;
		expect(await verifyLceda('lceda-pro', 'path', deps)).toMatchObject({ ok: false, error: '运行失败或超时' });
	});

	it('电脑忙、头一次没等到：再试一次，不说成没装', async () => {
		const waits: number[] = [];
		const deps = fakeDeps();
		deps.run = async (_file, _args, timeout) => {
			waits.push(timeout);
			return waits.length > 1 ? { status: 0, stdout: HELP } : undefined;
		};
		expect(await verifyLceda('lceda-pro', 'path', deps)).toMatchObject({ ok: true, version: '4.1.105.0339a6cd' });
		expect(waits[1]).toBeGreaterThan(waits[0]!);
	});

	it('用哪个：配置 > MAGPIE_LCEDA > 扫到的第一个能用的', () => {
		const found = [{ path: 'a', source: 'dir' as const, ok: false }, { path: 'b', source: 'dir' as const, ok: true }];
		expect(chooseLceda(found, 'cfg', 'env')).toBe('cfg');
		expect(chooseLceda(found, undefined, 'env')).toBe('env');
		expect(chooseLceda(found)).toBe('b');
		expect(chooseLceda([])).toBeUndefined();
	});

	it('mac 在 Applications 里找 app 包', async () => {
		const deps = fakeDeps({ platform: 'darwin', dirs: {
			[resolve('/Applications')]: [{ name: 'JLCEDA Pro.app', dir: true }, { name: 'Other.app', dir: true }],
			[resolve('/Applications/JLCEDA Pro.app/Contents/MacOS')]: [{ name: 'lceda-pro', dir: false }],
		} });
		expect((await lcedaPlaces(deps)).map(p => p.path)).toEqual([join('/Applications', 'JLCEDA Pro.app', 'Contents', 'MacOS', 'lceda-pro')]);
	});
});

describe('会话和工程', () => {
	it('会话列表解析，关掉的不算开着', async () => {
		const sessions = await listSessions('lceda-pro', fakeDeps());
		expect(sessions.map(s => s.sessionId)).toEqual(['aaa', 'bbb']);
		expect(openSessions(sessions).map(s => s.sessionId)).toEqual(['aaa']);
	});

	it('浅找 .eprj3：会话里的在前（存在才算），按修改时间排，跳过 node_modules', () => {
		const docs = resolve('/home/u/Documents');
		const deps = fakeDeps({
			files: ['D:\\work\\board.eprj3', join(docs, 'LCEDA-Pro', 'new.eprj3'), join(docs, 'LCEDA-Pro', 'sub', 'deep.eprj3')],
			dirs: {
				[join(docs, 'LCEDA-Pro')]: [{ name: 'new.eprj3', dir: true }, { name: 'sub', dir: true }, { name: 'node_modules', dir: true }],
				[join(docs, 'LCEDA-Pro', 'sub')]: [{ name: 'deep.eprj3', dir: true }],
				[join(docs, 'LCEDA-Pro', 'node_modules')]: [{ name: 'x.eprj3', dir: true }],
			},
		});
		const projects = findProjects(deps, [{ sessionId: 'a', path: 'D:\\work\\board.eprj3' }, { sessionId: 'b', path: 'D:\\old\\gone.eprj3' }]);
		expect(projects.map(p => p.name)).toEqual(['new', 'board', 'deep']);
		expect(projects.find(p => p.name === 'board')?.fromSession).toBe(true);
	});

	it.runIf(process.platform === 'win32')('一次扫描把三样都带上', async () => {
		const deps = fakeDeps({ files: ['D:\\lceda-pro\\lceda-pro.exe', 'D:\\work\\board.eprj3'], good: ['D:\\lceda-pro\\lceda-pro.exe'] });
		const report = await detectEnvironment({ deps });
		expect(report.chosen).toBe('D:\\lceda-pro\\lceda-pro.exe');
		expect(report.sessions).toHaveLength(2);
		expect(report.projects.map(p => p.name)).toEqual(['board']);
	});
});
