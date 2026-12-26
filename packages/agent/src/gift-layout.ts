import type { Pt } from '@jlc-magpie/bricks';
import type { Board } from '@jlc-magpie/model';
import type { BrickLayout, BrickParts, BrickRoles } from './brick-layout';
import { layoutBricks } from './brick-layout';

const ROLES: BrickRoles = new Map([
	['usb', { category: 'power', place: { edge: { J1: 'plug' } } }],
	['strip', { category: 'light' }],
	['mcu', { category: 'mcu' }],
	['btn', { category: 'input' }],
	['buzzer', { category: 'sound' }],
	['ldo', { category: 'power' }],
	['shift', { category: 'interface' }],
]);

export interface GiftLayoutOptions {
	/** 灯离板边多远 */
	margin?: number;
	/** 印的字宽高比；不印字就不给 */
	textAspect?: number;
	/** 字最高多少 mm，放不下自动缩小 */
	textHeight?: number;
	/** 件和件之间留多少走线的空 */
	gap?: number;
}

export function layoutGift(board: Board, bricks: BrickParts, outline: Pt[], options: GiftLayoutOptions = {}): BrickLayout {
	return layoutBricks(board, bricks, ROLES, outline, {
		...options.margin !== undefined && { margin: options.margin },
		...options.gap !== undefined && { gap: options.gap },
		...options.textAspect && { title: { aspect: options.textAspect, height: options.textHeight ?? 9, min: 3 } },
		lights: 'ring',
	});
}
