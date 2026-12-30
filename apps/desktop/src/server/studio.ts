import type { DesignHost, DrcResult, GiftStage, Tool, ToolContext } from '@jlc-magpie/agent';
import type { AppState, CheckInfo, GiftChoice, OrderInfo, PlayInfo, Problem, StageInfo, Step, WorkState } from '../shared/types';
import type { OpenBoard, Opener } from './hosts';
import type { WorkRecord } from './works';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { adjustBoard, brickRefs, buildGift, makeBoard, restoreBrickRefs, runManufacturingCheck, tools, userSupplied, WithImages, Workspace } from '@jlc-magpie/agent';
import { BOARD_COLORS, builtinLibrary, GIFT_EFFECTS, giftDesign, giftProgram, giftTemplate, PRESET_SHAPES } from '@jlc-magpie/bricks';
import { defaultCatalog } from '@jlc-magpie/catalog';
import { checkpointDir, createCheckpoint, KEEP_CHECKPOINTS, listCheckpoints, restoreCheckpoint } from '@jlc-magpie/cli/src/checkpoints';
import { createProject } from '@jlc-magpie/cli/src/eda/new-project';
import { acquire, lockDeps, lockKeys, release } from '@jlc-magpie/cli/src/locks';
import { stripImages } from '@jlc-magpie/cli/src/sessions';
import { VERSION } from '@jlc-magpie/core';
import { renewSimPage } from '@jlc-magpie/sim';
import { qrSvg, sharePage } from '@jlc-magpie/sim/node';
import { STEPS } from '../shared/types';
import { boardView, wordsOn } from './board-data';
import { aiName, Brain, chatState } from './brain';
import { Burning, needsBuild, ToolShed } from './burn';
import { offlineHost, switchHost } from './hosts';
import { drcProblem, plainError, problemOf } from './plain';
import { giftSample } from './samples';
import { blockAt, cleanSheet } from './sheet-svg';
import { changeGift, giftFrom, shortName, understand } from './understand';
import { WorkShelf } from './works';

const STAGE_TITLES: Record<string, string> = {
	open: '请嘉立创EDA 准备一块空板子',
	circuit: '画电路',
	pcb: '把零件拿到板子上',
	place: '想好每个零件放哪',
	trial: '先试着连一遍线，看看放不放得下',
	outline: '切出形状、摆好零件',
	text: '印上字',
	route: '连线、检查有没有碰到一起',
	check: '再看一遍',
	photo: '拍出真实的样子',
};
export function firmwareSoFar(json: string): string | undefined {
	const raw = /"(?:firmware|program|sketch|code)"\s*:\s*"((?:[^"\\]|\\.)*)/s.exec(json)?.[1]?.replace(/\\u[\da-f]{0,3}$/i, '');
	if (!raw)
		return undefined;
	try {
		return JSON.parse(`"${raw}"`) as string;
	}
	catch {
		return undefined;
	}
}

const IDLE_CLOSE = 8 * 60_000;

export interface StudioOptions {
	shelf?: WorkShelf;
	open: Opener;
	/** 状态变了 */
	onChange: () => void;
	brain?: Brain;
	/** 测试里关掉联网查价 */
	online?: boolean;
}

interface Session extends OpenBoard { keys: string[] }

export function swapProgram(html: string, firmware: string, title: string, mask?: string, sample?: object): string {
	return html.replace(/(<script id="board" type="application\/json">)([\s\S]*?)(<\/script>)/, (_, a: string, json: string, z: string) =>
		a + JSON.stringify({ ...JSON.parse(json), ...sample, firmware, title, mask }).replace(/</g, '\\u003c') + z);
}

const MAKEABLE = '工厂做得出来';

const bodyKey = (g: GiftChoice) => JSON.stringify([g.shape, g.image, g.width, g.height, g.leds, g.sound, g.text]);

const builtFile = (id: string, n: number) => join(checkpointDir(id), String(n), 'built.json');

export class Studio {
	readonly shelf: WorkShelf;
	readonly brain: Brain;
	private env: AppState['env'];
	private work?: WorkRecord;
	private session?: Session;
	private host: DesignHost;
	private workspace: Workspace;
	private stages?: StageInfo[];
	private working?: WorkState['working'];
	private failed?: WorkState['failed'];
	private live?: WorkState['live'];
	private draft?: string;
	private waking?: { stopped?: boolean };
	/** 话说完了，还在存盘、重新读板子 */
	private settling?: Promise<void>;
	private share?: WorkState['share'];
	private abort?: AbortController;
	private idle?: ReturnType<typeof setTimeout>;
	private captured?: { html: string; title: string };
	/** 礼物改动的后悔药 */
	private past: GiftChoice[] = [];
	private oneStep?: 'open' | 'taken';
	private wanted = 0;
	private drawing: Promise<void> = Promise.resolve();
	readonly pages = new Map<string, string>();
	/** 界面要指给人看的零件 */
	onPoint?: (refs: string[]) => void;

	constructor(private options: StudioOptions) {
		this.shelf = options.shelf ?? new WorkShelf();
		this.brain = options.brain ?? new Brain();
		this.brain.store.subscribe(() => options.onChange());
		this.env = { eda: 'checking', ai: !!aiName(), aiName: aiName(), folder: this.shelf.folder, version: VERSION };
		this.author = this.shelf.author;
		const offline = offlineHost();
		this.host = switchHost(() => this.session?.host ?? offline, {
			confirm: (lines, o) => this.brain.confirm(lines, o),
			ask: (text, o) => this.brain.ask(text, o),
			showSimulation: async (html, title) => {
				this.captured = { html, title };
				return { shown: true };
			},
			sharePage: async (html, title) => {
				const s = await this.shareHtml(html);
				return { url: s.url, minutes: 120, shown: true, path: title };
			},
			locate: async ({ refs }) => {
				this.onPoint?.(refs);
				return true;
			},
		});
		this.workspace = this.freshWorkspace();
	}

	private freshWorkspace(): Workspace {
		return new Workspace(this.host, {}, this.options.online === false ? undefined : defaultCatalog((url, init) => fetch(url, { method: 'POST', ...init }) as never));
	}

	private get ctx(): ToolContext {
		return { workspace: this.workspace, locale: 'zh', vision: false };
	}

	private changed(): void {
		this.options.onChange();
	}

	setEnv(patch: Partial<AppState['env']>): void {
		this.env = { ...this.env, ...patch };
		this.changed();
	}

	refreshAi(): void {
		const name = aiName();
		this.env = { ...this.env, ai: !!name, aiName: name };
		this.changed();
	}

