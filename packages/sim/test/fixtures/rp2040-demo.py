# 编译 rp2040-demo.c，转成 UF2（RP2040 家族号），给模拟器测试用
import struct, subprocess, pathlib
here = pathlib.Path(__file__).parent
subprocess.run(['arm-none-eabi-gcc', '-mcpu=cortex-m0plus', '-mthumb', '-Os', '-nostdlib', '-ffreestanding', '-T', 'rp2040-demo.ld', '-o', 'rp2040-demo.elf', 'rp2040-demo.c'], cwd=here, check=True)
subprocess.run(['arm-none-eabi-objcopy', '-O', 'binary', 'rp2040-demo.elf', 'rp2040-demo.bin'], cwd=here, check=True)
data = (here / 'rp2040-demo.bin').read_bytes()
data += b'\0' * (-len(data) % 256)
n = len(data) // 256
out = b''
for i in range(n):
    head = struct.pack('<8I', 0x0A324655, 0x9E5D5157, 0x2000, 0x10000000 + 256 * i, 256, i, n, 0xE48BFF56)
    out += head + data[256 * i:256 * i + 256] + b'\0' * 220 + struct.pack('<I', 0x0AB16F30)
(here / 'rp2040-demo.uf2').write_bytes(out)
(here / 'rp2040-demo.elf').unlink()
(here / 'rp2040-demo.bin').unlink()
print('rp2040-demo.uf2', len(out), 'bytes,', n, 'blocks')
