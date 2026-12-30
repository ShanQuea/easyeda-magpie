import type { Proof } from '@jlc-magpie/bricks';
import type { Community } from '@jlc-magpie/bricks/community';
import type { LayoutOptions, LayoutPlan, MagpieConfig } from '@jlc-magpie/core';
import type { PartClass, Snapshot } from '@jlc-magpie/model';
import type { RouteOutput, RouteTask } from '@jlc-magpie/router/post';
import type { PlayJob, PlayResult } from '@jlc-magpie/sim';
import type { LiveParts } from '@jlc-magpie/source';
import type { DatasheetDocument, GuidanceSummary } from './documents';

export interface RouteOptions { timeout?: number; beside?: boolean; signal?: AbortSignal }

export interface DatasheetExtractOptions {
	indexOnly?: boolean;
	pages?: number[];
	figurePages?: number[];
	fullText?: boolean;
}

export function isConnectionError(name: string): boolean {
	return /unconnected|connectivity|connection\s*(?:line\s*)?error|未连接|连通性|连接[线性]?错误/i.test(name);
}

export interface DrcResult {
	passed: boolean;
	total: number;
	reload?: { status: 'completed' | 'failed'; before: number; message?: string };
	categories: Array<{ name: string; count: number; samples: string[]; nets?: Record<string, number>; objectIds?: string[]; spots?: Array<{ ids: string[]; x?: number; y?: number }> }>;
}

export type CopperLayerCount = 2 | 4 | 6 | 8 | 10 | 12 | 14 | 16 | 18 | 20 | 22 | 24 | 26 | 28 | 30 | 32;

export interface PartQuery {
	/** 精确查某个立创编号 */
	lcsc?: string;
	/** 精确查某个厂家料号 */
	mpn?: string;
	value?: string;
	footprint?: string;
	/** 自由关键词，给 AI 用 */
	keyword?: string;
	limit?: number;
}

export interface PartCandidate {
	lcsc: string;
	mpn?: string;
	manufacturer?: string;
	value?: string;
	footprint?: string;
	/** 如 ±1% */
	tolerance?: string;
	partClass: PartClass;
	description?: string;
	datasheet?: string;
	lifecycle?: 'active' | 'nrnd' | 'obsolete' | 'unknown';
	lifecycleEvidence?: string;
	stock?: number;
	specs?: Record<string, string>;
}

export interface BoardImage { id: string; layer: number; x: number; y: number; width: number; height: number }

export interface ProgramChip { model: string; part?: string; clock?: number }

export interface ConfirmOptions { sensitive?: boolean; always?: boolean; title?: string; yes?: string; no?: string }

