import type { BoardImage } from '@jlc-magpie/agent';
import { log, timed } from './log';
import { boardPcb } from './pcb-edit';
import { forgetProject } from './project';
import { removeConfirmed } from './remove';

const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', bmp: 'image/bmp', webp: 'image/webp' };

function base64(bytes: Uint8Array): string {
	let bin = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}

function bytesOf(data: string): Uint8Array {
	const bin = atob(data);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++)
		out[i] = bin.charCodeAt(i);
	return out;
}

export async function readImage(path?: string): Promise<{ name: string; mediaType: string; data: string } | undefined> {
	const file = path
		? await eda.sys_FileSystem.readFileFromFileSystem(path)
		: await eda.sys_FileSystem.openReadFileDialog(['.png', '.jpg', '.jpeg'], false);
	if (!file)
		return;
	const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
	const mediaType = file.type || TYPES[ext] || 'image/png';
	if (!mediaType.startsWith('image/'))
		throw new Error(`${file.name} 不是图片 / not a picture`);
	return { name: file.name, mediaType, data: base64(new Uint8Array(await file.arrayBuffer())) };
}

/** 图片尺寸（像素）：浏览器里解码一下 */
async function pixelSize(blob: Blob): Promise<{ width: number; height: number }> {
	if (typeof createImageBitmap === 'function') {
		const bitmap = await createImageBitmap(blob);
		const size = { width: bitmap.width, height: bitmap.height };
		bitmap.close();
		return size;
	}
	return new Promise((resolve, reject) => {
		const url = URL.createObjectURL(blob);
		const img = new Image();
		img.onload = () => {
			URL.revokeObjectURL(url);
			resolve({ width: img.naturalWidth, height: img.naturalHeight });
		};
		img.onerror = () => {
			URL.revokeObjectURL(url);
			reject(new Error('图片读不出来 / cannot decode the picture'));
		};
		img.src = url;
	});
}

export async function placeImage(image: { mediaType: string; data: string }, at: { x: number; y: number; width: number; height: number; layer: number; invert?: boolean }): Promise<{ placed: boolean }> {
	const pcb = await boardPcb();
	if (!pcb)
		throw new Error('这个工程没有 PCB / No PCB in this project');
	if ((await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid !== pcb)
		await timed('open pcb', eda.dmt_EditorControl.openDocument(pcb), 30_000);
	const blob = new Blob([bytesOf(image.data) as BlobPart], { type: image.mediaType });
	const { width, height } = await pixelSize(blob);
	const polygon = await timed('trace image', eda.pcb_MathPolygon.convertImageToComplexPolygon(blob, width, height, 0.5, 0.3, 1, 2, true, !!at.invert), 60_000);
	if (!polygon)
		throw new Error('图片没描出图案：换一张对比更清楚的图 / the picture could not be traced');
	const created = await timed('create image', eda.pcb_PrimitiveImage.create(at.x, at.y, polygon, at.layer as never, at.width, at.height, 0, at.layer === 4, false), 30_000);
	forgetProject();
	log(`placeImage: ${width}×${height}px → ${at.width}×${at.height} mil on layer ${at.layer}`);
	const id = created?.getState_PrimitiveId();
	return { placed: !!created, ...id && { id } };
}

export async function deleteImages(ids: string[]): Promise<{ deleted: number }> {
	const pcb = await boardPcb();
	if (!pcb)
		throw new Error('这个工程没有 PCB / No PCB in this project');
	if ((await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid !== pcb)
		await timed('open pcb', eda.dmt_EditorControl.openDocument(pcb), 30_000);
	const there = new Set(await eda.pcb_PrimitiveImage.getAllPrimitiveId());
	const mine = ids.filter(id => there.has(id));
	const left = mine.length ? await removeConfirmed(eda.pcb_PrimitiveImage, mine, () => eda.pcb_PrimitiveImage.getAllPrimitiveId(), '丝印图案') : [];
	forgetProject();
	return { deleted: mine.length - left.length };
}

/** 板上现有的图案，位置和宽高是 mil */
export async function listImages(): Promise<BoardImage[]> {
	const pcb = await boardPcb();
	if (!pcb)
		return [];
	if ((await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined))?.uuid !== pcb)
		await timed('open pcb', eda.dmt_EditorControl.openDocument(pcb), 30_000);
	return (await eda.pcb_PrimitiveImage.getAll()).map(i => ({ id: i.getState_PrimitiveId(), layer: i.getState_Layer(), x: i.getState_X(), y: i.getState_Y(), width: i.getState_Width(), height: i.getState_Height() }));
}
