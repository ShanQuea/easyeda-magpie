export interface Target {
	refs: string[];
	nets: string[];
}

const pageOfRef = new Map<string, string>();

export function forgetPages(): void {
	pageOfRef.clear();
}

export async function locate(target: Target): Promise<boolean> {
	// 在 PCB 上就在 PCB 上选
	if (await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => undefined)) {
		if (!await eda.pcb_SelectControl.doCrossProbeSelect(target.refs, undefined, target.nets, true, true))
			return false;
		await eda.dmt_EditorControl.zoomToSelectedPrimitives();
		return true;
	}
	let ids = await idsOnCurrentPage(target);
	if (!ids.length) {
		const page = await findPage(target);
		if (!page)
			return false;
		await eda.dmt_EditorControl.openDocument(page);
		ids = await idsOnCurrentPage(target);
	}
	if (!ids.length)
		return false;
	await eda.sch_SelectControl.clearSelected();
	await eda.sch_SelectControl.doSelectPrimitives(ids);
	await eda.dmt_EditorControl.zoomToSelectedPrimitives();
	return true;
}

export async function openPageOf(ref: string): Promise<boolean> {
	if (await eda.dmt_Schematic.getCurrentSchematicPageInfo() && (await idsOnCurrentPage({ refs: [ref], nets: [] })).length)
		return true;
	pageOfRef.delete(ref);
	const page = await findPage({ refs: [ref], nets: [] });
	if (!page)
		return false;
	await eda.dmt_EditorControl.openDocument(page);
	return true;
}

async function idsOnCurrentPage({ refs, nets }: Target): Promise<string[]> {
	const ids: string[] = [];
	if (refs.length) {
		const wanted = new Set(refs);
		for (const part of await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)) {
			const ref = part.getState_Designator();
			if (ref && wanted.has(ref))
				ids.push(part.getState_PrimitiveId());
		}
	}
	if (nets.length)
		ids.push(...await eda.sch_PrimitiveWire.getAllPrimitiveId(nets));
	return ids;
}

async function findPage(target: Target): Promise<string | undefined> {
	const known = target.refs.map(r => pageOfRef.get(r)).find(Boolean);
	if (known)
		return known;
	const current = (await eda.dmt_Schematic.getCurrentSchematicPageInfo())?.uuid;
	const pages = await eda.dmt_Schematic.getCurrentSchematicAllSchematicPagesInfo();
	for (const page of pages) {
		if (page.uuid === current)
			continue;
		await eda.dmt_EditorControl.openDocument(page.uuid);
		for (const part of await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false)) {
			const ref = part.getState_Designator();
			if (ref && !pageOfRef.has(ref))
				pageOfRef.set(ref, page.uuid);
		}
		if ((await idsOnCurrentPage(target)).length)
			return page.uuid;
	}
	if (current)
		await eda.dmt_EditorControl.openDocument(current);
	return undefined;
}
