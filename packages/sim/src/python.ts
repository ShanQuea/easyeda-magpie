const SIM_TIME = `import simhw

def ticks_ms():
    return int(simhw.now())

def ticks_us():
    return int(simhw.now() * 1000)

def ticks_cpu():
    return int(simhw.now() * 1000)

def ticks_add(t, delta):
    return t + delta

def ticks_diff(a, b):
    return a - b

def time():
    return simhw.epoch() // 1000

def time_ns():
    return simhw.epoch() * 1000000

def localtime(secs=None):
    import time as _t
    return _t.localtime(time() if secs is None else secs)

gmtime = localtime

def mktime(t):
    import time as _t
    return _t.mktime(t)

async def _service():
    if simhw.stopped():
        raise KeyboardInterrupt
    import machine
    for r in machine._service():
        if r is not None and hasattr(r, 'send'):
            await r

async def _pause(ms):
    # 分小段睡，中间照顾中断和定时器，按键不用等一整段 sleep
    left = ms
    while True:
        step = 20 if left > 20 else left
        if step > 0:
            await simhw.sleep(step)
        await _service()
        left -= step
        if left <= 0:
            break

async def sleep_ms(ms):
    await _pause(ms)

async def sleep_us(us):
    await _pause(us / 1000)

async def sleep(s):
    await _pause(s * 1000)

async def _new(cls, *args, **kw):
    # 构造函数里要等一等的类：先造出来，再等它的初始化跑完
    o = object.__new__(cls)
    await o.__sim_init__(*args, **kw)
    return o

async def _wait(x):
    # 同名的方法有的要等、有的不用等
    return (await x) if hasattr(x, 'send') else x

async def _yield():
    p = simhw.pause()
    if p:
        await p
    await _service()
`;

