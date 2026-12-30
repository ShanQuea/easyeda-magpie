import type { BlockDraft, DesignHost, PartCandidate, RoutingDraft } from '../src';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GridRun } from '@jlc-magpie/router';

interface NetlistJson {
	components: Record<string, { props: Record<string, string>; pinInfoMap: Record<string, { name: string; number: string; net: string }> }>;
}

export class FakeHost implements DesignHost {
	netlist: NetlistJson;
	confirmed: string[][] = [];
	replaced: Array<[string, string]> = [];
	located: Array<{ refs: string[]; nets: string[] }> = [];
	answer = true;
	readProject?: DesignHost['readProject'];
	extractDatasheet?: DesignHost['extractDatasheet'];
	readGuidanceMemory?: DesignHost['readGuidanceMemory'];
	writeGuidanceMemory?: DesignHost['writeGuidanceMemory'];
	// 下面这些各测试按需装上
	runDrc?: DesignHost['runDrc'];
	runSchematicDrc?: DesignHost['runSchematicDrc'];
	deleteParts?: DesignHost['deleteParts'];
	addKeepout?: DesignHost['addKeepout'];
	deleteCopper?: DesignHost['deleteCopper'];
	rasterize?: DesignHost['rasterize'];
	pourNet?: DesignHost['pourNet'];
	pourRegion?: DesignHost['pourRegion'];
	moveLabels?: DesignHost['moveLabels'];
	ask?: DesignHost['ask'];
	readRules?: DesignHost['readRules'];
	writeRules?: DesignHost['writeRules'];
	setCopperLayerCount?: DesignHost['setCopperLayerCount'];
	supports?: DesignHost['supports'];
	readImage?: DesignHost['readImage'];
	simRuntime?: DesignHost['simRuntime'];
	playTest?: NonNullable<DesignHost['playTest']>;
	showSimulation?: DesignHost['showSimulation'];
	sharePage?: DesignHost['sharePage'];
	placeImage?: DesignHost['placeImage'];
	deleteImages?: DesignHost['deleteImages'];
	listImages?: DesignHost['listImages'];
	compileProgram?: DesignHost['compileProgram'];
	installBuildTools?: DesignHost['installBuildTools'];
	userBricks?: DesignHost['userBricks'];
	saveBrick?: DesignHost['saveBrick'];
	placed: Record<string, { x: number; y: number; rotation: number; side?: 'top' | 'bottom' }> = {};
	moveParts?: DesignHost['moveParts'] = async (moves) => {
		for (const m of moves)
			this.placed[m.ref] = m;
		return { missing: [] };
	};

	drafts: RoutingDraft[] = [];
	drawRouting?: DesignHost['drawRouting'] = async (draft) => {
		this.drafts.push(draft);
		return { tracks: draft.tracks.length, vias: draft.vias.length };
	};

	/** 按 ID 删掉的走线 */
	deletedTracks: string[] = [];
	deleteTracks?: DesignHost['deleteTracks'] = async (items) => {
		this.deletedTracks.push(...items.map(item => item.id));
		return { deleted: items.map(item => item.id), skipped: [] };
	};

	pageNames: Array<[string, string | undefined]> = [];
	renamePage?: DesignHost['renamePage'] = async (to, from) => {
		this.pageNames.push([to, from]);
		return `${from ?? 'P1'} → ${to}`;
	};

	blocks: BlockDraft[] = [];
	drawBlock?: DesignHost['drawBlock'] = async (block) => {
		this.blocks.push(block);
		return { refs: block.parts.map((_, i) => `X${this.blocks.length}${i + 1}`) };
	};

	partPins?: DesignHost['partPins'] = async lcsc => lcsc === 'C6186' ? [{ number: '1', name: 'GND' }, { number: '2', name: 'VOUT' }, { number: '3', name: 'VIN' }] : [];

	/** 真跑布线器，小板几秒内完 */
	route?: DesignHost['route'] = async (task) => {
		const run = new GridRun(task);
		while (!run.done)
			run.step(1000);
		return { out: run.output(), error: run.error };
	};

