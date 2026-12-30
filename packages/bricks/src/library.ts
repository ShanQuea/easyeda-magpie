import type { Brick, BrickCategory, BrickStatus } from './types';
import i2cPullup from '../library/bus.i2c-pullup.json';
import oled from '../library/display.oled-i2c-header.json';
import tft from '../library/display.tft-spi-header.json';
import button from '../library/input.button.json';
import knob from '../library/input.knob.json';
import levelShift from '../library/interface.level-shift-5v.json';
import relay from '../library/interface.relay-5v.json';
import led from '../library/light.led.json';
import ws2812 from '../library/light.ws2812-2020.json';
import atmega328p from '../library/mcu.atmega328p-uno.json';
import ch32v003 from '../library/mcu.ch32v003.json';
import ch32v203 from '../library/mcu.ch32v203.json';
import esp32c3 from '../library/mcu.esp32-c3-mini.json';
import esp32s3 from '../library/mcu.esp32-s3.json';
import rp2040 from '../library/mcu.rp2040-min.json';
import stm32f103 from '../library/mcu.stm32f103.json';
import stm32g030 from '../library/mcu.stm32g030.json';
import servo from '../library/motor.servo-header.json';
import vibration from '../library/motor.vibration.json';
import ldo from '../library/power.ldo-3v3.json';
import usbc from '../library/power.usb-c-5v.json';
import aht20 from '../library/sensor.aht20.json';
import as5600 from '../library/sensor.as5600.json';
import dht11 from '../library/sensor.dht11.json';
import light from '../library/sensor.light.json';
import mpu6050 from '../library/sensor.mpu6050.json';
import pir from '../library/sensor.pir-header.json';
import ultrasonic from '../library/sensor.ultrasonic-header.json';
import buzzer from '../library/sound.buzzer.json';
import { validateBrick } from './validate';

export const BUILTIN_FILES: Record<string, unknown> = {
	'bus.i2c-pullup.json': i2cPullup,
	'display.oled-i2c-header.json': oled,
	'display.tft-spi-header.json': tft,
	'input.button.json': button,
	'input.knob.json': knob,
	'interface.level-shift-5v.json': levelShift,
	'interface.relay-5v.json': relay,
	'light.led.json': led,
	'light.ws2812-2020.json': ws2812,
	'mcu.atmega328p-uno.json': atmega328p,
	'mcu.ch32v003.json': ch32v003,
	'mcu.ch32v203.json': ch32v203,
	'mcu.esp32-c3-mini.json': esp32c3,
	'mcu.esp32-s3.json': esp32s3,
	'mcu.rp2040-min.json': rp2040,
	'mcu.stm32f103.json': stm32f103,
	'mcu.stm32g030.json': stm32g030,
	'motor.servo-header.json': servo,
	'motor.vibration.json': vibration,
	'power.ldo-3v3.json': ldo,
	'power.usb-c-5v.json': usbc,
	'sensor.aht20.json': aht20,
	'sensor.as5600.json': as5600,
	'sensor.dht11.json': dht11,
	'sensor.light.json': light,
	'sensor.mpu6050.json': mpu6050,
	'sensor.pir-header.json': pir,
	'sensor.ultrasonic-header.json': ultrasonic,
	'sound.buzzer.json': buzzer,
};

const STATUS_RANK: Record<BrickStatus, number> = { 'official': 0, 'board-verified': 1, 'community': 2, 'draft': 3 };

export interface BrickQuery {
	text?: string;
	category?: BrickCategory;
	minStatus?: BrickStatus;
}

export class BrickLibrary {
	private bricks = new Map<string, Brick>();
	readonly rejected = new Map<string, string[]>();

	constructor(sources: Record<string, unknown> = {}) {
		for (const [name, value] of Object.entries(sources))
			this.add(value, name);
	}

	/** 装一块积木；不合格返回问题清单，不装 */
	add(value: unknown, source = 'brick'): string[] {
		const problems = validateBrick(value);
		if (problems.length) {
			this.rejected.set(source, problems);
			return problems;
		}
		const brick = value as Brick;
		this.bricks.set(brick.id, brick);
		return [];
	}

	get(id: string): Brick | undefined {
		return this.bricks.get(id);
	}

	all(): Brick[] {
		return [...this.bricks.values()];
	}

	find(query: BrickQuery = {}): Brick[] {
		const words = (query.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
		const max = STATUS_RANK[query.minStatus ?? 'draft'];
		return this.all()
			.filter(b => !query.category || b.category === query.category)
			.filter(b => STATUS_RANK[b.status] <= max)
			.map((b) => {
				const strong = [b.id, b.name.zh, b.name.en, ...b.tags ?? [], ...b.parts.map(p => p.lcsc)].join(' ').toLowerCase();
				const weak = [b.summary.zh, b.summary.en].join(' ').toLowerCase();
				const score = words.reduce((sum, w) => sum + (strong.includes(w) ? 3 : weak.includes(w) ? 1 : 0), 0);
				return { b, score };
			})
			.filter(x => !words.length || x.score > 0)
			.sort((a, b) => b.score - a.score || STATUS_RANK[a.b.status] - STATUS_RANK[b.b.status] || a.b.id.localeCompare(b.b.id))
			.map(x => x.b);
	}
}

let builtin: BrickLibrary | undefined;
export function builtinLibrary(): BrickLibrary {
	builtin ??= new BrickLibrary(BUILTIN_FILES);
	return builtin;
}
