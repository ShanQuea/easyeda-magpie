export interface Capability {
	value: number;
	/** 写在报告里的出处或说明 */
	note: string;
	verified: boolean;
}

const jlc = (value: number, note: string): Capability => ({ value, note, verified: true });
const typical = (value: number, note: string): Capability => ({ value, note, verified: false });

export const JLC_SOURCE = {
	pcb: 'https://jlcpcb.com/capabilities/pcb-capabilities',
	pcba: 'https://jlcpcb.com/capabilities/pcb-assembly-capabilities',
	fees: 'https://jlcpcb.com/help/article/PCB-Assembly-FAQs',
	checked: '2026-12-09',
};

export const JLC_CAPABILITIES = {
	track1oz: { twoLayer: jlc(0.10, 'Min track/space 1oz, 1-2 layer 0.10/0.10 mm'), multi: jlc(0.09, 'Min track/space 1oz, multilayer 0.09/0.09 mm') },
	track2oz: { twoLayer: jlc(0.16, 'Min track/space 2oz, 2-layer 0.16/0.16 mm'), multi: jlc(0.15, 'Min track/space 2oz, multilayer 0.15/0.15 mm') },
	padToTrack: jlc(0.10, 'Pad to track clearance (1oz) min 0.1 mm'),
	smdPadToPad: jlc(0.15, 'SMD pad to pad clearance (different nets) 0.15 mm'),
	minDrill: jlc(0.15, 'Min drill 0.15 mm for 2+ layers (0.1 mm only for board ≤1 mm with ENIG/OSP, extra cost)'),
	minDrillOneLayer: jlc(0.30, '1-layer drill 0.3–6.3 mm'),
	preferredViaDrill: jlc(0.20, 'Preferred min via hole 0.2 mm; 0.15/0.1 mm cost more'),
	minViaDiameter: jlc(0.25, 'Min via diameter 0.25 mm (hole 0.15 mm)'),
	viaRing: jlc(0.05, 'Via diameter should be 0.1 mm (0.15 mm preferred) larger than the hole'),
	pthRing: { twoLayer: jlc(0.18, 'PTH annular ring 2-layer 1oz: absolute min 0.18 mm, recommended 0.25 mm'), multi: jlc(0.15, 'PTH annular ring multilayer 1oz: absolute min 0.15 mm, recommended 0.20 mm') },
	pthRingRecommended: { twoLayer: jlc(0.25, 'PTH annular ring 2-layer recommended 0.25 mm'), multi: jlc(0.20, 'PTH annular ring multilayer recommended 0.20 mm') },
	minNpth: jlc(0.50, 'Min non-plated hole 0.5 mm'),
	viaHoleToHole: jlc(0.20, 'Via hole-to-hole spacing 0.2 mm'),
	padHoleToHole: jlc(0.45, 'Pad hole-to-hole spacing 0.45 mm'),
	copperToEdge: jlc(0.20, 'Copper clearance from routed board edges ≥0.2 mm (0.4 mm for V-cut)'),
	copperToVcut: jlc(0.40, 'Copper clearance from V-cut edges ≥0.4 mm'),
	/** 阻焊桥：焊盘间距小于这个就留不住阻焊 */
	maskDam: { green: jlc(0.10, 'Min pad spacing for a solder-mask dam 1oz: 0.10 mm (green/red/yellow/blue/purple)'), dark: jlc(0.13, 'Min pad spacing for a solder-mask dam 1oz: 0.13 mm (black/white)'), heavy: jlc(0.20, 'Min pad spacing for a solder-mask dam 2oz: 0.20 mm') },
	padToSilk: jlc(0.15, 'Min distance between pad and silkscreen 0.15 mm'),
	silkLine: jlc(0.15, 'Silkscreen min line width 0.15 mm'),
	silkText: jlc(1.0, 'Silkscreen min text height 1.0 mm (40 mil)'),
	minBoard: jlc(3, 'Min FR4 board 3 × 3 mm (castellated/plated edges 10 × 10 mm)'),
	maxBoard: { 1: [606, 510], 2: [670, 600], 4: [663, 593], 6: [656, 586] } as Record<number, [number, number]>,
	thicknesses: [0.4, 0.6, 0.8, 1.0, 1.2, 1.6, 2.0],
	maxLayers: 32,
	/** 经济型 PCBA */
	economic: {
		layers: [2, 4, 6],
		thickness: [0.8, 1.6] as [number, number],
		minBoard: jlc(10, 'Economic PCBA single board 10 × 10 mm – 470 × 500 mm'),
		maxBoard: [470, 500] as [number, number],
		minPackage: '0402',
		minPitch: jlc(0.40, 'Economic PCBA minimum IC pin spacing 0.4 mm'),
	},
	standard: {
		minBoard: jlc(70, 'Standard PCBA single board 70 × 70 mm – 460 × 500 mm (smaller boards need a panel with edge rails)'),
		maxBoard: [460, 500] as [number, number],
		minPitch: jlc(0.35, 'Standard PCBA minimum IC pin spacing 0.35 mm'),
	},
	smtToEdge: typical(3, 'Typical SMT conveyor clamp margin; JLC states Standard PCBA needs edge rails but publishes no number'),
	fiducial: jlc(1.0, 'Panel fiducials 1 mm on 5 mm tooling rails (Standard PCBA requires fiducials and edge rails)'),
	extendedFeeUsd: jlc(3, 'Economic PCBA: $3 per unique Extended part; Basic and Preferred Extended are free. Standard PCBA charges about $1.5 per unique part of any class'),
};

export function copperOz(mm: number | undefined): number {
	return mm ? Math.round(mm / 0.035 * 2) / 2 || 1 : 1;
}
