import type { BrickLookup, DesignInput, DesignPlan } from './plan';
import type { SignalPort } from './types';

const clean = (text: string) => text.replace(/[^\w.-]/g, '_').slice(0, 40);

export interface SelfTest {
	program: string;
	/** 程序里自己判断对错的项目 */
	checks: string[];
	/** 要人看、听的（灯亮了吗、响了吗） */
	look: string[];
}

export function selfTest(design: DesignInput, plan: DesignPlan, lookup: BrickLookup, code: string): SelfTest | undefined {
	const brickOf = new Map([...design.instances, ...plan.added].map(i => [i.id, lookup(i.brick)]));
	const mcu = plan.assignments[0]?.mcu;
	if (!mcu || !brickOf.get(mcu)?.firmware?.micropython || plan.assignments.some(a => a.mcu !== mcu))
		return undefined;
	const lines: string[] = [];
	const checks: string[] = [];
	const look: string[] = [];
	const check = (name: string, test: string) => {
		checks.push(name);
		lines.push(`check(${JSON.stringify(name)}, ${test})`);
	};
	const ports = new Map<string, { inst: string; port: SignalPort; pins: Record<string, number> }>();
	for (const a of plan.assignments) {
		const [inst, name, role] = a.to.split('.') as [string, string, string?];
		const port = brickOf.get(inst)?.ports[name];
		if (port?.kind !== 'signal')
			continue;
		const entry = ports.get(`${inst}.${name}`) ?? { inst, port, pins: {} };
		entry.pins[role ?? Object.keys(port.nets)[0] ?? 'IO'] = a.gpio;
		ports.set(`${inst}.${name}`, entry);
	}
	const buses = new Set<string>();
	const count = (id: string) => design.instances.find(i => i.id === id)?.count ?? brickOf.get(id)?.count?.default ?? 1;
	for (const [name, { inst, port, pins }] of ports) {
		const label = clean(name);
		if (port.protocol === 'i2c' && pins.SDA !== undefined && pins.SCL !== undefined) {
			const bus = `${pins.SDA}_${pins.SCL}`;
			if (!buses.has(bus)) {
				buses.add(bus);
				lines.push(`bus_${bus} = scan(${pins.SDA}, ${pins.SCL})`);
			}
			if (port.address?.length)
				check(label, `any(a in bus_${bus} for a in (${port.address.join(', ')},))`);
			continue;
		}
		const pin = Object.values(pins)[0];
		if (pin === undefined)
			continue;
		if (port.protocol === 'ws2812') {
			look.push(label);
			lines.push(`lights(${pin}, ${count(inst)})`);
		}
		else if (port.protocol === 'adc') {
			check(label, `moves(${pin})`);
		}
		else if (port.direction === 'od' || port.direction === 'out') {
			check(label, `pressed(${pin}, ${JSON.stringify(label)})`);
		}
		else if (port.direction === 'in') {
			look.push(label);
			lines.push(`pulse(${pin}, ${JSON.stringify(label)})`);
		}
	}
	if (!checks.length)
		return undefined;
	return {
		checks,
		look,
		program: `# 灵鹊自检程序：跑完把最后一行 MAGPIE- 开头的字复制回灵鹊
import machine, time, ubinascii, hashlib
CODE = ${JSON.stringify(clean(code))}
result = []

def check(name, good):
    result.append('1' if good else '0')
    print('OK  ' if good else 'BAD ', name)

def scan(sda, scl):
    bus = machine.SoftI2C(sda=machine.Pin(sda), scl=machine.Pin(scl), freq=100000)
    found = bus.scan()
    print('I2C', [hex(a) for a in found])
    return found

def moves(pin):
    # 量得到东西：不是死死贴着 0 或者满格
    adc = machine.ADC(machine.Pin(pin))
    if hasattr(machine.ADC, 'ATTN_11DB'):
        adc.atten(machine.ADC.ATTN_11DB)
    values = []
    for _ in range(20):
        values.append(adc.read_u16())
        time.sleep_ms(20)
    mid = sorted(values)[10]
    print('ADC', pin, mid)
    return 200 < mid < 65300

def pressed(pin, name):
    print('>> 15 秒内按一下 / 转一下', name)
    p = machine.Pin(pin, machine.Pin.IN, machine.Pin.PULL_UP)
    first = p.value()
    end = time.ticks_add(time.ticks_ms(), 15000)
    while time.ticks_diff(end, time.ticks_ms()) > 0:
        if p.value() != first:
            return True
        time.sleep_ms(2)
    return False

def pulse(pin, name):
    print('>> 看、听', name)
    p = machine.PWM(machine.Pin(pin), freq=2000, duty_u16=0)
    for _ in range(3):
        p.duty_u16(32768)
        time.sleep_ms(250)
        p.duty_u16(0)
        time.sleep_ms(250)
    p.deinit()

def lights(pin, n):
    print('>> 看灯：红、绿、蓝各亮一次，每颗都要亮')
    import neopixel
    np = neopixel.NeoPixel(machine.Pin(pin), n)
    for c in ((40, 0, 0), (0, 40, 0), (0, 0, 40), (0, 0, 0)):
        np.fill(c)
        np.write()
        time.sleep_ms(700)

${lines.join('\n')}
bits = ''.join(result)
chip = ubinascii.hexlify(machine.unique_id()).decode()
mark = ubinascii.hexlify(hashlib.sha256((CODE + chip + bits).encode()).digest()).decode()[:12]
print('MAGPIE-' + chip + '-' + bits + '-' + mark)
`,
	};
}

/** 回执对不对得上口令，每项是不是都过了 */
export async function testReceipt(code: string, receipt: string): Promise<{ chip: string; passed: boolean } | undefined> {
	const [, chip, bits, mark] = /^MAGPIE-([\da-f]{8,32})-([01]{1,64})-([\da-f]{12})$/.exec(receipt.trim()) ?? [];
	if (!chip || !bits || !mark)
		return undefined;
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clean(code) + chip + bits)));
	const want = [...digest].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
	return want === mark ? { chip, passed: !bits.includes('0') } : undefined;
}