	state(): AppState {
		const w = this.work;
		return {
			env: this.env,
			works: this.shelf.list(),
			chat: { ...chatState(this.brain.store.get(), this.brain.auto), ...this.waking && { busy: true, doing: '打开工程' }, ...this.settling && { busy: true, doing: '存好' } },
			...w && {
				work: {
					id: w.id,
					name: w.name,
					step: w.step,
					reached: w.reached,
					...w.gift && { gift: w.gift },
					...w.project && { project: w.project },
					...w.play && { play: this.playInfo(w.play) },
					...w.before && { before: this.playInfo(w.before) },
					...w.firmware && { firmware: w.firmware },
					...this.stages && { stages: this.stages },
					...this.working && { working: this.working },
					...this.failed && { failed: this.failed },
					...w.board && { board: w.board },
					...w.picks && { picks: w.picks },
					...w.sheets && { sheets: w.sheets },
					...this.live && { live: this.live },
					...this.draft && { draft: this.draft },
					...this.card(w),
					...w.check && { check: w.check },
					...w.order && { order: w.order },
					...this.share && { share: this.share },
					...this.burning.state && { burn: this.burning.state },
					stale: !!w.gift && !!w.builtFrom && w.builtFrom !== bodyKey(w.gift),
					canUndo: this.past.length > 0 || (this.backTo(w) !== undefined && !this.working && !this.brain.busy && !this.settling),
				},
			},
		};
	}

	private card(w: WorkRecord): Pick<WorkState, 'card'> {
		const milestone = w.play?.real || w.board?.tracks.length ? 'board' : w.sheets?.length ? 'sheet' : undefined;
		if (!milestone || !w.project?.startsWith(this.shelf.folder))
			return {};
		const library = builtinLibrary();
		const ids = w.picks?.map(p => p.brick) ?? (w.gift ? giftDesign({ leds: w.gift.leds, sound: w.gift.sound }).instances.map(i => i.brick) : []);
		const blocks = [...new Set(ids)].flatMap((id) => {
			const b = library.get(id);
			return b ? [{ name: b.name.zh.replace(/（[^）]*）/, ''), what: b.summary.zh }] : [];
		});
		return { card: { milestone, idea: w.idea ?? w.chat.find(c => c.kind === 'user')?.text ?? w.name, blocks, parts: w.board?.parts.length ?? 0, ...w.spent && { seconds: w.spent }, ...this.author && { author: this.author }, stamp: !w.noStamp } };
	}

	private author?: string;

	/** 署名：以后的作品都用这个 */
	sign(name: string, stamp: boolean): void {
		this.author = name.replace(/\s+/g, ' ').trim().slice(0, 16) || undefined;
		this.shelf.author = this.author;
		if (this.work) {
			this.work.noStamp = !stamp;
			this.persist();
		}
		this.changed();
	}

	private show(where: NonNullable<WorkState['live']>['where'], title: string, patch: Partial<NonNullable<WorkState['live']>> = {}): void {
		this.live = { done: 0, total: 0, ...this.live, where, title, why: undefined, ...patch };
		this.changed();
	}

	private glance(): void {
		const w = this.work;
		const s = this.workspace.snapshot;
		if (!w || !s || s === this.seen || !s.board?.components.length)
			return;
		this.seen = s;
		const before = w.board && JSON.stringify([w.board.size, w.board.parts.map(p => p.box), w.board.tracks.length]);
		w.board = boardView(s);
		const after = JSON.stringify([w.board.size, w.board.parts.map(p => p.box), w.board.tracks.length]);
		if (before !== after)
			this.show('flat', w.board.tracks.length ? '把零件连起来' : '摆零件', { focus: undefined });
	}

	private seen?: Workspace['snapshot'];

	private playInfo(p: NonNullable<WorkRecord['play']>): PlayInfo {
		const file = `${this.work!.id}/${p.file}`;
		let key = [...this.pages].find(([, f]) => f === file)?.[0];
		if (!key) {
			key = crypto.randomUUID().replaceAll('-', '');
			this.pages.set(key, file);
		}
		return { url: `/play/${key}`, title: p.title, real: p.real, made: p.made, ...p.sample && { sample: true }, ...p.needs && { needs: p.needs } };
	}

	page(key: string): string | undefined {
		const file = this.pages.get(key);
		if (!file)
			return undefined;
		const [id, name] = file.split('/');
		const html = this.shelf.readPage(id!, name!);
		return html && renewSimPage(html);
	}

	private need(): WorkRecord {
		if (!this.work)
			throw new Error('先选一个作品');
		return this.work;
	}

	private syncKept(w: WorkRecord): void {
		const own = userSupplied(this.workspace);
		w.kept?.forEach(c => own.add(c));
		if (own.size)
			w.kept = [...own];
	}

	private persist(): void {
		if (!this.work)
			return;
		this.syncKept(this.work);
		this.work.chat = this.brain.store.get().items.flatMap(i => (i.kind === 'user' || i.kind === 'assistant' ? [{ kind: i.kind, text: i.text }] : [])).slice(-60);
		this.shelf.save(this.work);
	}

	private reach(step: Step): void {
		const w = this.need();
		w.step = step;
		if (STEPS.indexOf(step) > STEPS.indexOf(w.reached))
			w.reached = step;
	}

	private async leave(): Promise<void> {
		if (this.working)
			throw new Error(`正在${this.working.what}，先等它做完或者停下`);
		if (this.brain.busy)
			this.brain.stop();
		this.persist();
		await this.closeBoard();
		this.work = undefined;
		this.stages = undefined;
		this.failed = undefined;
		this.live = undefined;
		this.draft = undefined;
		this.seen = undefined;
		this.share = undefined;
		this.past = [];
		this.pages.clear();
		this.workspace = this.freshWorkspace();
		this.brain.store.clear();
		this.brain.store.setPlan(undefined);
		this.brain.auto = true;
	}

	async home(): Promise<void> {
		await this.leave();
		this.changed();
	}

	async startGift(template: string, change: Partial<GiftChoice> = {}): Promise<void> {
		await this.leave();
		const gift = changeGift(giftFrom(template), change);
		this.work = this.shelf.create(this.giftName(gift), gift);
		this.persist();
		this.changed();
		await this.render();
	}

	async startFromWords(text: string): Promise<void> {
		if (this.env.ai) {
			await this.leave();
			this.work = { ...this.shelf.create(shortName(text)), idea: text.trim().slice(0, 200) };
			this.persist();
			void this.say(text);
			return;
		}
		const got = understand(text);
		const look = got?.template ?? (got ? /生日/.test(text) ? 'birthday-card' : 'name-plate' : undefined);
		if (got && look) {
			await this.startGift(look, this.sized(giftFrom(look), got.change));
			this.brain.store.push({ kind: 'user', text });
			this.brain.store.push({ kind: 'assistant', text: `先给你做了一个「${giftTemplate(look)!.name.zh}」。点一下板子上的按键能换灯光，哪里想改直接说，或者在旁边调。` });
			this.persist();
			return;
		}
		throw new Error('这句话我还听不懂：没接 AI 的时候只认得爱心、生日、猫猫、星星、云朵、名字牌。可以点下面的样子，或者到设置里接上 AI');
	}

