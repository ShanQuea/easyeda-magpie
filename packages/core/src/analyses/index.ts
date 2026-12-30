import type { AnalysisFn, AnalysisId } from '../engine/types';
import { layout } from './layout';
import { leds } from './leds';
import { loads } from './loads';
import { rails } from './rails';
import { regulators } from './regulators';
import { topology } from './topology';

export const analyses: { [K in AnalysisId]: AnalysisFn<K> } = {
	topology,
	regulators,
	rails,
	leds,
	loads,
	layout,
};

export type { Layout, PlacedPad } from './layout';
export { atNarrowPad, distance, ipc2221, NECK_REACH, trackLength } from './layout';
export type { LedPath } from './leds';
export type { Load, PowerBudget, RailLoad } from './loads';
export type { Rail, Rails } from './rails';
export { voltageFromNetName } from './rails';
export type { Divider, Regulator } from './regulators';
export type { Stackup } from './stackup';
export { edgeCoupledZdiff, microstripZ0, stackupOf, widthForCurrent, widthForZdiff } from './stackup';
export type { PinRef, Topology } from './topology';
