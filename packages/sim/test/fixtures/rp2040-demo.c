// 模拟器测试用的 RP2040 小固件：不依赖 Pico SDK，直接写寄存器。
// 串口 0 打招呼；GPIO25 点灯；PIO0 在 GPIO3 上驱动 3 颗 WS2812（红、绿、蓝）；I2C0（GPIO4/5）点亮 OLED；
// 等 GPIO9 上的按键按下，打印 pressed，灯串换成全白。
// 重新编译：python rp2040-demo.py（要 arm-none-eabi-gcc），生成 rp2040-demo.uf2
#include <stdint.h>

#define REG(a) (*(volatile uint32_t *)(a))
#define RESETS_RESET REG(0x4000c000)
#define IO_CTRL(n) REG(0x40014004 + 8 * (n))
#define PAD(n) REG(0x4001c004 + 4 * (n))
#define TIMERAWL REG(0x40054028)
#define SIO_IN REG(0xd0000004)
#define SIO_OUT_SET REG(0xd0000014)
#define SIO_OE_SET REG(0xd0000024)
#define UART0(o) REG(0x40034000 + (o))
#define PIO0(o) REG(0x50200000 + (o))
#define I2C0(o) REG(0x40044000 + (o))

static void delay_us(uint32_t us) {
	uint32_t start = TIMERAWL;
	while (TIMERAWL - start < us) {
	}
}

static void put(const char *s) {
	for (; *s; s++) {
		while (UART0(0x18) & (1 << 5)) {
		}
		UART0(0x00) = (uint8_t)*s;
	}
}

static void pixel(uint32_t grb) {
	while (PIO0(0x004) & (1 << 16)) {
	}
	PIO0(0x010) = grb << 8;
}

static void i2c_write(const uint8_t *data, int n) {
	for (int i = 0; i < n; i++) {
		while (I2C0(0x74) >= 16) {
		}
		I2C0(0x10) = data[i] | (i == n - 1 ? (1 << 9) : 0);
	}
	while (!(I2C0(0x70) & (1 << 2))) {
	}
	delay_us(500);
}

int main(void) {
	RESETS_RESET = 0;
	// 串口 0：GPIO0/1，115200
	IO_CTRL(0) = 2;
	IO_CTRL(1) = 2;
	UART0(0x24) = 67;
	UART0(0x28) = 52;
	UART0(0x2c) = 0x70;
	UART0(0x30) = 0x301;
	put("hello rp2040\n");

	// GPIO25 点灯
	IO_CTRL(25) = 5;
	SIO_OE_SET = 1 << 25;
	SIO_OUT_SET = 1 << 25;

	// GPIO9 按键：输入，上拉
	IO_CTRL(9) = 5;
	PAD(9) = (1 << 6) | (1 << 3);

	// PIO0 状态机 0：pico-examples 里的 ws2812 程序，8 MHz，GPIO3
	static const uint16_t ws2812[] = { 0x6221, 0x1123, 0x1400, 0xa442 };
	for (int i = 0; i < 4; i++)
		PIO0(0x048 + 4 * i) = ws2812[i];
	IO_CTRL(3) = 6;
	PIO0(0x0c8) = (15u << 16) | (160u << 8);
	PIO0(0x0cc) = (3u << 12) | (0u << 7);
	PIO0(0x0d0) = (1u << 17) | (24u << 25);
	PIO0(0x0dc) = (1u << 29) | (3u << 10) | (1u << 26) | (3u << 5);
	PIO0(0x0d8) = 0xe081; // set pindirs, 1
	PIO0(0x000) = 1 << 4; // 重启状态机：输出移位寄存器算空的，第一条 out 先去取 FIFO（SDK 的 pio_sm_init 也这样）
	PIO0(0x000) = 1;
	pixel(0x00ff00);
	pixel(0xff0000);
	pixel(0x0000ff);

	// I2C0：GPIO4/5，OLED 在 0x3C：开屏、横向寻址、第一行写 8 个 0xFF
	IO_CTRL(4) = 3;
	IO_CTRL(5) = 3;
	I2C0(0x6c) = 0;
	I2C0(0x00) = 0x65;
	I2C0(0x04) = 0x3c;
	I2C0(0x6c) = 1;
	static const uint8_t init[] = { 0x00, 0xaf, 0x20, 0x00, 0x21, 0, 127, 0x22, 0, 7 };
	i2c_write(init, sizeof init);
	static const uint8_t row[] = { 0x40, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff };
	i2c_write(row, sizeof row);
	put("ready\n");

	while (SIO_IN & (1 << 9))
		delay_us(1000);
	put("pressed\n");
	delay_us(1000);
	for (int i = 0; i < 3; i++)
		pixel(0x404040);
	for (;;) {
	}
}

__attribute__((naked, section(".entry"))) void entry(void) {
	__asm__ volatile("ldr r0, =0x20040000\n mov sp, r0\n bl main\n b .\n .ltorg");
}