	async makeBrick(text: string, from?: string): Promise<void> {
		this.needAi();
		if (from)
			await this.openWork(from);
		else
			await this.startBrick(`积木：${[...text.trim()].slice(0, 12).join('')}`, text);
		void this.say(from ? `把这块板子里的一段电路存成积木，板子先别动：${text.trim()}` : `帮我做一块积木，只做积木，先不画板子：${text.trim()}`);
	}

	/** 把一块草稿积木查完，查完才能发布 */
	async finishBrick(id: string, name: string): Promise<void> {
		this.needAi();
		await this.startBrick(`检查积木：${name}`, name);
		void this.say(`把我的积木「${name}」（${id}）查完：先核对料号、引脚和手册，再用它画一块最小的测试板。`);
	}

	private needAi(): void {
		if (!this.env.ai)
			throw new Error('这一步要用 AI，先到左下角「AI」里接上一家');
	}

	private async startBrick(name: string, idea: string): Promise<void> {
		await this.leave();
		this.work = { ...this.shelf.create([...name].slice(0, 20).join('')), idea: idea.trim().slice(0, 200) };
		this.persist();
	}

	async openWork(id: string): Promise<void> {
		if (this.work?.id === id)
			return;
		const next = this.shelf.load(id);
		if (!next)
			throw new Error('这个作品读不出来了');
		await this.leave();
		this.work = next;
		if (!next.gift)
			this.brain.auto = !next.project || next.project.startsWith(this.shelf.folder);
		for (const c of next.chat)
			this.brain.store.push({ kind: c.kind, text: c.text });
		this.changed();
		if (!next.play && next.gift)
			await this.render();
	}

	async openProject(path: string): Promise<void> {
		if (!/\.eprj3$/i.test(path) || !existsSync(path))
			throw new Error('要选一个 .eprj3 工程文件');
		const same = this.shelf.list().find(w => w.project === path);
		if (same)
			return this.openWork(same.id);
		await this.leave();
		this.work = { ...this.shelf.create(basename(path).replace(/\.eprj3$/i, '')), project: path, step: 'draw', reached: 'order' };
		this.brain.auto = false;
		this.persist();
		this.changed();
		await this.long('打开工程', async () => {
			await this.openBoard();
			await this.readBoard();
		});
	}

	rename(name: string): void {
		const w = this.need();
		w.name = name.trim().slice(0, 40) || w.name;
		this.persist();
		this.changed();
	}

	/** 只从列表里拿掉，工程文件不动 */
	hide(id: string): void {
		const w = this.shelf.load(id);
		if (w && w.id !== this.work?.id) {
			w.hidden = true;
			this.shelf.save(w);
			this.changed();
		}
	}

	go(step: Step): void {
		const w = this.need();
		if (STEPS.indexOf(step) <= STEPS.indexOf(w.reached)) {
			w.step = step;
			this.failed = undefined;
			this.persist();
			this.changed();
		}
	}

	private giftName(g: GiftChoice): string {
		const t = giftTemplate(g.template);
		return `${t?.name.zh ?? '礼物'} · ${g.text}`;
	}

	private sized(now: GiftChoice, change: Partial<GiftChoice>): Partial<GiftChoice> {
		if (change.width !== -1 && change.width !== -2)
			return change;
		const k = change.width === -1 ? 1.2 : 0.85;
		return { ...change, width: now.width * k, ...now.height && { height: Math.round(now.height * k) } };
	}

	async change(change: Partial<GiftChoice>, remember = true): Promise<void> {
		const w = this.need();
		if (!w.gift)
			throw new Error('这个作品不是礼物模板');
		const next = changeGift(w.gift, this.sized(w.gift, change));
		if (JSON.stringify(next) === JSON.stringify(w.gift))
			return;
		if (remember && this.oneStep !== 'taken')
			this.past = [...this.past, w.gift].slice(-30);
		if (this.oneStep)
			this.oneStep = 'taken';
		const auto = w.name === this.giftName(w.gift);
		w.gift = next;
		if (auto)
			w.name = this.giftName(next);
		this.persist();
		this.changed();
		await this.render();
	}

	async undo(): Promise<void> {
		await this.settling;
		const last = this.past.pop();
		const w = this.need();
		if (!last) {
			const n = this.backTo(w);
			if (n !== undefined && await this.restore(n))
				w.undos = w.undos?.filter(x => x < n);
			this.persist();
			this.changed();
			return;
		}
		w.gift = last;
		w.name = this.giftName(last);
		this.persist();
		this.changed();
		await this.render();
	}

	private backTo(w: WorkRecord): number | undefined {
		return w.project ? [...w.undos ?? []].reverse().find(n => existsSync(join(checkpointDir(w.id), String(n)))) : undefined;
	}

