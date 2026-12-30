import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointDir, createCheckpoint } from '@jlc-magpie/cli/src/checkpoints';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Studio } from '../src/server/studio';
import { WorkShelf } from '../src/server/works';

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'magpie-undo-'));
	vi.stubEnv('HOME', home);
	vi.stubEnv('USERPROFILE', home);
	if (homedir() !== home)
		throw new Error('测试不能碰真的用户目录');
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(home, { recursive: true, force: true });
});

describe('真板子上点撤销', () => {
	it('退回上一句话动手之前：文件和积木记录一起换，AI 也知道', async () => {
		const studio = new Studio({ shelf: new WorkShelf(home), onChange: () => {}, open: async () => {
			throw new Error('the editor must not open in this test');
		} } as never) as any;
		const project = join(home, '旋钮', '旋钮.eprj3');
		const page = join(home, '旋钮', 'sch', 'S1', 'P1.esch2');
		mkdirSync(join(home, '旋钮', 'sch', 'S1'), { recursive: true });
		writeFileSync(project, '{}');
		writeFileSync(page, '改之前');
		const built = (title: string) => ({ instances: [], refs: [], prints: [title], pins: {}, made: { spec: { title }, layout: {} } });
		studio.work = { version: 1, id: 'undo-1', name: '旋钮', created: 1, updated: 1, step: 'draw', reached: 'draw', project, chat: [], history: [], built: built('旧') };
		expect(studio.state().work.canUndo).toBe(false);
		const { n } = createCheckpoint(project, checkpointDir('undo-1'), { at: 1, label: '改字', board: 'PCB1' });
		writeFileSync(join(checkpointDir('undo-1'), String(n), 'built.json'), JSON.stringify(built('旧')));
		studio.work.undos = [n];
		studio.work.built = built('新');
		writeFileSync(page, '改之后');
		expect(studio.state().work.canUndo).toBe(true);
		vi.spyOn(studio, 'openBoard').mockResolvedValue({});
		vi.spyOn(studio, 'readBoard').mockResolvedValue(undefined);
		await studio.undo();
		expect(readFileSync(page, 'utf8')).toBe('改之前');
		expect(studio.work.built.made.spec.title).toBe('旧');
		expect(studio.workspace.prints).toEqual(['旧']);
		expect(studio.situation(studio.work)).toContain('撤销');
		expect(studio.state().work.canUndo).toBe(false);
		expect(existsSync(checkpointDir('undo-1'))).toBe(true);
	});
});