const MACHINE = `import simhw
import sys

_watch = []
_timers = []

def _pin_id(p):
    if isinstance(p, Pin):
        return p.id
    if isinstance(p, int):
        return p
    s = str(p).upper()
    for prefix in ('GPIO', 'IO', 'D', 'P'):
        if s.startswith(prefix):
            s = s[len(prefix):]
    return int(s)

def _check(id, use):
    why = simhw.pin_check(id, use)
    if why:
        raise ValueError(why)

class Pin:
    IN = 1
    OUT = 3
    OPEN_DRAIN = 7
    ALT = 2
    PULL_UP = 2
    PULL_DOWN = 1
    PULL_HOLD = 4
    IRQ_FALLING = 2
    IRQ_RISING = 1
    IRQ_LOW_LEVEL = 4
    IRQ_HIGH_LEVEL = 5
    WAKE_LOW = 4
    WAKE_HIGH = 5
    DRIVE_0 = 0
    DRIVE_1 = 1
    DRIVE_2 = 2
    DRIVE_3 = 3

    def __init__(self, id, mode=-1, pull=-1, value=None, **kw):
        self.id = _pin_id(id)
        self._mode = mode
        self._pull = pull
        _check(self.id, 'in')
        self.init(mode, pull, value)

    def init(self, mode=-1, pull=-1, value=None, **kw):
        if mode != -1 and mode is not None:
            self._mode = mode
        if pull != -1:
            self._pull = pull
        if self._mode in (3, 7):
            _check(self.id, 'out')
        simhw.pin_mode(self.id, self._mode if self._mode is not None else -1, self._pull if self._pull is not None else -1)
        if value is not None:
            self.value(value)

    def value(self, v=None):
        if v is None:
            return simhw.pin_read(self.id)
        simhw.pin_write(self.id, 1 if v else 0)

    def __call__(self, v=None):
        return self.value(v)

    def on(self):
        self.value(1)

    def off(self):
        self.value(0)

    def high(self):
        self.value(1)

    def low(self):
        self.value(0)

    def toggle(self):
        self.value(0 if simhw.pin_read(self.id) else 1)

    def mode(self, m=None):
        if m is None:
            return self._mode
        self.init(m)

    def pull(self, p=None):
        if p is None:
            return self._pull
        self.init(pull=p)

    def irq(self, handler=None, trigger=3, **kw):
        global _watch
        _watch = [w for w in _watch if w[0].id != self.id]
        if handler is not None:
            _watch.append((self, handler, trigger))
            simhw.pin_edges(self.id)
        return None

    def __repr__(self):
        return 'Pin(%d)' % self.id

class Signal:
    def __init__(self, pin, *args, invert=False, **kw):
        self._pin = pin if isinstance(pin, Pin) else Pin(pin, *args, **kw)
        self._invert = invert

    def value(self, v=None):
        if v is None:
            return self._pin.value() ^ (1 if self._invert else 0)
        self._pin.value((1 if v else 0) ^ (1 if self._invert else 0))

    def __call__(self, v=None):
        return self.value(v)

    def on(self):
        self.value(1)

    def off(self):
        self.value(0)

class PWM:
    def __init__(self, dest, freq=None, duty=None, duty_u16=None, duty_ns=None, invert=False, **kw):
        self._id = _pin_id(dest)
        _check(self._id, 'out')
        self._freq = freq or 5000
        self._duty = 0
        self._invert = invert
        if duty is not None:
            self._duty = duty * 64
        if duty_u16 is not None:
            self._duty = duty_u16
        if duty_ns is not None:
            self._duty = int(duty_ns * self._freq * 65535 // 1000000000)
        self._send()

    def init(self, freq=None, duty=None, duty_u16=None, duty_ns=None, **kw):
        self.__init__(self._id, freq or self._freq, duty, duty_u16, duty_ns)

    def _send(self):
        d = max(0, min(65535, self._duty))
        simhw.pwm(self._id, self._freq, (65535 - d if self._invert else d) / 65535)

    def freq(self, f=None):
        if f is None:
            return self._freq
        self._freq = f
        self._send()

    def duty(self, d=None):
        if d is None:
            return self._duty // 64
        self._duty = d * 64
        self._send()

    def duty_u16(self, d=None):
        if d is None:
            return self._duty
        self._duty = d
        self._send()

    def duty_ns(self, ns=None):
        if ns is None:
            return int(self._duty * 1000000000 // (self._freq * 65535))
        self._duty = int(ns * self._freq * 65535 // 1000000000)
        self._send()

    def deinit(self):
        self._duty = 0
        self._send()

class ADC:
    ATTN_0DB = 0
    ATTN_2_5DB = 1
    ATTN_6DB = 2
    ATTN_11DB = 3
    WIDTH_9BIT = 9
    WIDTH_10BIT = 10
    WIDTH_11BIT = 11
    WIDTH_12BIT = 12

    def __init__(self, pin, atten=None, **kw):
        self._id = simhw.adc_pin(pin) if isinstance(pin, int) else _pin_id(pin)
        _check(self._id, 'adc')
        simhw.pin_mode(self._id, -2, -1)

    def read_u16(self):
        return int(simhw.adc(self._id))

    def read(self):
        return self.read_u16() >> 4

    def read_uv(self):
        return int(self.read_u16() * 3300000 // 65535)

    def atten(self, a):
        pass

    def width(self, w):
        pass

ADCBlock = ADC

def _hex(buf):
    return bytes(buf).hex()

class I2C:
    def __init__(self, id=0, *args, scl=None, sda=None, freq=400000, **kw):
        self._freq = freq

    def init(self, *args, **kw):
        pass

    def deinit(self):
        pass

    def scan(self):
        return list(simhw.i2c_scan())

    def writeto(self, addr, buf, stop=True):
        n = simhw.i2c_write(addr, _hex(buf))
        if n < 0:
            raise OSError(19)
        return n

    def writevto(self, addr, vector, stop=True):
        return self.writeto(addr, b''.join(bytes(v) for v in vector), stop)

    def readfrom(self, addr, nbytes, stop=True):
        data = simhw.i2c_read(addr, nbytes)
        if data is None:
            raise OSError(19)
        return bytes.fromhex(data)

    def readfrom_into(self, addr, buf, stop=True):
        data = self.readfrom(addr, len(buf))
        for i in range(len(buf)):
            buf[i] = data[i]

    def writeto_mem(self, addr, memaddr, buf, addrsize=8):
        head = bytes([memaddr >> 8, memaddr & 255]) if addrsize == 16 else bytes([memaddr & 255])
        self.writeto(addr, head + bytes(buf))

    def readfrom_mem(self, addr, memaddr, nbytes, addrsize=8):
        head = bytes([memaddr >> 8, memaddr & 255]) if addrsize == 16 else bytes([memaddr & 255])
        self.writeto(addr, head, False)
        return self.readfrom(addr, nbytes)

    def readfrom_mem_into(self, addr, memaddr, buf, addrsize=8):
        data = self.readfrom_mem(addr, memaddr, len(buf), addrsize)
        for i in range(len(buf)):
            buf[i] = data[i]

    def start(self):
        raise OSError('bit-level I2C is not simulated')

    stop = start
    readinto = start
    write = start

SoftI2C = I2C

class SPI:
    MSB = 0
    LSB = 1

    def __init__(self, id=-1, *args, sck=None, mosi=None, miso=None, **kw):
        self._sck = self._mosi = -1
        self.init(sck=sck, mosi=mosi)

    def init(self, *args, sck=None, mosi=None, **kw):
        if sck is not None:
            self._sck = _pin_id(sck)
            _check(self._sck, 'out')
        if mosi is not None:
            self._mosi = _pin_id(mosi)
            _check(self._mosi, 'out')

    def deinit(self):
        pass

    def write(self, buf):
        simhw.spi_write(self._sck, self._mosi, _hex(buf))

    def read(self, n, write=0):
        return bytes(n)

    def readinto(self, buf, write=0):
        return None

    def write_readinto(self, out, into):
        self.write(out)

SoftSPI = SPI

class UART:
    def __init__(self, id=0, baudrate=115200, **kw):
        self._id = id

    def init(self, *args, **kw):
        pass

    def deinit(self):
        pass

    def any(self):
        return 0

    def read(self, n=-1):
        return None

    def readline(self):
        return None

    def readinto(self, buf, n=-1):
        return None

    def write(self, buf):
        simhw.uart(self._id, _hex(buf if not isinstance(buf, str) else buf.encode()))
        return len(buf)

class Timer:
    ONE_SHOT = 0
    PERIODIC = 1

    def __init__(self, id=-1, **kw):
        self._cb = None
        if kw:
            self.init(**kw)

    def init(self, mode=1, period=-1, freq=-1, callback=None, tick_hz=1000, **kw):
        self.deinit()
        if freq > 0:
            period = 1000 / freq
        elif period > 0 and tick_hz != 1000:
            period = period * 1000 / tick_hz
        if period <= 0 or callback is None:
            return
        self._mode = mode
        self._period = period
        self._cb = callback
        self._due = simhw.now() + period
        _timers.append(self)

    def deinit(self):
        if self in _timers:
            _timers.remove(self)

    def value(self):
        return 0

class WDT:
    def __init__(self, id=0, timeout=5000):
        pass

    def feed(self):
        pass

class RTC:
    def __init__(self, id=0):
        pass

    def datetime(self, t=None):
        import time as _t
        if t is None:
            y, mo, d, h, mi, s, wd, yd = _t.localtime(simhw.epoch() // 1000)
            return (y, mo, d, wd, h, mi, s, 0)

    def init(self, t=None):
        pass

def _call(cb, arg):
    try:
        return cb(arg)
    except Exception as e:
        sys.print_exception(e)

def _service():
    out = []
    for pin, handler, trigger in list(_watch):
        while True:
            edges = simhw.pin_edges(pin.id)
            for edge in edges:
                if (edge == 'F' and trigger & Pin.IRQ_FALLING) or (edge == 'R' and trigger & Pin.IRQ_RISING):
                    out.append(_call(handler, pin))
            if not edges:
                break
    now = simhw.now()
    for t in list(_timers):
        while t._cb is not None and t._due <= now:
            out.append(_call(t._cb, t))
            if t._mode == Timer.ONE_SHOT:
                t.deinit()
                break
            t._due += t._period
    return out

def freq(f=None):
    if f is None:
        return 160000000

def unique_id():
    return b'\\x4d\\x61\\x67\\x70\\x69\\x65'

def reset():
    simhw.reset()
    raise KeyboardInterrupt

soft_reset = reset

def reset_cause():
    return 1

def idle():
    pass

def disable_irq():
    return 0

def enable_irq(state=0):
    pass

def deepsleep(ms=0):
    print('deepsleep: the simulation stops here')
    raise KeyboardInterrupt

def time_pulse_us(pin, level, timeout_us=1000000):
    return simhw.pulse(_pin_id(pin), level, timeout_us)

PWRON_RESET = 1
HARD_RESET = 2
WDT_RESET = 3
DEEPSLEEP_RESET = 4
SOFT_RESET = 5
`;

