import { afterEach, expect, it, vi } from 'vitest';
import { connectPin } from './draw';
import { openPageOf } from './locate';

afterEach(() => vi.unstubAllGlobals());

function schematic() {
	let noConnected = true;
	let net = '';
	const pin = {
		getState_PinNumber: () => '46',
		getState_NoConnected: () => noConnected,
		getState_X: () => 100,
		getState_Y: () => 100,
		getState_Rotation: () => 0,
	};
	const openDocument = vi.fn();
	const createNetFlag = vi.fn(async (_kind: string, name: string, _x: number, _y: number, _rotation: number) => {
		net = name;
		return { getState_PrimitiveId: () => 'flag' };
	});
	const create = vi.fn(async (_line: number[], name?: string) => {
		if (noConnected)
			throw new Error('create failed!');
		net = name ?? '';
		return { getState_PrimitiveId: () => 'wire' };
	});
	vi.stubGlobal('eda', {
		dmt_Schematic: { getCurrentSchematicPageInfo: async () => ({ uuid: 'active' }) },
		dmt_EditorControl: { openDocument },
		sch_PrimitiveComponent: {
			getAll: async (type: string) => {
				if (type !== 'part')
					return [];
				return [{
					getState_Designator: () => 'U2',
					getState_PrimitiveId: () => 'u2',
				}, {
					getState_Designator: () => 'USBC1',
					getState_PrimitiveId: () => 'usb',
				}];
			},
			getAllPinsByPrimitiveId: async () => [pin],
			createNetFlag,
		},
		sch_PrimitivePin: {
			modify: async (_pin: unknown, update: { noConnected: boolean }) => {
				noConnected = update.noConnected;
				return pin;
			},
		},
		sch_PrimitiveWire: { getAll: async () => [], create },
		sch_Netlist: {
			getNetlist: async () => JSON.stringify({ components: {
				u2: { props: { Designator: 'U2' }, pinInfoMap: { 46: { net } } },
			} }),
		},
	});
	return { openDocument, create, createNetFlag, pin };
}

it('finds a designator on the active page without switching pages', async () => {
	const { openDocument } = schematic();
	await expect(openPageOf('USBC1')).resolves.toBe(true);
	expect(openDocument).not.toHaveBeenCalled();
});

it('clears the no-connect marker before wiring U2.46', async () => {
	const { pin, create } = schematic();
	await connectPin('U2', '46', 'CAN_TXD');
	expect(pin.getState_NoConnected()).toBe(false);
	expect(create).toHaveBeenCalledWith([100, 100, 120, 100], 'CAN_TXD');
});

it('restores the no-connect marker when creating the wire fails', async () => {
	const { pin, create } = schematic();
	create.mockRejectedValueOnce(new Error('create failed!'));
	await expect(connectPin('U2', '46', 'CAN_TXD')).rejects.toThrow('create failed!');
	expect(pin.getState_NoConnected()).toBe(true);
});

it('keeps a horizontal pin and routes into a downward ground symbol on the same isolated net', async () => {
	const { create, createNetFlag } = schematic();
	await connectPin('U2', '46', 'ISO_GND');
	expect(create).toHaveBeenCalledWith([100, 100, 120, 100, 120, 80], undefined);
	expect(createNetFlag).toHaveBeenCalledWith('Ground', 'ISO_GND', 120, 80, 0);
});
