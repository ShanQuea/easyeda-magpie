// 测试固件：STM32G030 直接写寄存器，用上超声波、DHT11、舵机、SPI 彩屏、人体感应、继电器
// arm-none-eabi-gcc -mcpu=cortex-m0plus -mthumb -Os -nostdlib -ffreestanding -Wl,-Ttext=0x08000000 -Wl,-Tdata=0x20000000 -Wl,-ereset g030-parts.c -lgcc -o g030-parts.elf
// arm-none-eabi-objcopy -O ihex g030-parts.elf g030-parts.hex
typedef unsigned int u32;
#define R(a) (*(volatile u32 *)(a))
#define A 0x50000000u
#define B 0x50000400u
#define USART 0x40004400u
#define TIM3 0x40000400u
#define SPI 0x40013000u
void reset(void);
__attribute__((section(".text.unlikely"), used)) const void *const vectors[] = { (void *)0x20002000, reset };

static u32 now(void) { return R(0xE000E018); }
static u32 since(u32 t) { return ((t - now()) & 0xFFFFFF) / 16; }
static void wait(u32 us) { u32 t = now(); while (since(t) < us); }
static void out(u32 port, int pin, int high) { R(port + 0x18) = high ? 1u << pin : 1u << (pin + 16); }
static int in(u32 port, int pin) { return (R(port + 0x10) >> pin) & 1; }
static void mode(u32 port, int pin, u32 m) { R(port) = (R(port) & ~(3u << (2 * pin))) | (m << (2 * pin)); }
static void put(char c) { while (!(R(USART + 0x1C) & 0x80)); R(USART + 0x28) = c; }
static void number(u32 v, char end) { char s[10]; int i = 0; do { s[i++] = '0' + v % 10; v /= 10; } while (v); while (i) put(s[--i]); put(end); }
static u32 level(u32 port, int pin, int want, u32 limit) { u32 t = now(); while (in(port, pin) == want) if (since(t) > limit) break; return since(t); }
static void send(int data, u32 byte) {
	out(A, 1, data);
	*(volatile unsigned char *)(SPI + 0xC) = byte;
	while (R(SPI + 8) & 0x80);
}

void reset(void) {
	R(0xE000E014) = 0xFFFFFF; R(0xE000E018) = 0; R(0xE000E010) = 5;
	R(0x40021034) |= 3; R(0x4002103C) |= 1 << 1 | 1 << 17; R(0x40021040) |= 1 << 12;
	// PA2 串口，PA5/PA7 屏幕，PA6 舵机
	R(A + 0x20) = 1 << 8 | 1 << 24;
	mode(A, 2, 2); mode(A, 5, 2); mode(A, 6, 2); mode(A, 7, 2);
	mode(A, 1, 1); mode(A, 4, 1); mode(A, 12, 1); mode(A, 11, 0); mode(B, 0, 1); mode(B, 1, 0);
	R(A + 4) |= 1; out(A, 0, 1); mode(A, 0, 1);
	R(USART + 0xC) = 16000000 / 115200; R(USART) = 9;
	R(TIM3 + 0x28) = 15; R(TIM3 + 0x2C) = 19999; R(TIM3 + 0x34) = 1000; R(TIM3 + 0x18) = 0x68; R(TIM3 + 0x20) = 1; R(TIM3 + 0x14) = 1; R(TIM3) = 1;
	R(SPI + 4) = 0x1700; R(SPI) = 0x344;
	out(A, 4, 0);
	send(0, 0x11); send(0, 0x3A); send(1, 0x55); send(0, 0x29); send(0, 0x2C);
	for (int i = 0; i < 240 * 20; i++) { send(1, 0x07); send(1, 0xE0); }
	for (;;) {
		out(B, 0, 1); wait(12); out(B, 0, 0);
		level(B, 1, 0, 30000);
		number(level(B, 1, 1, 30000) * 10 / 583, ' ');
		out(A, 0, 0); wait(20000); out(A, 0, 1);
		level(A, 0, 1, 200); level(A, 0, 0, 200); level(A, 0, 1, 200);
		volatile unsigned char b[5];
		for (int i = 0; i < 40; i++) { level(A, 0, 0, 200); b[i / 8] = (i % 8 ? b[i / 8] << 1 : 0) | (level(A, 0, 1, 200) > 45); }
		number(b[2], ' '); number(b[0], ' '); number(b[4] == ((b[0] + b[1] + b[2] + b[3]) & 255), ' ');
		int seen = in(A, 11);
		out(A, 12, seen); R(TIM3 + 0x34) = seen ? 2000 : 1000;
		number(seen, '\n');
		wait(400000);
	}
}
