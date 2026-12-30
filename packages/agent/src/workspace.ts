import type { KeptPins } from '@jlc-magpie/bricks';
import type { Catalog } from '@jlc-magpie/catalog';
import type { AnalysisContext, ComponentFactConfig, LayoutPlan, MagpieConfig, PlanOverride } from '@jlc-magpie/core';
import type { Board, Locale, ReviewReport, Snapshot } from '@jlc-magpie/model';
import type { RouteOutput, RouteStrategy } from '@jlc-magpie/router/post';
import type { SchematicBlock } from '@jlc-magpie/source';
import type { BrickLayout } from './brick-layout';
import type { GuidanceSummary } from './documents';
import type { DesignHost } from './host';
import type { PathCheck } from './route-paths';
import type { Plan } from './session-tools';
import type { OwnPart } from './stock';
import { enrichSnapshot } from '@jlc-magpie/catalog';
import { createAnalysisContext, resolveConfig, review } from '@jlc-magpie/core';
import { parseBoardFromProject, parseBoardSource, parseJlcNetlist, schematicBlocks } from '@jlc-magpie/source';

export class Workspace {
	snapshot?: Snapshot;
	report?: ReviewReport;
	catalogError?: string;
	boardStatus = 'not read';
	assumptions: {
		rails: Record<string, string>;
		loads: Record<string, string | { typ: string | number; peak?: string | number }>;
		groundNets?: string[];
		components?: Record<string, ComponentFactConfig>;
		ignore?: Record<string, string>;
		internalBypass?: string[];
	} = { rails: {}, loads: {} };

	routing: PlanOverride[] = [];
	strategy: RouteStrategy = {};
	routed?: { out: RouteOutput; remove: string[]; nets: string[]; boardKey: string; pathChecks?: PathCheck[] };
	partialRouted?: { out: RouteOutput; remove: string[]; /** 这次重布过的全部网络，没布通的也算 */ rerouted: string[]; nets: string[]; cleanNets: string[]; blockedNets: string[]; boardKey: string; pathChecks?: PathCheck[] };
	failedRouting = new Map<string, string>();
	strandedPads = new Set<string>();
	routingRegressions?: { stateKey: string; counts: Map<string, number> };
	layout?: LayoutPlan;
	pendingPartReplacements = new Map<string, { from?: string; to: string; error: string }>();
	documentGuidance = new Map<string, GuidanceSummary>();
	plan?: Plan;
	assembly?: 'single' | 'double';
	testAccessPreference?: string;
	schematicBlocks: SchematicBlock[] = [];
	ownParts: OwnPart[] = [];
	reported?: Set<string>;

	batchApproved = false;
	prints: string[] = [];
	brickPins: KeptPins = {};
	made?: { spec: unknown; layout: Omit<BrickLayout, 'requests' | 'unplaced'> };

	good?: Board;

	currents?: Record<string, number>;

	constructor(readonly host: DesignHost, public config: MagpieConfig = {}, public catalog?: Catalog) {}

	forgetBoard(): void {
		this.snapshot = undefined;
		this.report = undefined;
		this.reported = undefined;
		this.boardStatus = 'not read';
		this.good = undefined;
		this.assumptions = { rails: {}, loads: {} };
		this.routing = [];
		this.strategy = {};
		this.routed = undefined;
		this.partialRouted = undefined;
		this.failedRouting.clear();
		this.strandedPads.clear();
		this.routingRegressions = undefined;
		this.layout = undefined;
		this.pendingPartReplacements.clear();
		this.assembly = undefined;
		this.testAccessPreference = undefined;
		this.schematicBlocks = [];
	}

