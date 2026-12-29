import type { DesignHost } from '@jlc-magpie/agent';
import type { ProjectNetlist } from './netlist';
import { extractDatasheet } from './datasheet';
import { cacheGuidance, findCachedGuidance } from './datasheet-cache';
import { connectPin, drawBlock, partPins, placePart, renameNet } from './draw';
import { runDrc, runSchematicDrc } from './drc';
import { deleteImages, listImages, placeImage, readImage } from './image';
import { locate, openPageOf } from './locate';
import { listBoards, manufacturingFiles, readBoardNetlist, saveFiles } from './manufacture';
import { openSchematic, readNetlist } from './netlist';
import { replacePart, searchParts } from './parts';
import { addKeepout, deleteCopper, deleteTracks, drawOutline, drawRouting, export3d, moveLabels, moveParts, patchTrack, pourNet, readRules, setCopperLayerCount, updatePcb, writeRules } from './pcb-edit';
import { probe } from './probe';
import { readProject } from './project';
import { deleteParts, disconnectPin, movePart, renamePage, renamePart, setSheetSize } from './sheet-edit';
import { showSimulation, simRuntime } from './sim';
import { edaStore, readConfig } from './storage';

export interface EdaHost extends DesignHost {
	/** 最近一次读到的网表，带工程标识 */
	last?: ProjectNetlist;
}

function onSheet<A extends unknown[], R>(run: (...args: A) => Promise<R>, refOf?: (...args: A) => string | undefined): (...args: A) => Promise<R> {
	return async (...args: A) => {
		await openSchematic();
		const ref = refOf?.(...args);
		if (ref && !(await partOnPage(ref)))
			await openPageOf(ref);
		return run(...args);
	};
}

async function partOnPage(ref: string): Promise<boolean> {
	const parts = await eda.sch_PrimitiveComponent.getAll('part' as ESCH_PrimitiveComponentType, false).catch(() => []);
	return parts.some(p => p.getState_Designator() === ref);
}

export function createEdaHost(confirm: DesignHost['confirm'], ask?: DesignHost['ask']): EdaHost {
	const host: EdaHost = {
		confirm,
		...ask && { ask },
		async readNetlist() {
			host.last = await readNetlist();
			return { ...host.last, config: readConfig(edaStore, host.last.projectKey) };
		},
		readProject,
		extractDatasheet,
		readGuidanceMemory: findCachedGuidance,
		writeGuidanceMemory: cacheGuidance,
		locate,
		searchParts,
		replacePart: onSheet(replacePart, ref => ref),
		renameNet: onSheet(renameNet),
		connectPin: onSheet(connectPin, ref => ref),
		disconnectPin: onSheet(disconnectPin, ref => ref),
		probe,
		movePart: onSheet(movePart, ref => ref),
		renamePart: onSheet(renamePart, ref => ref),
		setSheetSize: onSheet(setSheetSize, (_, at) => at?.ref),
		renamePage,
		placePart: onSheet(placePart, (_, near) => near),
		moveParts,
		drawRouting,
		patchTrack,
		deleteTracks,
		setCopperLayerCount,
		updatePcb,
		drawOutline,
		runDrc,
		runSchematicDrc,
		pourNet: (net, layers, box, polygon) => pourNet(net, layers, box, true, polygon),
		pourRegion: pourNet,
		moveLabels,
		readRules,
		writeRules,
		partPins: onSheet(partPins),
		deleteParts: onSheet(deleteParts),
		addKeepout,
		deleteCopper,
		export3d,
		drawBlock: onSheet(drawBlock),
		manufacturingFiles,
		saveFiles,
		listBoards,
		readBoardNetlist,
		readImage,
		placeImage,
		deleteImages,
		listImages,
		simRuntime,
		showSimulation,
	};
	return host;
}
