// 测试固件：随机数喂给各种整数、64 位、浮点运算，结果揉成三个数。STM32F103、CH32V203 和电脑上编出来的要一模一样
// arm-none-eabi-gcc -mcpu=cortex-m3 -mthumb -O2 / riscv32-wch-elf-gcc -march=rv32imacxw -mabi=ilp32 -O2，都加 -ffreestanding -nostdlib，程序从 .vec 段开头放
typedef unsigned int u32; typedef int s32; typedef unsigned long long u64; typedef long long s64; typedef unsigned short u16; typedef unsigned char u8; typedef short s16; typedef signed char s8;
#define R(a) (*(volatile u32 *)(a))
#define USART 0x40013800u
static void put(char c) { while (!(R(USART) & 0x80)); R(USART + 4) = (u8)c; }
static void hex(u32 v) { for (int i = 28; i >= 0; i -= 4) put("0123456789abcdef"[(v >> i) & 15]); put('\n'); }
static u32 seed = 0x12345678;
static u32 rnd(void) { seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5; u32 k = seed & 7; return k == 0 ? 0 : k == 1 ? 0xffffffffu : k == 2 ? 0x80000000u : k == 3 ? seed & 0xff : seed; }
static u32 h = 2166136261u;
static void __attribute__((noinline)) mix(u32 v) { h = (h ^ v) * 16777619u; h = (h << 7) | (h >> 25); }
struct S { u8 a; s16 b; u32 c : 5, d : 11, e : 16; s32 f : 9, g : 23; u8 t[13]; s64 q; };
static struct S pool[8];
static s32 __attribute__((noinline)) sw(u32 k, s32 a, s32 b) {
	switch (k % 23) { case 0: return a + b; case 1: return a - b; case 2: return a * b; case 3: return a & b; case 4: return a | b; case 5: return a ^ b; case 6: return a << (b & 31); case 7: return a >> (b & 31); case 8: return (u32)a >> (b & 31); case 9: return b ? (a == (s32)0x80000000 && b == -1 ? 1 : a / b) : 3; case 10: return b ? (a == (s32)0x80000000 && b == -1 ? 2 : a % b) : 4; case 11: return b ? (u32)a / (u32)b : 5; case 12: return b ? (u32)a % (u32)b : 6; case 13: return a < b; case 14: return (u32)a < (u32)b; case 15: return a > b ? a : b; case 16: return (u32)a > (u32)b ? a : b; case 17: return ~a; case 18: return -a; case 19: return a ? __builtin_clz(a) : 32; case 20: return __builtin_bswap32(a); case 21: return (s16)a * (s16)b; default: return __builtin_popcount(a); }
}
static u32 __attribute__((noinline)) fib(u32 n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
static void __attribute__((noinline)) sort(s32 *v, int n) { for (int i = 1; i < n; i++) { s32 k = v[i]; int j = i; while (j && v[j - 1] > k) { v[j] = v[j - 1]; j--; } v[j] = k; } }
static struct S __attribute__((noinline)) make(u32 a, u32 b) { struct S s; s.a = a; s.b = b; s.c = a; s.d = b; s.e = a ^ b; s.f = a; s.g = b; for (int i = 0; i < 13; i++) s.t[i] = a >> (i & 7); s.q = (s64)(s32)a * (s32)b; return s; }
static void run(void) {
	for (int i = 0; i < 1500; i++) {
		u32 a = rnd(), b = rnd(), c = rnd();
		for (u32 k = 0; k < 23; k++) mix(sw(k, a, b));
		u64 x = ((u64)a << 32) | b, y = ((u64)c << 32) | rnd();
		u64 r[] = { x + y, x - y, x * y, y ? x / y : 1, y ? x % y : 2, x << (c & 63), x >> (c & 63), (u64)((s64)x >> (c & 63)), (u64)a * b, (u64)((s64)(s32)a * (s32)b), x & y, x | y, x ^ y, (u64)(x < y) << 33, (u64)((s64)x < (s64)y) };
		for (u32 k = 0; k < sizeof r / sizeof *r; k++) { mix(r[k]); mix(r[k] >> 32); }
		s64 m = y; if (m != 0 && !((s64)x == (s64)0x8000000000000000ull && m == -1)) { mix((s64)x / m); mix(((s64)x % m) >> 32); }
		pool[i & 7] = make(a, b); struct S t = pool[(i + 3) & 7]; mix(t.a + t.b + t.c + t.d + t.e); mix(t.f); mix(t.g); mix(t.t[c % 13]); mix(t.q); mix(t.q >> 32);
		float f = (s32)a / 1000.0f, g = (s32)(b | 1) / 77.0f; float fs[] = { f + g, f - g, f * g, f / g, (float)(s32)(f / 3), (float)(f < g) }; for (int k = 0; k < 6; k++) { union { float f; u32 u; } z = { fs[k] }; mix(z.u); }
		double d = (double)a * 1.0000001 / ((c | 1) & 0xffff); union { double d; u32 u[2]; } w = { d }; mix(w.u[0]); mix(w.u[1]);
		s8 n8 = a; s16 n16 = b; u8 u8v = c; mix(n8 * n16 + u8v); mix((s32)n8 >> 2); mix(((a >> 3) & 0x7ff) | (b << 11 & 0xffff0000)); mix((a << 9) | (a >> 23)); mix((a & 0x00ff00ff) + (b & 0xab00ab00) - 0xcdcdcdcd);
	}
	hex(h); mix(fib(15)); s32 v[40]; for (int i = 0; i < 40; i++) v[i] = rnd(); sort(v, 40); for (int i = 0; i < 40; i++) mix(v[i]); hex(h);
	u8 buf[64]; for (int i = 0; i < 64; i++) buf[i] = i * 7; for (int i = 0; i < 50; i++) { u32 z; __builtin_memcpy(&z, buf + (i % 60), 4); mix(z); } hex(h); put('!');
}
#ifdef __arm__
extern u32 _estack; void reset(void);
__attribute__((section(".vec"), used)) const void *const vec[] = { (void *)0x20005000, reset };
void reset(void) { seed = 0x12345678; h = 2166136261u; R(USART + 0xC) = 0x2008; R(USART + 8) = 16; run(); for (;;) __asm__("wfi"); }
void *memcpy(void *d, const void *s, u32 n) { u8 *a = d; const u8 *b = s; while (n--) *a++ = *b++; return d; }
void *memset(void *d, int c, u32 n) { u8 *a = d; while (n--) *a++ = c; return d; }
#else
void boot(void) { seed = 0x12345678; h = 2166136261u; R(USART + 0xC) = 0x2008; R(USART + 8) = 16; run(); for (;;) __asm__("wfi"); }
__attribute__((naked, section(".vec"))) void _start(void) { __asm__("li sp, 0x20005000\n j boot"); }
void *memcpy(void *d, const void *s, u32 n) { u8 *a = d; const u8 *b = s; while (n--) *a++ = *b++; return d; }
void *memset(void *d, int c, u32 n) { u8 *a = d; while (n--) *a++ = c; return d; }
#endif
