import type { DesignHost } from './host';

export const BRIDGE_PORT = 47820;
export const BRIDGE_VERSION = 1;

export type BridgeMethod = Exclude<keyof DesignHost, 'supports'>;

/** 服务端 → 扩展 */
export type ServerMessage
	= | { type: 'call'; id: number; method: BridgeMethod; params: unknown[] }
		| { type: 'pong' };

/** 扩展 → 服务端 */
export type ExtensionMessage
	= | { type: 'hello'; version: number; extension: string; methods?: BridgeMethod[] }
		| { type: 'result'; id: number; result?: unknown; error?: string }
		| { type: 'ping' }
		| { type: 'log'; line: string };

export const METHODS: BridgeMethod[] = ['readNetlist', 'readProject', 'locate', 'searchParts', 'replacePart', 'renameNet', 'connectPin', 'placePart', 'moveParts', 'drawRouting', 'patchTrack', 'deleteTracks', 'renamePage', 'setCopperLayerCount', 'updatePcb', 'drawOutline', 'runDrc', 'runSchematicDrc', 'deleteParts', 'addKeepout', 'deleteCopper', 'export3d', 'pourNet', 'pourRegion', 'moveLabels', 'partPins', 'drawBlock', 'disconnectPin', 'movePart', 'renamePart', 'setSheetSize', 'extractDatasheet', 'probe', 'confirm', 'ask', 'readRules', 'writeRules', 'manufacturingFiles', 'listBoards', 'readBoardNetlist', 'readImage', 'placeImage', 'deleteImages', 'listImages'];
export const LEGACY_METHODS: BridgeMethod[] = ['readNetlist', 'locate', 'searchParts', 'replacePart', 'confirm'];

export async function dispatch(host: DesignHost, method: string, params: unknown[]): Promise<unknown> {
	const fn = (host as unknown as Record<string, unknown>)[method];
	if (!METHODS.includes(method as BridgeMethod) || typeof fn !== 'function')
		throw new Error(`Unknown method ${method}`);
	return (fn as (...args: unknown[]) => Promise<unknown>).apply(host, params);
}
