export type Mcu32 = 'stm32f103' | 'stm32f103xb' | 'stm32g030' | 'stm32g030x8' | 'ch32v003' | 'ch32v203' | 'ch32v203x6';

export interface Mcu32Spec {
	id: Mcu32;
	/** 给人看的名字 */
	label: string;
	core: 'm0' | 'm3' | 'rv32ec' | 'rv32imac';
	layout: 'g0' | 'f1';
	/** 字节 */
	flash: number;
	ram: number;
	/** 上电时的主频 */
	hz: number;
	hsi: number;
	hse: number;
	ports: number[];
	/** 外部中断线 0–15 的中断号 */
	exti: number[];
	/** DMA 通道 1 起的中断号 */
	dma: number[];
	adc: { irq: number; bits: number; pins: number[] };
	timers: Array<{ n: number; base: number; irq: number; compare?: number; dma: number[] }>;
	uarts: Array<{ base: number; irq: number; tx: number; rx: number }>;
	spis: Array<{ base: number; irq: number; tx: number; rx: number; mosi: number[] }>;
	i2cs: Array<{ base: number; irq: number; error: number; tx: number; rx: number; sda: number[]; scl: number[] }>;
	remap?: Array<{ n: number; shift: number; mask: number; pins: string[][] }>;
}

const span = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const [PA, PB, PC] = [0, 16, 32];

function f1(shift: number): Omit<Mcu32Spec, 'id' | 'label' | 'core' | 'flash' | 'ram'> {
	return {
		layout: 'f1',
		hz: 8e6,
		hsi: 8e6,
		hse: 8e6,
		ports: [0x40010800, 0x40010C00, 0x40011000, 0x40011400, 0x40011800],
		exti: [6, 7, 8, 9, 10, 23, 23, 23, 23, 23, 40, 40, 40, 40, 40, 40].map(n => n + shift),
		dma: span(11 + shift, 7),
		adc: { irq: 18 + shift, bits: 12, pins: [...span(PA, 8), PB, PB + 1, ...span(PC, 6)] },
		timers: [
			{ n: 1, base: 0x40012C00, irq: 25 + shift, compare: 27 + shift, dma: [5, 2, 3, 6, 4] },
			{ n: 2, base: 0x40000000, irq: 28 + shift, dma: [2, 5, 7, 1, 7] },
			{ n: 3, base: 0x40000400, irq: 29 + shift, dma: [3, 6, 0, 2, 3] },
			{ n: 4, base: 0x40000800, irq: 30 + shift, dma: [7, 1, 4, 5, 0] },
		],
		uarts: [
			{ base: 0x40013800, irq: 37 + shift, tx: 4, rx: 5 },
			{ base: 0x40004400, irq: 38 + shift, tx: 7, rx: 6 },
			{ base: 0x40004800, irq: 39 + shift, tx: 2, rx: 3 },
		],
		spis: [
			{ base: 0x40013000, irq: 35 + shift, tx: 3, rx: 2, mosi: [PA + 7, PB + 5] },
			{ base: 0x40003800, irq: 36 + shift, tx: 5, rx: 4, mosi: [PB + 15] },
		],
		i2cs: [
			{ base: 0x40005400, irq: 31 + shift, error: 32 + shift, tx: 6, rx: 7, sda: [PB + 7, PB + 9], scl: [PB + 6, PB + 8] },
			{ base: 0x40005800, irq: 33 + shift, error: 34 + shift, tx: 4, rx: 5, sda: [PB + 11], scl: [PB + 10] },
		],
		remap: [
			{ n: 1, shift: 6, mask: 3, pins: [['PA8', 'PA9', 'PA10', 'PA11', 'PB13', 'PB14', 'PB15'], ['PA8', 'PA9', 'PA10', 'PA11', 'PA7', 'PB0', 'PB1'], ['PA8', 'PA9', 'PA10', 'PA11', 'PB13', 'PB14', 'PB15'], ['PE9', 'PE11', 'PE13', 'PE14', 'PE8', 'PE10', 'PE12']] },
			{ n: 2, shift: 8, mask: 3, pins: [['PA0', 'PA1', 'PA2', 'PA3'], ['PA15', 'PB3', 'PA2', 'PA3'], ['PA0', 'PA1', 'PB10', 'PB11'], ['PA15', 'PB3', 'PB10', 'PB11']] },
			{ n: 3, shift: 10, mask: 3, pins: [['PA6', 'PA7', 'PB0', 'PB1'], ['PA6', 'PA7', 'PB0', 'PB1'], ['PB4', 'PB5', 'PB0', 'PB1'], ['PC6', 'PC7', 'PC8', 'PC9']] },
			{ n: 4, shift: 12, mask: 1, pins: [['PB6', 'PB7', 'PB8', 'PB9'], ['PD12', 'PD13', 'PD14', 'PD15']] },
		],
	};
}

