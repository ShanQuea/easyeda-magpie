import { defineRule } from '../engine/types';

/** USB 插座上的 D+ 脚 */
const DP_PIN = /^(?:D\+|DP\d?|USB_?DP)$/i;
const STM32 = /^STM32/i;
const EMPTY_CHECK = /^STM32(?:G0|C0|U0|L01|L02|L4[1-6]|F04|F070.6|WB)/i;
const BOOT0 = /BOOT0/i;

export default defineRule({
	id: 'USB-003',
	category: 'interface',
	severity: 'warning',
	title: {
		zh: 'STM32 从 USB 烧程序要能拉高 BOOT0',
		en: 'Flashing an STM32 over USB needs a way to raise BOOT0',
	},
	description: {
		zh: 'STM32 自带的 USB 下载程序要在上电或复位时 BOOT0 为高才会启动。BOOT0 只接了下拉、没有按键或跳线，插上 USB 电脑认不到下载口，新板子第一次就烧不进去，只能另接烧录器。',
		en: 'The built-in USB bootloader of an STM32 starts only when BOOT0 is high at power-up or reset. With just a pull-down and no button or jumper, the computer never sees the bootloader and a new board cannot be flashed over USB, only with a debug probe.',
	},
	basis: {
		kind: 'vendor',
		source: 'ST AN2606《STM32 系统存储器启动模式》：各系列进入 bootloader 的条件',
		caveat: { zh: '程序里自己跳转到下载程序、或者只打算用烧录器烧的板子可以不管', en: 'Ignore if the firmware jumps to the bootloader itself or the board is only flashed with a probe' },
	},
	defaults: {},
	messages: {
		stuck: {
			zh: '{ic}（{mpn}）的 USB 接到了 {conn}，但 BOOT0 拉不高，新板子没法从 USB 烧第一次程序。在 BOOT0 和 3.3V 之间加一个按键（保留下拉电阻）：按住它再插 USB 就进下载模式',
			en: '{ic} ({mpn}) has USB on {conn} but nothing can raise BOOT0, so a new board cannot be flashed over USB. Add a button from BOOT0 to 3.3V (keep the pull-down): hold it while plugging in USB to enter the bootloader',
		},
	},
	run({ snapshot, get, report }) {
		const topo = get('topology');
		for (const ic of snapshot.components) {
			if (ic.kind !== 'ic' || !STM32.test(ic.mpn ?? '') || EMPTY_CHECK.test(ic.mpn!))
				continue;
			const boot = ic.pins.find(p => BOOT0.test(p.name));
			if (!boot)
				continue;
			const own = new Set(ic.pins.flatMap(p => p.net ?? []));
			const conn = snapshot.components.find(c => c.kind === 'connector' && c.pins.some(p => p.net && DP_PIN.test(p.name)
				&& (own.has(p.net) || topo.componentsOn(p.net).some(r => r.kind === 'resistor' && (r.value?.value ?? 0) < 100 && own.has(topo.otherEnd(r, p.net!) ?? '')))));
			if (!conn)
				continue;
			const others = boot.net ? topo.componentsOn(boot.net).filter(c => c !== ic) : [];
			const held = !boot.net || topo.isGround(boot.net) || others.every(c => (c.kind === 'resistor' || c.kind === 'capacitor') && topo.isGround(topo.otherEnd(c, boot.net!) ?? ''));
			if (held)
				report({ message: 'stuck', confidence: 'computed', refs: [ic.ref, conn.ref], nets: boot.net ? [boot.net] : [], params: { ic: ic.ref, mpn: ic.mpn!, conn: conn.ref } });
		}
	},
});
