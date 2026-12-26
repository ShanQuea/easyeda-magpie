import type { BoardBuilt, BuildStage } from './brick-build';
import type { ToolContext } from './tools';
import { giftDesign } from '@jlc-magpie/bricks';
import { BoardBuildError, BUILD_STAGES, buildBoard, textAspect } from './brick-build';
import { brickRefs } from './brick-tools';
import { layoutGift } from './gift-layout';

export type GiftStage = BuildStage;
export const GIFT_STAGES = BUILD_STAGES;
export { BoardBuildError as GiftBuildError };
export type GiftBuilt = BoardBuilt;

export interface GiftSpec {
	shape: string;
	width: number;
	height?: number;
	image?: string;
	leds: number;
	sound?: boolean;
	text: string;
}

export function buildGift(ctx: ToolContext, spec: GiftSpec, onStage?: (stage: GiftStage, state: 'active' | 'done') => void, signal?: AbortSignal): Promise<GiftBuilt> {
	return buildBoard(ctx, {
		design: giftDesign({ leds: spec.leds, sound: spec.sound }),
		shape: spec.shape,
		width: spec.width,
		...spec.height && { height: spec.height },
		...spec.image && { image: spec.image },
		...spec.text && { title: spec.text },
		arrange: outline => layoutGift(ctx.workspace.snapshot!.board!, brickRefs(ctx.workspace), outline, { ...spec.text && { textAspect: textAspect(spec.text) } }),
	}, onStage, signal);
}