	setPicture(name: string, data: string): Promise<void> {
		const w = this.need();
		const ext = /^data:image\/(png|jpeg);base64,/.exec(data)?.[1];
		if (!ext)
			throw new Error('只认 PNG 和 JPG 图片');
		const bytes = Uint8Array.from(atob(data.slice(data.indexOf(',') + 1)), c => c.charCodeAt(0));
		if (bytes.length > 8 << 20)
			throw new Error('图片太大了，换一张 8MB 以内的');
		const dir = this.shelf.dir(w.id);
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `shape-${Date.now().toString(36)}.${ext === 'png' ? 'png' : 'jpg'}`);
		writeFileSync(file, bytes);
		return this.change({ shape: 'image', image: file });
	}

	private render(): Promise<void> {
		const mine = ++this.wanted;
		this.drawing = this.drawing.then(async () => {
			const w = this.work;
			if (mine !== this.wanted || !w?.gift)
				return;
			const g = w.gift;
			this.failed = undefined;
			try {
				const real = w.play?.real && w.builtFrom === bodyKey(g) ? this.shelf.readPage(w.id, w.play.file) : undefined;
				if (real) {
					const firmware = this.programOf(real, g);
					w.firmware = firmware;
					this.keepPlay(w, swapProgram(real, firmware, this.giftName(g), g.mask), this.giftName(g), true);
				}
				else {
					const out = await this.runTool('design_gift', { template: g.template, text: g.text, effect: g.effect, color: g.color, shape: g.shape, ...g.image && { image: g.image }, width: g.width, ...g.height && { height: g.height }, leds: g.leds, sound: g.sound }, new Workspace(this.host));
					if (mine !== this.wanted || this.work !== w)
						return;
					const page = this.captured;
					if (!page)
						throw new Error(String(out.playPage?.reason ?? '试玩页没做出来'));
					w.firmware = String(out.firmware);
					const sample = bodyKey(g) === bodyKey(giftFrom(g.template)) ? giftSample(g.template) : undefined;
					if (sample)
						w.firmware = this.programOf(swapProgram(page.html, '', '', undefined, sample), g);
					this.keepPlay(w, swapProgram(page.html, w.firmware, page.title, g.mask, sample), page.title, false);
					w.play!.sample = !!sample;
				}
				this.persist();
			}
			catch (error) {
				this.failed = plainError(error);
			}
			this.changed();
		});
		return this.drawing;
	}

	/** 按页面里真板子的接线重新拼程序 */
	private programOf(html: string, g: GiftChoice): string {
		const board = JSON.parse(/<script id="board" type="application\/json">([\s\S]*?)<\/script>/.exec(html)![1]!) as { parts: Array<{ kind: string; id: string; label: string; pin?: number; leds?: unknown[] }> };
		const devices = board.parts.flatMap((p) => {
			const role = p.kind === 'ws2812' ? 'DIN' : p.kind === 'button' ? 'KEY' : p.kind === 'buzzer' ? 'IN' : undefined;
			return role && p.pin !== undefined ? [{ instance: p.id, brick: '', name: { zh: p.label, en: p.label }, model: p.kind, count: p.leds?.length ?? 1, pins: { [role]: p.pin } }] : [];
		});
		devices.sort((a, b) => Number(a.pins.KEY === 9) - Number(b.pins.KEY === 9));
		return giftProgram({ name: this.giftName(g), effect: g.effect, color: g.color, devices: devices as never, locale: 'zh' });
	}

	private keepPlay(w: WorkRecord, html: string, title: string, real: boolean): void {
		if (real && w.play && !w.play.real) {
			const old = this.shelf.readPage(w.id, w.play.file);
			if (old)
				w.before = { ...w.play, file: this.shelf.writePage(w.id, 'before.html', old) };
		}
		const made = Date.now();
		const needs = needsBuild(html);
		w.play = { file: this.shelf.writePage(w.id, real ? 'real.html' : 'play.html', html), title, real, made, ...needs && { needs } };
		// 内容换了就换地址，界面才会重新载入
		for (const [key, file] of this.pages) {
			if (file === `${w.id}/${w.play.file}`)
				this.pages.delete(key);
		}
	}

	private async runTool(name: string, input: Record<string, unknown> = {}, workspace = this.workspace): Promise<any> {
		this.captured = undefined;
		const value = await tools.find(t => t.name === name)!.run({ ...this.ctx, workspace }, input);
		return value instanceof WithImages ? value.result : value;
	}

	private touch(): void {
		clearTimeout(this.idle);
		this.idle = setTimeout(() => {
			if (this.working || this.brain.busy)
				this.touch();
			else
				void this.closeBoard();
		}, IDLE_CLOSE);
		this.idle.unref?.();
	}

	private opening?: Promise<Session>;

	private openBoard(fresh = false): Promise<Session> {
		this.opening ??= this.openNow(fresh).finally(() => {
			this.opening = undefined;
		});
		return this.opening;
	}

	private async openNow(fresh: boolean): Promise<Session> {
		const w = this.need();
		this.touch();
		if (this.session)
			return this.session;
		if (!w.project)
			throw new Error('还没有画成真板子');
		const locks = lockDeps();
		const got = acquire(lockKeys({ project: w.project }), w.name, locks);
		if (got.status !== 'acquired')
			throw new Error('这个工程正被另一个灵鹊用着，先把那边关掉');
		try {
			this.session = { ...await this.options.open(w.project, { fresh }), keys: got.keys };
			this.watch(this.session);
		}
		catch (error) {
			release(got.keys, locks);
			throw error;
		}
		this.workspace.forgetBoard();
		if (w.built && !fresh && !brickRefs(this.workspace).size)
			this.adoptBuilt(w.built);
		return this.session;
	}

	private adoptBuilt(built: NonNullable<WorkRecord['built']>): void {
		restoreBrickRefs(this.workspace, structuredClone(built.refs));
		this.workspace.prints = [...built.prints];
		this.workspace.brickPins = { ...built.pins };
		this.workspace.made = structuredClone(built.made);
	}

	private keepBuilt(instances: unknown): void {
		const w = this.need();
		const list = Array.isArray(instances) ? instances.flatMap((i: { id?: unknown; brick?: unknown }) => (i?.id && i.brick ? [{ id: String(i.id), brick: String(i.brick) }] : [])) : w.built?.instances ?? [];
		if (!w.gift && (brickRefs(this.workspace).size || this.workspace.made))
			w.built = { instances: list, refs: [...brickRefs(this.workspace)], prints: [...this.workspace.prints], pins: { ...this.workspace.brickPins }, ...this.workspace.made && { made: this.workspace.made } };
	}

	async closeBoard(): Promise<void> {
		clearTimeout(this.idle);
		const s = this.session;
		if (!s)
			return;
		this.session = undefined;
		this.workspace.forgetBoard();
		await s.save().catch(() => {});
		await s.close().catch(() => {});
		release(s.keys, lockDeps());
	}

	private async readBoard(): Promise<void> {
		const w = this.need();
		await this.workspace.refresh();
		const refs = brickRefs(this.workspace);
		const design = w.gift ? giftDesign({ leds: w.gift.leds, sound: w.gift.sound }) : w.built;
		const bricks = new Map([...refs].flatMap(([id, parts]) => {
			const brick = design?.instances.find(i => i.id === id)?.brick;
			return brick ? parts.map(p => [p.ref, { brick, key: p.key }] as const) : [];
		}));
		w.board = { ...boardView(this.workspace.snapshot!, bricks), words: wordsOn(this.workspace.made) };
		await this.readSheets();
	}

	private async readSheets(): Promise<void> {
		this.keepSheets(await this.session?.sheets?.().catch(() => undefined));
	}

	private watch(session: Session): void {
		const { host } = session;
		const draw = host.drawBlock?.bind(host);
		if (!draw)
			return;
		let drawing = '';
		session.watch?.((pages) => {
			const w = this.work;
			if (!w || this.session !== session)
				return;
			this.keepSheets(pages);
			const page = w.sheets?.findIndex((_, i) => blockAt(this.sheet(i), drawing)) ?? -1;
			if (page >= 0 && this.live)
				this.live = { ...this.live, focus: { page, box: blockAt(this.sheet(page), drawing)! } };
			this.changed();
		});
		host.drawBlock = async (block) => {
			drawing = block.title;
			const plain = block.title.replace(/^\d+\.\s*/, '');
			const w = this.work;
			const total = w?.picks?.length ?? (w?.gift ? giftDesign({ leds: w.gift.leds, sound: w.gift.sound }).instances.length : 0);
			const done = this.live?.done ?? 0;
			this.show('sheet', plain, { total: Math.max(total, done + 1), why: builtinLibrary().all().find(b => b.name.zh === plain)?.summary.zh });
			const out = await draw(block);
			if (this.live)
				this.live = { ...this.live, done: done + 1 };
			this.changed();
			return out;
		};
	}

	private keepSheets(pages: Array<{ name: string; svg: string }> | undefined): void {
		const w = this.need();
		// 放不下换页时会留下空页，不给人看
		const sheets = pages?.filter(s => s.svg.includes('c_partid="part"'));
		if (!sheets?.length)
			return;
		const at = Date.now();
		w.sheets = sheets.map((sheet, i) => ({ name: sheet.name, file: this.shelf.writePage(w.id, `sheet-${i}.svg`, cleanSheet(sheet.svg)), at }));
		this.changed();
	}

	/** 作品的一页原理图 */
	sheet(index: number): string {
		const w = this.need();
		const file = w.sheets?.[index]?.file;
		const svg = file && this.shelf.readPage(w.id, file);
		if (!svg)
			throw new Error('这一页原理图读不出来了');
		return svg;
	}

	private async long(what: string, run: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
		if (this.working)
			throw new Error(`正在${this.working.what}`);
		this.abort = new AbortController();
		const since = Date.now();
		this.working = { what, since };
		this.live = undefined;
		this.failed = undefined;
		if (this.work)
			this.syncKept(this.work);
		this.changed();
		try {
			await run(this.abort.signal);
			return true;
		}
		catch (error) {
			this.failed = plainError(error);
			this.stages = this.stages?.map(s => (s.state === 'active' ? { ...s, state: 'failed' } : s));
			return false;
		}
		finally {
			this.working = undefined;
			this.live = undefined;
			if (this.work && what === '画成真板子' && !this.brain.busy)
				this.work.spent = Math.round((Date.now() - since) / 1000);
			this.abort = undefined;
			this.touch();
			this.persist();
			this.changed();
		}
	}

	stop(): void {
		this.abort?.abort();
		if (this.waking)
			this.waking.stopped = true;
		this.brain.stop();
	}

	private stage(id: string, state: StageInfo['state'], started: Map<string, number>): void {
		if (state === 'active')
			started.set(id, Date.now());
		const seconds = state === 'done' ? Math.round((Date.now() - (started.get(id) ?? Date.now())) / 1000) : undefined;
		this.stages = this.stages?.map(s => (s.id === id ? { ...s, state, ...seconds !== undefined && { seconds } } : s));
		this.changed();
	}

	/** 画成真板子：从头到尾自己做完 */
	async build(): Promise<boolean> {
		const w = this.need();
		const g = w.gift;
		if (!g)
			throw new Error('这个作品不是礼物模板，跟灵鹊说一声让它来画');
		if (w.builtFrom === bodyKey(g) && w.play?.real) {
			this.reach('draw');
			this.changed();
			return true;
		}
		const started = new Map<string, number>();
		const auto = this.brain.auto;
		this.reach('draw');
		return this.long('画成真板子', async (signal) => {
			this.stages = Object.entries(STAGE_TITLES).filter(([id]) => id !== 'trial' && (id !== 'text' || g.text)).map(([id, title]) => ({ id, title, state: 'wait' }));
			this.stage('open', 'active', started);
			await this.closeBoard();
			this.workspace = this.freshWorkspace();
			const circuit = JSON.stringify([g.leds, g.sound]);
			const resume = w.partial?.circuit === circuit && !!w.project && existsSync(w.project) ? w.partial : undefined;
			if (resume) {
				await this.openBoard();
				restoreBrickRefs(this.workspace, resume.refs);
			}
			else {
				w.partial = undefined;
				w.project = createProject(this.shelf.folder, w.name);
				this.persist();
				await this.openBoard(true);
			}
			this.stage('open', 'done', started);
			this.brain.auto = true;
			try {
				const built = await buildGift({ ...this.ctx }, { shape: g.shape, width: g.width, ...g.height && { height: g.height }, ...g.image && { image: g.image }, leds: g.leds, sound: g.sound, text: g.text }, (s: GiftStage, state) => {
					if (s === 'circuit' && state === 'done')
						w.partial = { circuit, refs: [...brickRefs(this.workspace)] };
					// 印过字、布过线就不能从头接了
					if (s === 'text')
						w.partial = undefined;
					this.persist();
					this.stage(s, state, started);
					if (state === 'done')
						this.glance();
				}, signal);
				w.builtFrom = bodyKey(g);
				this.stage('photo', 'active', started);
				await this.session!.save();
				await this.readBoard();
				await this.realPlay(w);
				await this.session!.save();
				this.stage('photo', 'done', started);
				w.check = await this.findProblems(built.drc);
				w.order = undefined;
				if (built.warnings.length)
					w.check.problems.push(...built.warnings.map((d, i): Problem => ({ id: `build:${i}`, level: 'care', title: d.startsWith('text') ? '字没印上去' : '画板时有一处要留意', detail: d, refs: [] })));
				if (!built.clean)
					this.failed = { title: '板子画好了，但还有几处没通过检查，到「检查」里看看', detail: JSON.stringify(built.drc) };
				if (w.reached === 'draw')
					w.reached = 'check';
			}
			finally {
				this.brain.auto = auto;
			}
		});
	}

	private async realPlay(w: WorkRecord): Promise<void> {
		const g = w.gift!;
		const out = await this.runTool('simulate_board', { ...giftDesign({ leds: g.leds, sound: g.sound }), firmware: w.firmware, title: this.giftName(g) });
		const page = this.captured;
		if (!page)
			throw new Error(out?.reason ?? '3D 没导出来');
		this.keepPlay(w, swapProgram(page.html, w.firmware ?? '', page.title, g.mask), page.title, /"scene":\{/.test(page.html));
	}

	private async findProblems(drc?: DrcResult): Promise<CheckInfo> {
		const { report, snapshot } = await this.workspace.current();
		const problems: Problem[] = [];
		const items: CheckInfo['items'] = [];
		const native = drc ?? await this.host.runDrc?.();
		if (native) {
			problems.push(...(native.categories ?? []).map(c => drcProblem(c.name, c.count, c.samples)));
			items.push({ name: '线都接通、没有碰到一起', ok: native.passed });
		}
		const category = new Map(report.rules.map(r => [r.id, r.category]));
		const kept = userSupplied(this.workspace);
		const settled = new Set(snapshot.components.filter(c => c.lcsc && kept.has(c.lcsc.toUpperCase())).map(c => c.ref));
		problems.push(...report.findings.filter(f => f.ruleId !== 'BOM-004' || !f.refs.length || f.refs.some(r => !settled.has(r))).map(f => problemOf(f, category.get(f.ruleId))));
		const groups: Array<[string, string[]]> = [['供电够用', ['power', 'decoupling', 'derating']], ['零件之间接得对', ['connectivity', 'interface', 'protection']], ['零件买得到', ['bom']], ['摆放合理', ['layout']]];
		for (const [name, cats] of groups) {
			const rules = report.rules.filter(r => cats.includes(r.category));
			const ran = rules.filter(r => r.status === 'ok');
			if (ran.length)
				items.push({ name, ok: !report.findings.some(f => f.severity === 'error' && ran.some(r => r.id === f.ruleId)) });
			else if (rules.length)
				items.push({ name, ok: false, note: '这次没查到' });
		}
		const made = await runManufacturingCheck({ ...this.ctx }, { lifecycle: false }).catch(error => ({ error: (error as Error).message })) as { findings?: Array<{ id: string; severity: string; message: string; refs?: string[]; lcsc?: string[] }>; error?: string };
		if (made.findings) {
			problems.push(...made.findings.map((f): Problem => ({ id: `mfg:${f.id}:${(f.refs ?? []).join()}`, level: f.severity === 'error' ? 'stop' : f.severity === 'warning' ? 'care' : 'tip', title: f.message.length > 70 ? `${f.message.slice(0, 69)}…` : f.message, detail: f.message, refs: f.refs ?? [], ...f.severity === 'error' && f.lcsc?.length && { stock: f.lcsc } })));
			items.push({ name: MAKEABLE, ok: !made.findings.some(f => f.severity === 'error') });
		}
		else {
			items.push({ name: MAKEABLE, ok: false, note: '这次没查到' });
		}
		const rank = { stop: 0, care: 1, tip: 2 };
		return { at: Date.now(), problems: problems.sort((a, b) => rank[a.level] - rank[b.level]), items };
	}

	check(): Promise<boolean> {
		const w = this.need();
		this.reach('check');
		return this.long('检查板子', async () => {
			await this.openBoard();
			await this.readBoard();
			w.check = await this.findProblems();
		});
	}

	keepParts(codes: string[]): void {
		const w = this.need();
		const own = userSupplied(this.workspace);
		codes.forEach(c => own.add(c));
		if (w.check) {
			w.check.problems = w.check.problems.map((p) => {
				if (!p.stock?.every(c => own.has(c)))
					return p;
				const { stock, ...rest } = p;
				return { ...rest, level: 'tip', title: `没货也照用：${stock!.join('、')}，等补货或者自己买来焊` };
			});
			const ok = !w.check.problems.some(p => p.level === 'stop' && p.id.startsWith('mfg:'));
			w.check.items = w.check.items.map(i => (i.name === MAKEABLE && !i.note ? { ...i, ok } : i));
		}
		this.persist();
		this.changed();
	}

	order(): Promise<boolean> {
		const w = this.need();
		return this.long('准备下单文件', async () => {
			if (!w.check) {
				await this.openBoard();
				await this.readBoard();
				w.check = await this.findProblems();
			}
			const must = w.check.problems.filter(p => p.level === 'stop');
			if (must.length) {
				this.reach('check');
				throw new Error(must.every(p => p.stock) ? '有零件没货，先定下来照用还是换一颗' : `还有 ${must.filter(p => !p.stock).length} 处必须改，改好再出下单文件`);
			}
			this.reach('order');
			await this.openBoard();
			const auto = this.brain.auto;
			this.brain.auto = true;
			const folder = join(dirname(w.project!), '下单文件');
			try {
				const out = await this.runTool('export_manufacturing', { folder });
				const what = (name: string) => /\.zip$/i.test(name) ? '板子本身：上传到嘉立创下单页的第一个文件' : /BOM/i.test(name) ? '零件清单：贴片时上传' : '零件位置：贴片时上传';
				const files: OrderInfo['files'] = (out.saved as Array<{ name: string; size: number }>).map(f => ({ name: f.name, what: what(f.name), size: f.size }));
				if (w.firmware) {
					writeFileSync(join(folder, 'main.py'), w.firmware);
					files.push({ name: 'main.py', what: '程序：板子到手后放进去', size: statSync(join(folder, 'main.py')).size });
				}
				w.order = { at: Date.now(), folder, files };
			}
			finally {
				this.brain.auto = auto;
			}
		});
	}

	private async shareHtml(html: string): Promise<{ url: string }> {
		const s = await sharePage(html);
		this.share = { url: s.url, qr: qrSvg(s.url), until: Date.now() + s.minutes * 60_000 };
		this.changed();
		return s;
	}

	async sharePlay(): Promise<void> {
		const w = this.need();
		const html = w.play && this.shelf.readPage(w.id, w.play.file);
		if (!html)
			throw new Error('还没有能玩的样子');
		await this.shareHtml(renewSimPage(html));
	}

	readonly tools = new ToolShed(() => this.host);

	async buildPlay(): Promise<void> {
		const w = this.need();
		const { play } = w;
		const html = play && this.shelf.readPage(w.id, play.file);
		if (!html)
			throw new Error('还没有能玩的样子');
		const out = await this.tools.build(html);
		if (this.work !== w || w.play !== play)
			return;
		if ('error' in out) {
			if (!this.env.ai || this.brain.busy)
				throw new Error(`程序没编过：${out.error}`);
			return void this.say(`扩展装好了，但是程序没编过，改好再试玩：\n${out.error.slice(0, 1500)}`);
		}
		this.keepPlay(w, out.html, play.title, play.real);
		this.persist();
		this.changed();
	}

	readonly burning = new Burning(() => this.host, () => {
		const { work: w } = this;
		return w?.play ? this.shelf.readPage(w.id, w.play.file) : undefined;
	}, () => this.changed());

	hideShare(): void {
		this.share = undefined;
		this.changed();
	}

	setAuto(auto: boolean): void {
		this.brain.auto = auto;
		this.changed();
	}

	async say(text: string): Promise<void> {
		const words = text.trim();
		if (!words)
			return;
		await this.settling;
		const w = this.need();
		this.syncKept(w);
		const { store } = this.brain;
		if (this.brain.busy || this.waking) {
			// 正忙：插进当前这一轮
			store.inbox.push(words);
			return;
		}
		if (this.working)
			throw new Error(`正在${this.working.what}，做完再说`);
		store.push({ kind: 'user', text: words });
		this.failed = undefined;
		const since = Date.now();
		if (!this.env.ai) {
			await this.sayWithoutAi(w, words);
			this.persist();
			return;
		}
		try {
			let saved = false;
			const own = this.ownTools(async () => {
				if (saved || !this.session || !w.project)
					return;
				saved = true;
				await this.session.save();
				const { n } = createCheckpoint(w.project, checkpointDir(w.id), { at: Date.now(), label: words.slice(0, 40), board: this.session.board });
				if (w.built)
					writeFileSync(builtFile(w.id, n), JSON.stringify(w.built));
				if (w.board?.tracks.length)
					w.undos = [...w.undos ?? [], n].slice(-KEEP_CHECKPOINTS);
			});
			if (w.project && !w.gift) {
				const waking: { stopped?: boolean } = {};
				if (!this.session) {
					this.waking = waking;
					this.changed();
				}
				await this.openBoard().finally(() => (this.waking = undefined));
				if (waking.stopped)
					throw new Error('stopped');
			}
			this.oneStep = 'open';
			const { wrote } = await this.brain.turn({ text: words, workspace: this.workspace, history: w.history, own, project: w.project, situation: this.situation(w), onToolInput: (tool, json) => {
				const draft = tool === 'simulate_board' ? firmwareSoFar(json) : undefined;
				if (draft && draft !== this.draft) {
					this.draft = draft;
					this.show('code', '写程序', { why: '让屏幕、按键、灯照你说的动起来' });
				}
			} });
			const page = this.captured;
			if (page && !w.gift) {
				this.keepPlay(w, page.html, page.title, /"scene":\{/.test(page.html));
				const code = /<script id="board" type="application\/json">([\s\S]*?)<\/script>/.exec(page.html)?.[1];
				w.firmware = (code && (JSON.parse(code) as { firmware?: string }).firmware) || w.firmware;
				this.captured = undefined;
			}
			if (this.session && (wrote || !w.board)) {
				await this.settle(this.session);
				w.check = undefined;
				w.order = undefined;
				w.reached = 'check';
				if (w.step === 'order')
					w.step = 'check';
			}
		}
		catch (error) {
			console.error(error instanceof Error ? error.message : error);
			const said = plainError(error);
			if (this.session && this.brain.wrote) {
				await this.settle(this.session).catch(() => {});
				w.check = undefined;
				w.order = undefined;
			}
			store.note(said.title === '这一步没做成' ? `出错了：${said.detail.slice(0, 200)}` : said.title, 'error');
		}
		finally {
			w.spent = (w.spent ?? 0) + Math.round((Date.now() - since) / 1000);
			this.oneStep = undefined;
			this.live = undefined;
			this.draft = undefined;
			w.undone = undefined;
			w.history = stripImages(w.history);
			this.persist();
			this.changed();
		}
	}

	private async settle(session: Session): Promise<void> {
		const work = session.save().then(() => this.readBoard());
		this.settling = work.catch(() => {});
		this.changed();
		try {
			await work;
		}
		finally {
			this.settling = undefined;
		}
	}

	private async sayWithoutAi(w: WorkRecord, words: string): Promise<void> {
		const { store } = this.brain;
		const got = understand(words);
		if (/画成|做成|变成|真板子|真的板子/.test(words) && w.gift) {
			store.push({ kind: 'assistant', text: '好，开始画真板子，做好了叫你。' });
			void this.build();
		}
		else if (got && w.gift) {
			const base = got.template && got.template !== w.gift.template ? giftFrom(got.template) : undefined;
			await this.change(base ? changeGift(base, this.sized(base, got.change)) : got.change);
			store.push({ kind: 'assistant', text: '改好了，看看右边。' });
		}
		else {
			store.push({ kind: 'assistant', text: '这句我没听懂。现在没接 AI，我只认得样子（爱心、猫猫、星星……）、颜色、灯光、「写上 XX」、大一点小一点。想随便聊着改，到设置里接上 AI。' });
		}
	}

	private situation(w: WorkRecord): string {
		const g = w.gift;
		return [
			'[现在的情况]',
			g ? `作品：礼物「${this.giftName(g)}」，形状 ${g.shape}，宽 ${g.width}mm，${g.leds} 颗灯，灯光 ${GIFT_EFFECTS[g.effect].zh}，颜色 rgb(${g.color.join(',')})，${g.sound ? '会唱生日歌' : '没有声音'}。` : '作品：不是礼物模板。',
			w.play?.real ? '真板子已经画好。' : w.project ? '有板子工程。' : '还没画真板子，右边是示意图。',
			this.env.eda === 'missing' ? '这台电脑没装嘉立创EDA 专业版：能挑积木、能试玩，画不了板。' : '',
			this.author && !w.noStamp && w.project ? `作者想把名字印在板子上：「${this.author}」。画板子、连好线以后，用 add_silkscreen_image 在没有零件和焊盘的空地方印一行「${this.author}」，已经印过就不用再印。` : '',
			w.undone ? '用户刚点了撤销：板子已经退回到上一次改动之前，前面说改好的都不算数了，动手前先重新读一遍。' : '',
			w.check ? `上次检查：必须改的 ${w.check.problems.filter(p => p.level === 'stop').length} 处。` : '',
		].filter(Boolean).join('\n');
	}

	private keepPicks(instances: unknown): void {
		if (!Array.isArray(instances))
			return;
		const library = builtinLibrary();
		const picks = instances.flatMap((i: { brick?: unknown; count?: unknown }) => {
			const brick = library.get(String(i?.brick));
			return brick ? [{ brick: brick.id, name: brick.name.zh, ...Number(i.count) > 1 && { count: Number(i.count) } }] : [];
		});
		if (picks.length) {
			this.need().picks = picks;
			this.changed();
		}
	}

	private ownTools(checkpoint: () => Promise<void>): Tool[] {
		const text = (d: string) => ({ type: 'string', description: d });
		const guarded = tools.filter(t => t.write && !['run_drc', 'play_on_phone'].includes(t.name)).map((t): Tool => ({ ...t, run: async (ctx, input) => {
			await checkpoint();
			const out = await t.run(ctx, input);
			this.glance();
			return out;
		} }));
		let starting: Promise<{ ready: boolean; note?: string; reason?: string }> | undefined;
		const startNow = async (ctx: ToolContext, name: string): Promise<{ ready: boolean; note?: string; reason?: string }> => {
			const w = this.need();
			if (w.project && this.session)
				return { ready: true, note: 'The project is already open' };
			if (this.env.eda === 'missing')
				return { ready: false, reason: 'EasyEDA Pro is not installed on this computer, so nothing can be drawn. Tell the user which bricks you chose and that installing it (free) is the next step.' };
			if (!w.project) {
				w.name = name.slice(0, 40) || w.name;
				w.project = createProject(this.shelf.folder, w.name);
			}
			this.show('sheet', '铺开一张新图纸', { why: '正在后台打开嘉立创，大约半分钟' });
			// 画过的工程是接着改，不是新开
			await this.openBoard(!w.built).finally(() => (this.live = undefined)); // 开好了就收，别一直挂着「正在打开」
			ctx.workspace.forgetBoard();
			this.reach('draw');
			this.persist();
			this.changed();
			return { ready: true };
		};
		const startProject = (ctx: ToolContext, name: string) => starting ??= startNow(ctx, name).finally(() => {
			starting = undefined;
		});
		const brickTools = ['find_bricks', 'get_brick', 'plan_bricks', 'draw_bricks'].map((name): Tool => {
			const tool = guarded.find(t => t.name === name) ?? tools.find(t => t.name === name)!;
			return { ...tool, group: 'core', run: async (ctx, input) => {
				if (name === 'draw_bricks' && !this.session) {
					const ready = await startProject(ctx, this.need().name);
					if (!ready.ready)
						return { applied: false, reason: ready.reason };
				}
				const out = await tool.run(ctx, input);
				if (name === 'plan_bricks' || name === 'draw_bricks')
					this.keepPicks(input.instances);
				if (name === 'draw_bricks' && (out as { applied?: boolean }).applied) {
					this.keepBuilt(input.instances);
					await this.session?.save();
					await this.readSheets();
				}
				return out;
			} };
		});
		for (const name of ['search_parts', 'get_component_guidance', 'new_brick', 'check_brick', 'verify_bricks']) {
			const tool = tools.find(t => t.name === name)!;
			brickTools.push({ ...tool, group: 'core', run: async (ctx, input) => {
				const ready = await startProject(ctx, this.need().name);
				return ready.ready ? tool.run(ctx, input) : { ok: false, reason: ready.reason };
			} });
		}
		const boardTool = tools.find(t => t.name === 'make_board')!;
		const ORDER = ['circuit', 'pcb', 'place', 'trial', 'outline', 'text', 'route', 'check'];
		const makeBoardHere: Tool = { ...boardTool, group: 'core', run: async (ctx, input) => {
			const ready = await startProject(ctx, this.need().name);
			if (!ready.ready)
				return { built: false, reason: ready.reason };
			await checkpoint();
			this.keepPicks(input.instances);
			const out = await makeBoard(ctx, input, (stage, state) => {
				const at = ORDER.indexOf(stage);
				if (state === 'active')
					this.show(stage === 'circuit' ? 'sheet' : 'flat', STAGE_TITLES[stage]!, { done: at, total: ORDER.length, focus: undefined });
				else
					this.glance();
				if (stage === 'circuit' && state === 'done')
					this.keepBuilt(input.instances);
			});
			this.keepBuilt(input.instances);
			await this.session?.save();
			this.persist();
			return out;
		} };
		const adjustHere: Tool = { ...tools.find(t => t.name === 'adjust_board')!, group: 'core', run: async (ctx, input) => {
			if (!this.need().built)
				return { applied: false, reason: 'There is no board yet; call make_board first' };
			const ready = await startProject(ctx, this.need().name);
			if (!ready.ready)
				return { applied: false, reason: ready.reason };
			await checkpoint();
			this.show('flat', '试着挪几个零件', { focus: undefined });
			const out = await adjustBoard(ctx, input, (stage, state) => {
				const at = ORDER.indexOf(stage);
				if (state === 'active')
					this.show('flat', STAGE_TITLES[stage]!, { done: at, total: ORDER.length, focus: undefined });
				else
					this.glance();
			});
			this.keepBuilt(this.work?.built?.instances);
			await this.session?.save();
			this.persist();
			return out;
		} };
		brickTools.push(makeBoardHere, adjustHere);
		return [
			...brickTools,
			{
				name: 'change_gift',
				group: 'core',
				description: 'Change the light-up gift shown on the right: look, words, light, colour, size, number of lights, song. Only pass what changes. The picture updates at once. Works only for gift works.',
				input: { type: 'object', properties: { template: { type: 'string', enum: ['heart-lamp', 'birthday-card', 'cat-lamp', 'star-night-light', 'cloud-lamp', 'name-plate'] }, text: text('Words printed on the board, at most 16 characters'), effect: { type: 'string', enum: Object.keys(GIFT_EFFECTS) }, color: { type: 'array', items: { type: 'number' }, description: '[r, g, b]' }, shape: { type: 'string', enum: PRESET_SHAPES }, width: { type: 'number', description: 'mm, 50 to 120' }, leds: { type: 'number', description: '4 to 16' }, sound: { type: 'boolean' }, mask: { type: 'string', enum: [...BOARD_COLORS], description: 'Colour of the board itself. It is chosen on the order page, so changing it never needs a new board drawing' } } },
				run: async (_ctx, input) => {
					const w = this.need();
					const { template, ...rest } = input as { template?: string } & Partial<GiftChoice>;
					if (!w.gift)
						w.gift = giftFrom(template ?? 'heart-lamp');
					await this.change(template && template !== w.gift.template ? changeGift(giftFrom(template), rest) : rest);
					if (!w.play)
						await this.render();
					if (this.failed)
						return { changed: false, reason: this.failed.detail };
					return { changed: true, now: w.gift, ...w.builtFrom && w.builtFrom !== bodyKey(w.gift) && { note: 'The real board was drawn from the older version; build_board draws a new one' } };
				},
			},
			{
				name: 'build_board',
				group: 'core',
				write: true,
				description: 'Draw the current gift as a real board in EasyEDA from start to finish: circuit, parts, shape, words, wiring, checks, and the real 3D picture. Takes several minutes; the window shows the progress. Call it only when the user wants the real board.',
				input: { type: 'object', properties: {} },
				run: async () => {
					const ok = await this.build();
					const w = this.need();
					return ok ? { built: true, mustFix: w.check?.problems.filter(p => p.level === 'stop').map(p => p.title) ?? [] } : { built: false, reason: this.failed?.title, detail: this.failed?.detail };
				},
			},
			{
				name: 'start_project',
				group: 'core',
				write: true,
				description: 'Create an empty board project for something that is not a gift template, and open it. After this the drawing tools (draw_bricks, update_pcb, ...) work on it.',
				input: { type: 'object', properties: { name: text('Short name of the thing, in the user\'s language') }, required: ['name'] },
				run: (ctx, input) => startProject(ctx, String(input.name)),
			},
			{
				name: 'show_on_board',
				group: 'core',
				description: 'Highlight parts on the board picture so the user sees where they are.',
				input: { type: 'object', properties: { refs: { type: 'array', items: { type: 'string' } } }, required: ['refs'] },
				run: async (_ctx, input) => {
					this.onPoint?.((input.refs as unknown[]).map(String));
					return { shown: true };
				},
			},
			...guarded.filter(t => !brickTools.some(b => b.name === t.name)),
		];
	}

	versions(): Array<{ n: number; at: number; label: string }> {
		return this.work?.project ? listCheckpoints(checkpointDir(this.work.id)).map(c => ({ n: c.n, at: c.at, label: c.label })) : [];
	}

	async restore(n: number): Promise<boolean> {
		const w = this.need();
		if (!w.project || this.brain.busy)
			throw new Error('现在还不能撤回');
		const project = w.project;
		return this.long('撤回到之前的样子', async () => {
			await this.closeBoard();
			createCheckpoint(project, checkpointDir(w.id), { at: Date.now(), label: '撤回之前', board: '' });
			restoreCheckpoint(project, checkpointDir(w.id), n);
			const file = builtFile(w.id, n);
			if (existsSync(file)) {
				const built = JSON.parse(readFileSync(file, 'utf8')) as NonNullable<WorkRecord['built']>;
				w.built = built;
				this.adoptBuilt(built);
			}
			w.undone = true;
			await this.openBoard();
			await this.readBoard();
			w.check = undefined;
			w.order = undefined;
		});
	}

	async shutdown(): Promise<void> {
		this.stop();
		this.persist();
		await this.closeBoard();
	}
}