	async refresh(options: { pcbOnly?: boolean } = {}): Promise<ReviewReport> {
		let snapshot: Snapshot;
		if (options.pcbOnly && this.snapshot) {
			snapshot = { ...this.snapshot };
		}
		else {
			const { text, board, config, projectKey } = await this.host.readNetlist();
			const identity = JSON.stringify([projectKey, board]);
			if (identity !== this.assemblyBoard) {
				this.assembly = undefined;
				this.testAccessPreference = undefined;
				this.layout = undefined;
				this.pendingPartReplacements.clear();
				this.assemblyBoard = identity;
			}
			const guidanceProject = projectKey ?? board;
			if (this.guidanceProject !== undefined && this.guidanceProject !== guidanceProject)
				this.documentGuidance.clear();
			this.guidanceProject = guidanceProject;
			if (config)
				this.config = config;
			snapshot = await this.enrich(parseJlcNetlist(text, board));
		}
		snapshot.board = await this.readBoard();
		this.snapshot = snapshot;
		this.report = review(this.snapshot, { config: this.effectiveConfig() });
		return this.report;
	}

	private assemblyBoard?: string;
	private guidanceProject?: string;

	get canChooseAssembly(): boolean {
		return !!this.host.ask && this.host.supports?.('ask') !== false;
	}

	async chooseAssembly(locale: Locale, again = false): Promise<'single' | 'double' | undefined> {
		if (!again && this.assembly)
			return this.assembly;
		if (!this.host.ask || this.host.supports?.('ask') === false)
			return undefined;
		const zh = locale === 'zh';
		const single = zh ? '单面贴装（顶面）' : 'Single-sided assembly (top)';
		const double = zh ? '双面贴装（顶面和底面）' : 'Double-sided assembly (top and bottom)';
		const choice = await this.host.ask(zh ? '这块 PCB 使用哪种元件贴装方式？' : 'Which assembly sides may this PCB layout use?', [
			{ label: single },
			{ label: double },
		]);
		if (choice !== single && choice !== double)
			return undefined;
		this.assembly = choice === single ? 'single' : 'double';
		return this.assembly;
	}

	async chooseTestAccess(locale: Locale, again = false, preference?: 'pads' | 'header' | 'hook' | 'none'): Promise<string | undefined> {
		if (!preference && !again && this.testAccessPreference)
			return this.testAccessPreference;
		const zh = locale === 'zh';
		const options = zh
			? [
					{ label: '裸露测试焊盘（推荐）', description: '用探针或 pogo pin 直接接触，紧凑，适合测试夹具' },
					{ label: '通孔排针', description: '方便接杜邦线或插接测试，需预留插拔空间' },
					{ label: '钩子型测试点（CN）', description: '可挂测试钩，器件更高、占板面积更大' },
					{ label: '不加专用测试点', description: '只保留原有接口和必要的调试连接' },
				]
			: [
					{ label: 'Exposed test pads (recommended)', description: 'Contact with probes or pogo pins; compact and fixture-friendly' },
					{ label: 'Through-hole pin header', description: 'Easy to connect with jumper wires; reserve access space' },
					{ label: 'Hook-style test points (CN)', description: 'Accepts hook probes; taller and takes more board area' },
					{ label: 'No dedicated test points', description: 'Keep only existing connectors and necessary debug access' },
				];
		const choice = preference
			? options[{ pads: 0, header: 1, hook: 2, none: 3 }[preference]]?.label
			: this.host.supports?.('ask') === false
				? undefined
				: await this.host.ask?.(zh ? '测试信号需要哪种接触方式？' : 'How should test signals be accessed?', options);
		if (!choice)
			return undefined;
		this.testAccessPreference = choice;
		return choice;
	}

