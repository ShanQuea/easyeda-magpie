import { log, timed } from './log';
import { boardPcb, wakeUp } from './pcb-edit';

let shift = 10;

export async function probe(step: string, count?: number | null): Promise<unknown> {
	const n = count ?? 1;
	// 除了 ping 都在 PCB 上做
	const pcb = step === 'ping' ? undefined : await boardPcb();
	if (pcb && !await eda.dmt_Pcb.getCurrentPcbInfo().catch(() => undefined))
		await timed('open pcb', eda.dmt_EditorControl.openDocument(pcb));
	eda.sys_Message.showToastMessage(`灵鹊诊断：${step}${n > 1 ? ` ×${n}` : ''}`, 'info' as never, 3);
	log(`probe ${step} ${n}`);
	switch (step) {
		case 'ping':
			return timed('ping', eda.dmt_Project.getCurrentProjectInfo().then(p => p?.friendlyName));
		case 'move': {
			const parts = (await timed('pcb components', eda.pcb_PrimitiveComponent.getAll())).slice(0, n);
			for (const c of parts)
				await timed(`move ${c.getState_Designator()}`, eda.pcb_PrimitiveComponent.modify(c.getState_PrimitiveId(), { x: c.getState_X() + shift }));
			shift = -shift;
			return parts.length;
		}
		case 'source':
			return (await timed('getDocumentSource', eda.sys_FileManager.getDocumentSource()))?.length;
		case 'components':
			return (await timed('pcb components', eda.pcb_PrimitiveComponent.getAll())).length;
		case 'footprints': {
			const seen = new Set<string>();
			for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
				const fp = c.getState_Footprint();
				if (!fp || seen.has(fp.uuid) || seen.size >= n)
					continue;
				seen.add(fp.uuid);
				await timed(`footprint ${fp.uuid}`, eda.lib_Footprint.getDocumentSource(fp.uuid, fp.libraryUuid));
			}
			return seen.size;
		}
		case 'export':
			return (await timed('getProjectFile', eda.sys_FileManager.getProjectFile(undefined, undefined, 'epro2')))?.size;
		case 'savefile': {
			const docs = await timed('getDocumentsPath', eda.sys_FileSystem.getDocumentsPath());
			const sep = docs.includes('\\') ? '\\' : '/';
			const dir = [docs, 'jlc-magpie', 'chats'].join(sep) + sep;
			await timed('createDirectory', eda.sys_FileSystem.createDirectoryInFileSystem(dir));
			const save = eda.sys_FileSystem.saveFileToFileSystem as (uri: string, data: Blob, name?: string, force?: boolean) => Promise<boolean>;
			const ok = await timed('saveFile', save.call(eda.sys_FileSystem, `${dir}probe.json`, new Blob(['x'.repeat(n * 1024)]), undefined, true));
			return { dir, ok };
		}
		case 'storage':
			localStorage.setItem('jlc-magpie.probe', 'x'.repeat(n * 512));
			return n;
		case 'userconfig':
			return timed('setExtensionUserConfig', eda.sys_Storage.setExtensionUserConfig('probe', 'x'.repeat(n * 1024)));
		case 'http': {
			const res = await timed('sys_ClientUrl', eda.sys_ClientUrl.request(`https://httpbin.org/delay/${Math.min(n, 10)}`, 'GET'));
			return res?.status;
		}
		case 'ratline':
			return timed('ratline', eda.pcb_Document.startCalculatingRatline());
		case 'calc': {
			const doc = eda.pcb_Document as Partial<typeof eda.pcb_Document>;
			const before = {
				canvas: await doc.getCanvasUpdateCalculationStatus?.(),
				ratline: await doc.getCalculatingRatlineStatus?.(),
				drc: await eda.pcb_Drc.getRealTimeDrcStatus?.(),
			};
			await wakeUp();
			return before;
		}
		default:
			throw new Error(`unknown probe ${step}`);
	}
}
