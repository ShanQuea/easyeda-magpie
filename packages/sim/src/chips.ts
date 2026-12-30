export interface PinLimits {
	/** 给人看的名字 */
	name: string;
	/** 有哪些 GPIO */
	pins: number[];
	/** 只能当输入、也没有内部上下拉的 */
	inputOnly?: number[];
	/** 能读模拟量的 */
	adc: number[];
	/** 连着模组里的闪存，拿来用会死机 */
	flash?: number[];
	boot?: number;
	adcBase?: number;
	/** 不写 GPIO 编号的脚名 */
	names?: Record<string, number>;
}

const span = (...ranges: Array<number | [number, number]>) => ranges.flatMap(r => (typeof r === 'number' ? [r] : Array.from({ length: r[1] - r[0] + 1 }, (_, i) => r[0] + i)));
const serial = (tx: number, rx: number) => ({ TXD0: tx, U0TXD: tx, TXD: tx, TX: tx, TX0: tx, RXD0: rx, U0RXD: rx, RXD: rx, RX: rx, RX0: rx });

export const PIN_LIMITS: Record<string, PinLimits> = {
	'esp32': { name: 'ESP32', boot: 0, pins: span([0, 23], [25, 27], [32, 39]), inputOnly: span([34, 39]), adc: span(0, 2, 4, [12, 15], [25, 27], [32, 39]), flash: span([6, 11]), names: { ...serial(1, 3), SENSOR_VP: 36, VP: 36, SVP: 36, SENSOR_VN: 39, VN: 39, SVN: 39 } },
	'esp32-s2': { name: 'ESP32-S2', boot: 0, pins: span([0, 21], [26, 46]), inputOnly: [46], adc: span([1, 20]), flash: span([26, 32]), names: serial(43, 44) },
	'esp32-s3': { name: 'ESP32-S3', boot: 0, pins: span([0, 21], [26, 48]), adc: span([1, 20]), flash: span([26, 32]), names: serial(43, 44) },
	'esp32-c3': { name: 'ESP32-C3', boot: 9, pins: span([0, 21]), adc: span([0, 5]), flash: span([12, 17]), names: serial(21, 20) },
	'esp32-c6': { name: 'ESP32-C6', boot: 9, pins: span([0, 30]), adc: span([0, 6]), flash: span([24, 30]), names: serial(16, 17) },
	'rp2040': { name: 'RP2040', pins: span([0, 29]), adc: span([26, 29]), adcBase: 26 },
	'rp2350': { name: 'RP2350', pins: span([0, 29]), adc: span([26, 29]), adcBase: 26 },
	'rp2350b': { name: 'RP2350B', pins: span([0, 47]), adc: span([40, 47]), adcBase: 40 },
};

export function pinTrouble(limits: PinLimits | undefined, pin: number, use: 'in' | 'out' | 'adc', zh: boolean): string | undefined {
	if (!limits)
		return undefined;
	const { name } = limits;
	if (!limits.pins.includes(pin))
		return zh ? `${name} 没有 GPIO${pin}` : `the ${name} has no GPIO${pin}`;
	if (limits.flash?.includes(pin))
		return zh ? `${name} 的 GPIO${pin} 连着模组里的闪存，不能拿来用` : `GPIO${pin} of the ${name} is wired to the module's flash and cannot be used`;
	if (use === 'out' && limits.inputOnly?.includes(pin))
		return zh ? `${name} 的 GPIO${pin} 只能当输入` : `GPIO${pin} of the ${name} is input only`;
	if (use === 'adc' && !limits.adc.includes(pin)) {
		const runs: string[] = [];
		for (let i = 0; i < limits.adc.length;) {
			let j = i;
			while (limits.adc[j + 1] === limits.adc[j]! + 1)
				j++;
			runs.push(i === j ? `${limits.adc[i]}` : `${limits.adc[i]}–${limits.adc[j]}`);
			i = j + 1;
		}
		return zh ? `${name} 的 GPIO${pin} 不能读模拟量，能读的是 GPIO ${runs.join('、')}` : `GPIO${pin} of the ${name} cannot read analog values; use GPIO ${runs.join(', ')}`;
	}
	return undefined;
}
