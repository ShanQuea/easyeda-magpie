// 测试固件：用 ch32fun（MIT，https://github.com/cnlohr/ch32fun）编，灯串和屏幕用它自带的驱动
#include "ch32fun.h"
#include <stdio.h>
#define WS2812DMA_IMPLEMENTATION
#define WSGRB
#include "ws2812b_dma_spi_led_driver.h"
#define SSD1306_128X64
#include "ssd1306_i2c.h"
#include "ssd1306.h"

volatile uint32_t ticks;
volatile int presses;
uint32_t WS2812BLEDCallback(int led) { return led == 0 ? 0x280000 : led == 1 ? 0x002800 : 0x000028; }

void SysTick_Handler(void) __attribute__((interrupt));
void SysTick_Handler(void) { SysTick->CMP += FUNCONF_SYSTEM_CORE_CLOCK / 8000; SysTick->SR = 0; ticks++; }
void EXTI7_0_IRQHandler(void) __attribute__((interrupt));
void EXTI7_0_IRQHandler(void) { presses++; EXTI->INTFR = EXTI_Line2; }

int main(void) {
	SystemInit();
	funGpioInitAll();
	funPinMode(PD0, GPIO_Speed_10MHz | GPIO_CNF_OUT_PP);
	funPinMode(PD4, GPIO_Speed_10MHz | GPIO_CNF_OUT_PP_AF);
	funPinMode(PD2, GPIO_CNF_IN_PUPD);
	funDigitalWrite(PD2, 1);
	printf("hello v003\n");

	/* 按键中断：PD2 下降沿 */
	AFIO->EXTICR |= 3 << (2 * 2);
	EXTI->INTENR |= EXTI_INTENR_MR2;
	EXTI->FTENR |= EXTI_FTENR_TR2;
	NVIC_EnableIRQ(EXTI7_0_IRQn);
	/* 毫秒时钟：系统定时器走 HCLK/8，和 ch32fun 的 Delay_Ms 一样 */
	SysTick->CTLR = 0; SysTick->CMP = FUNCONF_SYSTEM_CORE_CLOCK / 8000; SysTick->CNT = 0;
	SysTick->CTLR = SYSTICK_CTLR_STE | SYSTICK_CTLR_STIE;
	NVIC_EnableIRQ(SysTick_IRQn);
	/* TIM2 通道 1（PD4）25% 占空比，1 kHz */
	RCC->APB1PCENR |= RCC_APB1Periph_TIM2;
	TIM2->PSC = 47; TIM2->ATRLR = 999; TIM2->CHCTLR1 = TIM_OC1M_2 | TIM_OC1M_1 | TIM_OC1PE; TIM2->CH1CVR = 250;
	TIM2->CCER = TIM_CC1E; TIM2->SWEVGR = TIM_UG; TIM2->CTLR1 = TIM_CEN;

	WS2812BDMAInit();
	WS2812BDMAStart(3);
	while (WS2812BLEDInUse);

	Delay_Ms(5);
	printf("oled %d\n", ssd1306_i2c_init());
	ssd1306_init();
	ssd1306_setbuf(0);
	ssd1306_fillRect(0, 0, 8, 8, 1);
	ssd1306_refresh();

	funAnalogInit();
	printf("adc %d\n", funAnalogRead(0));
	uint32_t t = ticks;
	Delay_Ms(100);
	printf("100ms = %d\n", (int)(ticks - t));
	printf("ready\n");
	int seen = 0, on = 0;
	while (1) {
		funDigitalWrite(PD0, on = !on);
		Delay_Ms(20);
		if (presses != seen) { seen = presses; printf("pressed %d\n", seen); }
	}
}