	constructor(readonly library: PartCandidate[]) {
		this.netlist = JSON.parse(readFileSync(join(import.meta.dirname, '../../../fixtures/demo-board.netlist.json'), 'utf8'));
	}

	netlistReads = 0;

	async readNetlist() {
		this.netlistReads++;
		return { text: JSON.stringify(this.netlist), board: 'demo-board' };
	}

	async locate(target: { refs: string[]; nets: string[] }) {
		this.located.push(target);
		return true;
	}

	async searchParts(q: { mpn?: string; lcsc?: string; value?: string; footprint?: string }) {
		return this.library.filter(p => (!q.mpn || p.mpn === q.mpn) && (!q.lcsc || p.lcsc === q.lcsc) && (!q.value || p.value === q.value) && (!q.footprint || p.footprint === q.footprint));
	}

	async replacePart(ref: string, lcsc: string) {
		const c = Object.values(this.netlist.components).find(c => c.props.Designator === ref);
		const part = this.library.find(p => p.lcsc === lcsc);
		if (!c || !part)
			throw new Error(`cannot replace ${ref}`);
		this.replaced.push([ref, lcsc]);
		Object.assign(c.props, {
			'Supplier Part': lcsc,
			'Value': part.value ?? c.props.Value,
			'Tolerance': part.tolerance ?? c.props.Tolerance,
			'JLCPCB Part Class': part.partClass === 'basic' ? 'Basic Part' : 'Extended Part',
		});
	}

	async renameNet(from: string, to: string) {
		for (const pin of this.pins()) {
			if (pin.net === from)
				pin.net = to;
		}
	}

	async connectPin(ref: string, number: string, net: string) {
		const pin = this.component(ref).pinInfoMap[number]!;
		if (pin.net.startsWith('$'))
			await this.renameNet(pin.net, net);
		else
			pin.net = net;
	}

	async disconnectPin(ref: string, number: string) {
		this.component(ref).pinInfoMap[number]!.net = '';
	}

	moved: Array<[string, string]> = [];
	outlines: Array<[number, number]> = [];
	updates = 0;

	async updatePcb() {
		this.updates++;
		return { parts: Object.keys(this.netlist.components).length };
	}

	async drawOutline(width: number, height: number, _polygon?: Array<[number, number]>) {
		this.outlines.push([width, height]);
		return { box: [-width / 2, -height / 2, width / 2, height / 2] as [number, number, number, number] };
	}

	async movePart(ref: string, near: string) {
		this.moved.push([ref, near]);
	}

	async renamePart(ref: string, to: string) {
		this.component(ref).props.Designator = to;
	}

	async setSheetSize(size: string, at: { ref?: string; page?: string } = {}) {
		this.sheets.push(size);
		return at.page ?? 'P1';
	}

	sheets: string[] = [];

	async placePart(lcsc: string, _near: string, nets: Record<string, string>) {
		const part = this.library.find(p => p.lcsc === lcsc)!;
		const ref = `R${Object.keys(this.netlist.components).length + 100}`;
		this.netlist.components[`new${ref}`] = {
			props: { 'Designator': ref, 'Supplier Part': lcsc, 'Value': part.value ?? '', 'Supplier Footprint': part.footprint ?? '', 'JLCPCB Part Class': 'Basic Part' },
			pinInfoMap: Object.fromEntries(['1', '2'].map(n => [n, { name: n, number: n, net: nets[n] ?? '' }])),
		};
		return ref;
	}

	private component(ref: string) {
		return Object.values(this.netlist.components).find(c => c.props.Designator === ref)!;
	}

	private pins() {
		return Object.values(this.netlist.components).flatMap(c => Object.values(c.pinInfoMap ?? {}));
	}

	sensitive: string[][] = [];
	async confirm(lines: string[], options?: { sensitive?: boolean }) {
		this.confirmed.push(lines);
		if (options?.sensitive)
			this.sensitive.push(lines);
		return this.answer;
	}
}
