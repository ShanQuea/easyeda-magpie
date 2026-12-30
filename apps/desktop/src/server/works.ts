import type { ChatMessage, DrawnPart, Workspace } from '@jlc-magpie/agent';
import type { BoardView, CheckInfo, GiftChoice, OrderInfo, Step, WorkState, WorkSummary } from '../shared/types';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tightSheet } from './sheet-svg';

export interface WorkRecord {
	version: 1;
	id: string;
	name: string;
	created: number;
	updated: number;
	step: Step;
	reached: Step;
	gift?: GiftChoice;
	project?: string;
	firmware?: string;
	builtFrom?: string;
	partial?: { circuit: string; refs: Array<[string, DrawnPart[]]> };
	built?: { instances: Array<{ id: string; brick: string }>; refs: Array<[string, DrawnPart[]]>; prints: string[]; pins?: Record<string, string>; made?: Workspace['made'] };
	play?: { file: string; title: string; real: boolean; made: number; sample?: boolean; needs?: string };
	before?: { file: string; title: string; real: boolean; made: number };
	board?: BoardView;
	picks?: WorkState['picks'];
	/** 一开始说的那句话 */
	idea?: string;
	/** 灵鹊一共干了多少秒 */
	spent?: number;
	/** 不要把名字印到板子上 */
	noStamp?: boolean;
	/** 嘉立创导出的原理图，一页一个文件 */
	sheets?: Array<{ name: string; file: string; at: number }>;
	kept?: string[];
	check?: CheckInfo;
	order?: OrderInfo;
	undos?: number[];
	/** 刚撤销过，下一句话要告诉 AI */
	undone?: boolean;
	/** 从列表里拿掉了（工程文件还在） */
	hidden?: boolean;
	chat: Array<{ kind: 'user' | 'assistant'; text: string }>;
	history: ChatMessage[];
}

export class WorkShelf {
	readonly root: string;
	readonly folder: string;

	constructor(home = homedir()) {
		this.root = join(home, '.magpie', 'works');
		this.folder = join(home, '灵鹊作品');
	}

	/** 作者名字，所有作品共用一个 */
	get author(): string | undefined {
		try {
			return (JSON.parse(readFileSync(join(this.root, 'author.json'), 'utf8')) as { name?: string }).name || undefined;
		}
		catch {
			return undefined;
		}
	}

	set author(name: string | undefined) {
		mkdirSync(this.root, { recursive: true });
		writeFileSync(join(this.root, 'author.json'), JSON.stringify({ name: name ?? '' }));
	}

	dir(id: string): string {
		if (!/^[\w-]+$/.test(id))
			throw new Error('bad work id');
		return join(this.root, id);
	}

	create(name: string, gift?: GiftChoice, now = Date.now()): WorkRecord {
		const id = `${now.toString(36)}-${randomBytes(3).toString('hex')}`;
		return { version: 1, id, name, created: now, updated: now, step: 'look', reached: 'play', ...gift && { gift }, chat: [], history: [] };
	}

	save(work: WorkRecord): void {
		const dir = this.dir(work.id);
		mkdirSync(dir, { recursive: true });
		work.updated = Date.now();
		// 先写旁边再换名，写一半断电也不会坏
		const path = join(dir, 'work.json');
		writeFileSync(`${path}.tmp`, JSON.stringify(work));
		renameSync(`${path}.tmp`, path);
	}

	load(id: string): WorkRecord | undefined {
		try {
			const work = JSON.parse(readFileSync(join(this.dir(id), 'work.json'), 'utf8')) as WorkRecord;
			return work.version === 1 && work.id === id ? work : undefined;
		}
		catch {
			return undefined;
		}
	}

	list(): WorkSummary[] {
		if (!existsSync(this.root))
			return [];
		return readdirSync(this.root).filter(id => /^[\w-]+$/.test(id)).flatMap((id) => {
			const w = this.load(id);
			return w && !w.hidden ? [{ id, name: w.name, step: w.step, updated: w.updated, real: !!w.play?.real, ...w.project && { project: w.project }, ...w.gift && { gift: w.gift }, ...(w.board?.photo || w.sheets?.length) && { cover: w.updated } }] : [];
		}).sort((a, b) => b.updated - a.updated);
	}

	cover(id: string): { photo?: string; svg?: string } {
		const w = this.load(id);
		if (w?.board?.photo)
			return { photo: w.board.photo };
		const file = w?.sheets?.at(-1)?.file;
		const svg = file && this.readPage(id, file);
		return svg ? { svg: tightSheet(svg) } : {};
	}

	writePage(id: string, name: string, html: string): string {
		const dir = this.dir(id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, name), html);
		return name;
	}

	readPage(id: string, name: string): string | undefined {
		try {
			return readFileSync(join(this.dir(id), name.replace(/[^\w.-]/g, '')), 'utf8');
		}
		catch {
			return undefined;
		}
	}
}