const NEOPIXEL = `import simhw

def _pin_id(p):
    if hasattr(p, 'id'):
        return p.id
    return int(p)

class NeoPixel:
    ORDER = (1, 0, 2, 3)

    def __init__(self, pin, n, bpp=3, timing=1):
        self.pin = pin
        self.n = n
        self.bpp = bpp
        self.buf = bytearray(n * bpp)
        self._id = _pin_id(pin)
        simhw.neopixel_init(self._id, n)

    def __len__(self):
        return self.n

    def __setitem__(self, i, v):
        if i < 0:
            i += self.n
        o = i * self.bpp
        for k in range(self.bpp):
            self.buf[o + k] = int(v[k]) & 255

    def __getitem__(self, i):
        if i < 0:
            i += self.n
        o = i * self.bpp
        return tuple(self.buf[o + k] for k in range(self.bpp))

    def fill(self, v):
        for i in range(self.n):
            self[i] = v

    def write(self):
        simhw.neopixel_write(self._id, self.buf.hex(), self.bpp)
`;

const SSD1306 = `import framebuf
import simhw

class SSD1306(framebuf.FrameBuffer):
    def __init__(self, width, height, external_vcc=False):
        self.width = width
        self.height = height
        self.external_vcc = external_vcc
        self.pages = height // 8
        self.buffer = bytearray(self.pages * width)
        super().__init__(self.buffer, width, height, framebuf.MONO_VLSB)
        self._on = 1
        self._contrast = 255
        self._invert = 0
        self.init_display()

    def init_display(self):
        self.fill(0)
        self.show()

    def poweroff(self):
        self._on = 0
        self.show()

    def poweron(self):
        self._on = 1
        self.show()

    def contrast(self, c):
        self._contrast = c
        self.show()

    def invert(self, i):
        self._invert = 1 if i else 0
        self.show()

    def rotate(self, r):
        pass

    def text(self, s, x, y, c=1):
        simhw.oled_text(s)
        super().text(s, x, y, c)

    def show(self):
        simhw.oled_show(self._addr, self.width, self.height, self.buffer.hex(), self._on, self._contrast, self._invert)

class SSD1306_I2C(SSD1306):
    def __init__(self, width, height, i2c, addr=0x3C, external_vcc=False):
        self.i2c = i2c
        self._addr = addr
        if addr not in i2c.scan():
            raise OSError(19)
        super().__init__(width, height, external_vcc)

class SSD1306_SPI(SSD1306):
    def __init__(self, width, height, spi, dc, res, cs, external_vcc=False):
        self._addr = 0x3C
        super().__init__(width, height, external_vcc)
`;

const DHT = `import simhw

class DHTBase:
    def __init__(self, pin):
        self.pin = pin
        self.buf = bytearray(5)

    def measure(self):
        data = simhw.dht(self.pin.id)
        if data is None:
            raise OSError(110)
        self.buf[:] = bytes.fromhex(data)

class DHT11(DHTBase):
    def humidity(self):
        return self.buf[0]

    def temperature(self):
        t = self.buf[2]
        return -t if self.buf[3] & 0x80 else t

class DHT22(DHTBase):
    def humidity(self):
        return (self.buf[0] << 8 | self.buf[1]) * 0.1

    def temperature(self):
        t = ((self.buf[2] & 0x7F) << 8 | self.buf[3]) * 0.1
        return -t if self.buf[2] & 0x80 else t
`;

export const PYTHON_SHIMS: Record<string, string> = {
	'sim_time.py': SIM_TIME,
	'machine.py': MACHINE,
	'neopixel.py': NEOPIXEL,
	'ssd1306.py': SSD1306,
	'dht.py': DHT,
};