	effectiveConfig(): MagpieConfig {
		const bypassRule = this.config.rules?.['PWR-003'];
		const configuredBypass = bypassRule && bypassRule.options?.internalBypass;
		const groundNets = [...new Set([...this.config.groundNets ?? [], ...this.assumptions.groundNets ?? []])];
		const ignore = [...new Set([...this.config.ignore ?? [], ...Object.keys(this.assumptions.ignore ?? {})])];
		const components: Record<string, ComponentFactConfig> = { ...this.config.components };
		for (const [key, fact] of Object.entries(this.assumptions.components ?? {})) {
			const prev = components[key];
			components[key] = prev
				? {
						...prev,
						...fact,
						...((prev.pinRoles || fact.pinRoles) && { pinRoles: { ...prev.pinRoles, ...fact.pinRoles } }),
					}
				: fact;
		}
		return {
			...this.config,
			rails: { ...this.config.rails, ...this.assumptions.rails },
			loads: { ...this.config.loads, ...this.assumptions.loads },
			currents: { ...this.config.currents, ...this.currents ?? (this.made?.spec as { sheet?: { amps?: Record<string, number> } } | undefined)?.sheet?.amps },
			...groundNets.length > 0 && { groundNets },
			...Object.keys(components).length > 0 && { components },
			...ignore.length > 0 && { ignore },
			...this.assumptions.internalBypass?.length && bypassRule !== false && {
				rules: {
					...this.config.rules,
					'PWR-003': {
						...bypassRule,
						options: {
							...bypassRule?.options,
							internalBypass: [...Array.isArray(configuredBypass) ? configuredBypass : [], ...this.assumptions.internalBypass],
						},
					},
				},
			},
		};
	}

	private async readBoard() {
		if (!this.host.readProject || this.host.supports?.('readProject') === false) {
			this.boardStatus = 'host cannot read the PCB';
			return undefined;
		}
		try {
			const project = await this.host.readProject();
			const board = !project ? undefined : 'pcb' in project ? parseBoardSource(project.pcb, project.footprints, project.live) : parseBoardFromProject(project.text, project.board);
			if (project && 'text' in project)
				this.schematicBlocks = schematicBlocks(project.text, project.board);
			this.boardStatus = board ? 'ok' : 'project has no PCB';
			return board;
		}
		catch (error) {
			this.boardStatus = `failed: ${error instanceof Error ? error.message : String(error)}`;
			return undefined;
		}
	}

	async sheetBlocks(fresh = false): Promise<SchematicBlock[]> {
		await this.current();
		if ((fresh || !this.schematicBlocks.length) && this.host.readProject && this.host.supports?.('readProject') !== false) {
			const project = await this.host.readProject(true).catch(() => undefined);
			if (project && 'text' in project)
				this.schematicBlocks = schematicBlocks(project.text, project.board);
		}
		return this.schematicBlocks;
	}

	async analysis(): Promise<AnalysisContext> {
		const { snapshot } = await this.current();
		if (this.analysisFor !== snapshot) {
			this.analysisFor = snapshot;
			this.analysisCtx = createAnalysisContext(snapshot, resolveConfig(this.effectiveConfig()));
		}
		return this.analysisCtx!;
	}

	private analysisFor?: Snapshot;
	private analysisCtx?: AnalysisContext;
	private currentLoad?: Promise<ReviewReport>;

	private async enrich(snapshot: Snapshot): Promise<Snapshot> {
		this.catalogError = undefined;
		if (!this.catalog)
			return snapshot;
		try {
			return await enrichSnapshot(snapshot, this.catalog);
		}
		catch (error) {
			this.catalogError = error instanceof Error ? error.message : String(error);
			return snapshot;
		}
	}

	rereview(): ReviewReport {
		if (!this.snapshot)
			throw new Error('还没有读过网表');
		this.report = review(this.snapshot, { config: this.effectiveConfig() });
		this.analysisFor = undefined;
		return this.report;
	}

	forget(): void {
		this.snapshot = undefined;
		this.report = undefined;
	}

	async current(): Promise<{ snapshot: Snapshot; report: ReviewReport }> {
		if (!this.snapshot || !this.report) {
			const load = this.currentLoad ??= this.refresh();
			try {
				await load;
			}
			finally {
				if (this.currentLoad === load)
					this.currentLoad = undefined;
			}
		}
		return { snapshot: this.snapshot!, report: this.report! };
	}
}
