import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export function safeName(name: string): string {
	// eslint-disable-next-line no-control-regex
	const clean = name.replace(/[\\/:*?"<>|\u0000-\u001F]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
	return [...clean].slice(0, 40).join('').trim() || '灵鹊作品';
}

/** 同名的已经有了就加编号，绝不覆盖 */
export function freeFolder(root: string, name: string): string {
	const base = safeName(name);
	for (let i = 1; ; i++) {
		const folder = join(root, i === 1 ? base : `${base} ${i}`);
		if (!existsSync(folder))
			return folder;
	}
}

/** 建好返回 .eprj3 的路径 */
export function createProject(root: string, name: string, now = new Date()): string {
	const folder = freeFolder(resolve(root), name);
	const title = basename(folder);
	const user = randomBytes(16).toString('hex');
	const stamp = now.toISOString().slice(0, 19).replace('T', ' ');
	mkdirSync(folder, { recursive: true });
	const path = join(folder, `${title}.eprj3`);
	writeFileSync(path, JSON.stringify({
		name: title,
		owner_uuid: user,
		creator_uuid: user,
		created_at: stamp,
		updated_at: stamp,
		modifier_uuid: user,
		content: '',
		archive: false,
		cbb_project: 0,
		thumb: '',
		ticket: 1,
		g_ticket: 1,
		boards: [],
		block_symbol_attrs_groups: {},
		default_sheet: '',
		branch_uuid: '',
		pcb_count: 0,
		format: 'folder',
		profile: { boards: {}, schematics: {}, sheets: {}, pcbs: {}, panels: {}, blockSymbols: {}, owner: {}, simSchematics: {}, simulations: {} },
		config: { defaultSheet: '', settings: {} },
	}, null, 2), { flag: 'wx' });
	return path;
}
