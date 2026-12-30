// 测试固件：STM32F103 直接写寄存器，考中断优先级和嵌套、SVC、PendSV 切换栈、位带、DMA + PWM 发灯串
// arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -O2 -ffreestanding -nostdlib -Wl,-Ttext=0x08000000 -Wl,-Tdata=0x20000000 -Wl,-ereset f103-core.c -o f103-core.elf
typedef unsigned int u32;
#define R(a) (*(volatile u32 *)(a))
#define B(a) (*(volatile unsigned char *)(a))
#define USART 0x40013800u
#define TIM3 0x40000400u
#define TIM2 0x40000000u
#define BIT(reg, n) R(0x42000000u + ((reg) - 0x40000000u) * 32 + (n) * 4)
#define RAMBIT(p, n) R(0x22000000u + ((u32)(p) - 0x20000000u) * 32 + (n) * 4)
static volatile u32 trace[8], at, word;
static u32 stacks[2][64], *sp[2];
static volatile u32 turn, laps[2];
void reset(void); void low(void); void high(void); void svc(void); void pendsv(void);
__attribute__((section(".text.unlikely"), used)) const void *const vectors[76] = { [0] = (void *)0x20005000, [1] = reset, [11] = svc, [14] = pendsv, [16 + 28] = low, [16 + 29] = high };
static void put(char c) { while (!(R(USART) & 0x80)); R(USART + 4) = c; }
static void number(u32 v) { char s[10]; int i = 0; do { s[i++] = '0' + v % 10; v /= 10; } while (v); while (i) put(s[--i]); put('\n'); }
static void mark(u32 v) { trace[at++] = v; }
// 低优先级的进来后叫醒高优先级的：高的要插在中间
void low(void) { R(TIM2 + 0x10) = 0; mark(1); R(0xE000E200) = 1 << 29; __asm__("dsb"); mark(3); }
void high(void) { mark(2); }
void __attribute__((naked)) svc(void) { __asm__("tst lr, #4\n ite eq\n mrseq r0, msp\n mrsne r0, psp\n ldr r1, [r0]\n adds r1, r1, #100\n str r1, [r0]\n bx lr"); }
void __attribute__((naked)) pendsv(void) { __asm__("mrs r0, psp\n stmdb r0!, {r4-r11}\n push {r4, lr}\n bl swap\n pop {r4, lr}\n ldmia r0!, {r4-r11}\n msr psp, r0\n bx lr"); }
__attribute__((used)) u32 *swap(u32 *old) { sp[turn] = old; turn ^= 1; return sp[turn]; }
static void task(void) { for (;;) { u32 me = turn; laps[me]++; if (me && laps[1] == 5) { number(laps[0]); number(laps[1]); put('e'); put('n'); put('d'); put('\n'); for (;;) __asm__("wfi"); } R(0xE000ED04) = 1 << 28; __asm__("dsb\n isb"); } }
void reset(void) {
	at = 0; word = 0; turn = 0; laps[0] = laps[1] = 0;
	BIT(0x40021018, 2) = 1; BIT(0x40021018, 3) = 1;
	R(USART + 0xC) = 0x2008; R(USART + 8) = 70;
	RAMBIT(&word, 5) = 1; RAMBIT(&word, 9) = 1; RAMBIT(&word, 5) = 0; number(word);
	// PB12 输出，用位带置位再读回来
	R(0x40010C04) = 0x44434444; BIT(0x40010C0C, 12) = 1; number(BIT(0x40010C08, 12)); number(R(0x40010C0C));
	B(0xE000E400 + 28) = 0x80; B(0xE000E400 + 29) = 0x40; R(0xE000E100) = 1 << 28 | 1 << 29;
	R(TIM2 + 0x2C) = 99; R(TIM2 + 0xC) = 1; R(TIM2) = 1; while (at < 3); R(TIM2) = 0;
	number(trace[0] * 100 + trace[1] * 10 + trace[2]);
	register u32 r0 __asm__("r0") = 23; __asm__ volatile("svc #7" : "+r"(r0)); number(r0);
	// BASEPRI 挡住优先级 0x80 的，放开才进
	at = 0; __asm__("msr basepri, %0" :: "r"(0x60)); R(0xE000E200) = 1 << 28; __asm__("dsb"); u32 held = at; __asm__("msr basepri, %0" :: "r"(0)); __asm__("isb"); number(held * 10 + at);
	// PA6 = TIM3_CH1，更新时 DMA 通道 3 送下一个占空比：绿 40、红 0、蓝 5
	static unsigned short duty[25]; u32 grb = 40 << 16 | 5; for (int i = 0; i < 24; i++) duty[i] = (grb >> (23 - i)) & 1 ? 7 : 3; duty[24] = 0;
	R(0x40010800) = 0x4B444444; R(TIM3 + 0x2C) = 9; R(TIM3 + 0x18) = 0x68; R(TIM3 + 0x20) = 1; R(TIM3 + 0x34) = 0; R(TIM3 + 0x14) = 1;
	R(0x4002003C) = TIM3 + 0x34; R(0x40020040) = 0; R(0x40020038) = (u32)&R(TIM3 + 0x34); R(0x4002003C) = (u32)duty; R(0x40020034) = 25; R(0x40020030) = 0x591 & ~0x20; R(0x40020030) |= 1;
	R(TIM3 + 0xC) = 0x100; R(TIM3) = 1; while (!(R(0x40020000) & 0x200)); for (volatile int i = 0; i < 3000; i++);
	for (int i = 0; i < 2; i++) { u32 *s = stacks[i] + 64; *--s = 0x01000000; *--s = (u32)task; *--s = 0; for (int k = 0; k < 13; k++) *--s = 0; sp[i] = s; }
	B(0xE000ED22) = 0xF0;
	__asm__ volatile("msr psp, %0\n msr control, %1\n isb\n" :: "r"(sp[0] + 16), "r"(2)); task();
}