const g030: Omit<Mcu32Spec, 'id' | 'label' | 'flash'> = {
	core: 'm0',
	layout: 'g0',
	ram: 0x2000,
	hz: 16e6,
	hsi: 16e6,
	hse: 8e6,
	ports: [0x50000000, 0x50000400, 0x50000800, 0x50000C00, 0, 0x50001400],
	exti: [5, 5, 6, 6, ...Array.from<number>({ length: 12 }).fill(7)],
	dma: [9, 10, 10, 11, 11],
	adc: { irq: 12, bits: 12, pins: [...span(PA, 8), PB, PB + 1, PB + 2, PB + 10, -1, -1, -1, PA + 11, PA + 12, PA + 13, PA + 14] },
	timers: [
		{ n: 1, base: 0x40012C00, irq: 13, compare: 14, dma: [25, 20, 21, 22, 23] },
		{ n: 3, base: 0x40000400, irq: 16, dma: [37, 32, 33, 34, 35] },
		{ n: 14, base: 0x40002000, irq: 19, dma: [] },
		{ n: 16, base: 0x40014400, irq: 21, dma: [46, 44] },
		{ n: 17, base: 0x40014800, irq: 22, dma: [49, 47] },
	],
	uarts: [{ base: 0x40013800, irq: 27, tx: 51, rx: 50 }, { base: 0x40004400, irq: 28, tx: 53, rx: 52 }],
	spis: [
		{ base: 0x40013000, irq: 25, tx: 17, rx: 16, mosi: [PA + 2, PA + 7, PA + 12, PB + 5] },
		{ base: 0x40003800, irq: 26, tx: 19, rx: 18, mosi: [PA + 10, PB + 11, PB + 15] },
	],
	i2cs: [
		{ base: 0x40005400, irq: 23, error: 23, tx: 11, rx: 10, sda: [PA + 10, PB + 7, PB + 9], scl: [PA + 9, PB + 6, PB + 8] },
		{ base: 0x40005800, irq: 24, error: 24, tx: 13, rx: 12, sda: [PA + 12, PB + 11, PB + 14], scl: [PA + 11, PB + 10, PB + 13] },
	],
};

const all: Mcu32Spec[] = [
	{ id: 'stm32g030', label: 'STM32G030x6', flash: 0x8000, ...g030 },
	{ id: 'stm32g030x8', label: 'STM32G030x8', flash: 0x10000, ...g030 },
	{ id: 'stm32f103', label: 'STM32F103C8', core: 'm3', flash: 0x10000, ram: 0x5000, ...f1(0) },
	{ id: 'stm32f103xb', label: 'STM32F103xB', core: 'm3', flash: 0x20000, ram: 0x5000, ...f1(0) },
	{ id: 'ch32v203', label: 'CH32V203C8', core: 'rv32imac', flash: 0x10000, ram: 0x5000, ...f1(16) },
	{ id: 'ch32v203x6', label: 'CH32V203x6', core: 'rv32imac', flash: 0x8000, ram: 0x2800, ...f1(16) },
	{
		id: 'ch32v003',
		label: 'CH32V003',
		core: 'rv32ec',
		layout: 'f1',
		flash: 0x4000,
		ram: 0x800,
		hz: 8e6,
		hsi: 24e6,
		hse: 24e6,
		ports: [0x40010800, 0, 0x40011000, 0x40011400],
		exti: Array.from<number>({ length: 16 }).fill(20),
		dma: span(22, 7),
		adc: { irq: 29, bits: 10, pins: [2, 1, 36, 50, 51, 53, 54, 52] },
		timers: [{ n: 1, base: 0x40012C00, irq: 35, compare: 37, dma: [5, 2, 3, 6, 4] }, { n: 2, base: 0x40000000, irq: 38, dma: [2, 5, 7, 1, 7] }],
		uarts: [{ base: 0x40013800, irq: 32, tx: 4, rx: 5 }],
		spis: [{ base: 0x40013000, irq: 33, tx: 3, rx: 2, mosi: [38] }],
		i2cs: [{ base: 0x40005400, irq: 30, error: 31, tx: 6, rx: 7, sda: [33, 48, 38], scl: [34, 49, 37] }],
		remap: [
			{ n: 1, shift: 6, mask: 3, pins: [['PD2', 'PA1', 'PC3', 'PC4', 'PD0', 'PA2', 'PD1'], ['PC6', 'PC7', 'PC0', 'PD3', 'PC3', 'PC4', 'PD1'], ['PD2', 'PA1', 'PC3', 'PC4', 'PD0', 'PA2', 'PD1'], ['PC4', 'PC7', 'PC5', 'PD4', 'PC3', 'PD2', 'PC6']] },
			{ n: 2, shift: 8, mask: 3, pins: [['PD4', 'PD3', 'PC0', 'PD7'], ['PC5', 'PC2', 'PD2', 'PC1'], ['PC1', 'PD3', 'PC0', 'PD7'], ['PC1', 'PC7', 'PD6', 'PD5']] },
		],
	},
];

export const MCU32: Record<Mcu32, Mcu32Spec> = Object.fromEntries(all.map(s => [s.id, s])) as Record<Mcu32, Mcu32Spec>;

export const isMcu32 = (chip: string | undefined): chip is Mcu32 => !!chip && Object.hasOwn(MCU32, chip);

export function mcu32Of(text: string): Mcu32 | undefined {
	const [, stm, , size] = /STM32(F103|G030)([A-Z])([468B])/i.exec(text) ?? [];
	if (stm?.toUpperCase() === 'F103')
		return size?.toUpperCase() === 'B' ? 'stm32f103xb' : size === '8' ? 'stm32f103' : undefined;
	if (stm)
		return size === '8' ? 'stm32g030x8' : size === '6' ? 'stm32g030' : undefined;
	if (/CH32V003/i.test(text))
		return 'ch32v003';
	const v203 = /CH32V203[A-Z](\d)/i.exec(text)?.[1];
	return v203 === '8' ? 'ch32v203' : v203 === '6' ? 'ch32v203x6' : undefined;
}
