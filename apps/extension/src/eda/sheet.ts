import type { Rect } from './sheet-fit';
import { log } from './log';
import { modifyComponent } from './modify';
import { sizeOf } from './sheet-fit';

async function sheet() {
	return (await eda.sch_PrimitiveComponent.getAll('sheet' as ESCH_PrimitiveComponentType, false).catch(() => []))[0];
}

/** 图纸框外框，没有图纸返回空 */
export async function sheetBox(): Promise<Rect | undefined> {
	const s = await sheet();
	const box = s && await eda.sch_Primitive.getPrimitivesBBox([s.getState_PrimitiveId()]).catch(() => undefined);
	return box ? [box.minX, box.minY, box.maxX, box.maxY] : undefined;
}

export async function sheetReady(): Promise<boolean> {
	for (let i = 0; i < 20; i++) {
		if (await sheetBox())
			return true;
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	return false;
}

export async function resizeSheet(size: string): Promise<boolean> {
	const box = await sheetBox();
	if (!box)
		return false;
	if (sizeOf(box) === size)
		return true;
	const info = await eda.dmt_Schematic.getCurrentSchematicPageInfo().catch(() => undefined);
	const old = info?.titleBlockData?.Size;
	const tries: Array<[string, () => Promise<unknown>]> = [
		['title block', () => eda.dmt_Schematic.modifySchematicPageTitleBlock(info?.showTitleBlock, { Size: { showTitle: old?.showTitle ?? true, showValue: old?.showValue ?? true, value: size } })],
		['sheet attribute', async () => {
			const s = await sheet();
			const attr = s && (await eda.sch_PrimitiveAttribute.getAll(s.getState_PrimitiveId())).find(a => a.getState_Key() === 'Size');
			return attr && eda.sch_PrimitiveAttribute.modify(attr.getState_PrimitiveId(), { value: size });
		}],
	];
	for (const [how, run] of tries) {
		await run().catch(error => log(`sheet size via ${how}: ${error instanceof Error ? error.message : String(error)}`));
		for (let i = 0; i < 8; i++) {
			const now = await sheetBox();
			if (now && sizeOf(now) === size) {
				log(`sheet size ${size} via ${how}`);
				return true;
			}
			await new Promise(resolve => setTimeout(resolve, 250));
		}
	}
	return false;
}

export async function shiftSheet(dx: number, dy: number): Promise<boolean> {
	const s = await sheet();
	const before = await sheetBox();
	if (!s || !before)
		return false;
	if (!dx && !dy)
		return true;
	await modifyComponent(s.getState_PrimitiveId(), { x: s.getState_X() + dx, y: s.getState_Y() + dy })
		.catch(error => log(`move sheet: ${error instanceof Error ? error.message : String(error)}`));
	const after = await sheetBox();
	return !!after && Math.abs(after[0] - before[0] - dx) < 1 && Math.abs(after[1] - before[1] - dy) < 1;
}