export interface DesignHost {
	readNetlist: () => Promise<{ text: string; board: string; projectKey?: string; config?: MagpieConfig }>;
	locate: (target: { refs: string[]; nets: string[] }) => Promise<boolean>;
	searchParts: (query: PartQuery) => Promise<PartCandidate[]>;
	replacePart: (ref: string, lcsc: string) => Promise<void>;
	renameNet: (from: string, to: string) => Promise<void>;
	connectPin: (ref: string, pin: string, net: string) => Promise<void>;
	disconnectPin?: (ref: string, pin: string) => Promise<void>;
	movePart?: (ref: string, near: string) => Promise<void>;
	/** 改位号 */
	renamePart?: (ref: string, to: string) => Promise<void>;
	setSheetSize?: (size: string, at?: { ref?: string; page?: string }) => Promise<string>;
	renamePage?: (to: string, from?: string) => Promise<string>;
	placePart: (lcsc: string, near: string, nets: Record<string, string>) => Promise<string>;
	readProject?: (whole?: boolean) => Promise<ProjectSource | undefined>;
	moveParts?: (moves: PartMove[]) => Promise<{ missing: string[] }>;
	route?: (task: RouteTask, options?: RouteOptions) => Promise<{ out?: RouteOutput; error?: string }>;
	routesAtOnce?: () => number;
	planLayout?: (snapshot: Snapshot, config: MagpieConfig, options: LayoutOptions) => Promise<LayoutPlan>;
	rasterize?: (svg: string, width: number, height: number) => Promise<string>;
	drawRouting?: (routing: RoutingDraft) => Promise<{ tracks: number; vias: number; pours?: number }>;
	patchTrack?: (id: string, original: RoutingDraft['tracks'][number], points: Array<[number, number]>) => Promise<{ ids: string[]; rebuilt: boolean }>;
	deleteTracks?: (items: Array<{ id: string; net?: string }>) => Promise<{ deleted: string[]; skipped: string[] }>;
	setCopperLayerCount?: (layers: CopperLayerCount) => Promise<{ before: number; after: number }>;
	pourNet?: (net: string, layers: number[], box: [number, number, number, number], polygon?: Array<[number, number]>) => Promise<{ pours: number; rebuilt?: boolean }>;
	pourRegion?: (net: string, layers: number[], box: [number, number, number, number], replace: boolean, polygon?: Array<[number, number]>) => Promise<{ pours: number; rebuilt?: boolean }>;
	moveLabels?: (moves: Array<{ ref: string; x: number; y: number; rotation: number }>) => Promise<{ missing: string[] }>;
	runDrc?: (reloadOnConnectionError?: boolean) => Promise<DrcResult>;
	deleteParts?: (refs: string[]) => Promise<{ deleted: string[]; missing: string[] }>;
	addKeepout?: (box: [number, number, number, number], layer: number, rules: number[], polygon?: Array<[number, number]>) => Promise<{ rebuilt: boolean }>;
	/** 删走线、过孔（mil）：按网络、按框 */
	deleteCopper?: (filter: { nets?: string[]; box?: [number, number, number, number]; tracks: boolean; vias: boolean; keepouts?: boolean; pours?: boolean }) => Promise<{ tracks: number; vias: number; keepouts?: number }>;
	export3d?: () => Promise<{ obj: string; mtl?: string }>;
	runSchematicDrc?: () => Promise<DrcResult>;
	updatePcb?: () => Promise<{ parts: number }>;
	drawOutline?: (width: number, height: number, polygon?: Array<[number, number]>) => Promise<{ box: [number, number, number, number] }>;
	readImage?: (path?: string) => Promise<{ name: string; mediaType: string; data: string } | undefined>;
	placeImage?: (image: { mediaType: string; data: string }, at: { x: number; y: number; width: number; height: number; layer: number; invert?: boolean }) => Promise<{ placed: boolean; id?: string }>;
	deleteImages?: (ids: string[]) => Promise<{ deleted: number }>;
	listImages?: () => Promise<BoardImage[]>;
	simRuntime?: () => Promise<{ mjs: string; wasm: string; rp2040?: string; avr?: string }>;
	playTest?: (job: PlayJob) => Promise<PlayResult | undefined>;
	compileProgram?: (sketch: string, chip: ProgramChip, onProgress?: (what: string) => void) => Promise<{ hex: string; bytes?: number } | { error: string } | { missing: string; label: string; download: number; disk: number }>;
	burners?: (chip: ProgramChip) => Promise<{ found: Array<{ way: string; label: string; port?: string }>; hint: string }>;
	burn?: (job: { chip: ProgramChip; firmware: string; hex?: string; burner: { way: string; label: string; port?: string } }, onProgress?: (what: string, part?: number) => void) => Promise<{ said: string; notes: string[] }>;
	/** 下载安装编译工具，用户同意了才能叫 */
	installBuildTools?: (core: string, onProgress?: (what: string) => void) => Promise<void>;
	showSimulation?: (html: string, title: string) => Promise<{ shown: boolean; path?: string }>;
	sharePage?: (html: string, title: string) => Promise<{ url: string; minutes: number; shown: boolean; path?: string }>;
	userBricks?: () => Promise<Array<{ name: string; brick: unknown }>>;
	/** 存一块用户的积木，返回文件路径 */
	saveBrick?: (id: string, json: string) => Promise<{ path?: string }>;
	brickProofs?: (id: string) => Promise<Proof[]>;
	saveProof?: (id: string, proof: Proof) => Promise<void>;
	community?: () => Promise<Community | undefined>;
	partPins?: (lcsc: string) => Promise<Array<{ number: string; name: string }>>;
	extractDatasheet?: (url: string, refresh?: boolean, options?: DatasheetExtractOptions) => Promise<DatasheetDocument>;
	readGuidanceMemory?: (key: string) => Promise<GuidanceSummary | undefined>;
	writeGuidanceMemory?: (key: string, summary: GuidanceSummary) => Promise<void>;
	drawBlock?: (block: BlockDraft) => Promise<{ refs: string[]; outside?: boolean; page?: string; sheet?: string }>;
	probe?: (step: string, n?: number) => Promise<unknown>;
	confirm: (lines: string[], options?: ConfirmOptions) => Promise<boolean>;
	ask?: (question: string, options: Array<{ label: string; description?: string }>) => Promise<string | undefined>;
	readRules?: () => Promise<{ name?: string; config: unknown }>;
	writeRules?: (config: unknown) => Promise<boolean>;
	manufacturingFiles?: (kinds: ManufacturingKind[]) => Promise<ManufacturingFile[]>;
	saveFiles?: (files: Array<{ name: string; data: string }>, folder?: string) => Promise<Array<{ name: string; size: number; path?: string }>>;
	/** 工程里的板子 */
	listBoards?: () => Promise<Array<{ board: string; pcb?: string; schematic?: string }>>;
	readBoardNetlist?: (board: string) => Promise<{ text: string; board: string }>;
	supports?: (method: keyof DesignHost) => boolean;
}

export type ManufacturingKind = 'gerber' | 'bom' | 'pickPlace';

export interface ManufacturingFile {
	kind: ManufacturingKind;
	name: string;
	/** base64 */
	data: string;
}

export interface PartMove {
	ref: string;
	x: number;
	y: number;
	rotation: number;
	side?: 'top' | 'bottom';
}

export type ProjectSource
	= | { text: string; board?: string }
		| { pcb: string; footprints: Array<{ footprintUuid: string; documentSource: string }>; live?: LiveParts };

export interface BlockDraft {
	title: string;
	layout?: 'auto' | 'horizontal';
	/** nets：引脚编号 → 网络名 */
	parts: Array<{
		lcsc: string;
		nets: Record<string, string>;
		noConnect?: string[];
		placement?: 'auto' | 'row';
		rotation?: 0 | 90 | 180 | 270;
	}>;
	connections?: Array<{ from: { part: number; pin: string }; to: { part: number; pin: string } }>;
	interfaces?: string[];
}

export interface RoutingDraft {
	tracks: Array<{ net: string; layer: number; x1: number; y1: number; x2: number; y2: number; width: number }>;
	vias: Array<{ net: string; x: number; y: number; diameter: number; drill: number }>;
	remove: string[];
}
