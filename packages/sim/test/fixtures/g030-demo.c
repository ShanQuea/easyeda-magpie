// 测试固件：用 ST 官方 HAL 编，覆盖时钟、串口、PWM、DMA 发灯串、翻转引脚发灯串、I2C、按键中断、ADC
#include "stm32g0xx_hal.h"
#include <string.h>

UART_HandleTypeDef uart;
SPI_HandleTypeDef spi;
DMA_HandleTypeDef dma;
I2C_HandleTypeDef i2c;
TIM_HandleTypeDef tim;
ADC_HandleTypeDef adc;
volatile int presses;
static uint8_t frame[3 * 24 + 40];
static uint8_t page[129];

void SysTick_Handler(void) { HAL_IncTick(); }
void EXTI0_1_IRQHandler(void) { HAL_GPIO_EXTI_IRQHandler(GPIO_PIN_0); }
void HAL_GPIO_EXTI_Falling_Callback(uint16_t pin) { if (pin == GPIO_PIN_0) presses++; }
void DMA1_Channel1_IRQHandler(void) { HAL_DMA_IRQHandler(&dma); }

static void say(const char *s) { HAL_UART_Transmit(&uart, (uint8_t *)s, strlen(s), 100); }
static void number(int v) {
	char b[12]; int i = 11; b[i] = 0;
	do { b[--i] = '0' + v % 10; v /= 10; } while (v);
	say(b + i); say("\n");
}
static void af(GPIO_TypeDef *port, uint32_t pin, uint32_t mode, uint32_t alt) {
	GPIO_InitTypeDef g = { .Pin = pin, .Mode = mode, .Pull = GPIO_NOPULL, .Speed = GPIO_SPEED_FREQ_HIGH, .Alternate = alt };
	HAL_GPIO_Init(port, &g);
}
static void clock64(void) {
	RCC_OscInitTypeDef o = { 0 }; RCC_ClkInitTypeDef c = { 0 };
	HAL_PWREx_ControlVoltageScaling(PWR_REGULATOR_VOLTAGE_SCALE1);
	o.OscillatorType = RCC_OSCILLATORTYPE_HSI; o.HSIState = RCC_HSI_ON; o.HSIDiv = RCC_HSI_DIV1;
	o.HSICalibrationValue = RCC_HSICALIBRATION_DEFAULT;
	o.PLL.PLLState = RCC_PLL_ON; o.PLL.PLLSource = RCC_PLLSOURCE_HSI; o.PLL.PLLM = RCC_PLLM_DIV1; o.PLL.PLLN = 8;
	o.PLL.PLLP = RCC_PLLP_DIV2; o.PLL.PLLR = RCC_PLLR_DIV2;
	if (HAL_RCC_OscConfig(&o) != HAL_OK) while (1);
	c.ClockType = RCC_CLOCKTYPE_HCLK | RCC_CLOCKTYPE_SYSCLK | RCC_CLOCKTYPE_PCLK1;
	c.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK; c.AHBCLKDivider = RCC_SYSCLK_DIV1; c.APB1CLKDivider = RCC_HCLK_DIV1;
	if (HAL_RCC_ClockConfig(&c, FLASH_LATENCY_2) != HAL_OK) while (1);
}
/* 灯串一位用 SPI 的 8 位发：11111000 是 1，11000000 是 0（8 MHz） */
static void pixels(const uint8_t *grb, int n) {
	static uint8_t bits[24 * 3 + 40];
	memset(bits, 0, sizeof bits);
	for (int i = 0; i < n * 8; i++) bits[i] = (grb[i / 8] >> (7 - i % 8)) & 1 ? 0xF8 : 0xC0;
	HAL_SPI_Transmit_DMA(&spi, bits, sizeof bits);
	while (HAL_SPI_GetState(&spi) != HAL_SPI_STATE_READY);
}
static void bang(const uint8_t *grb, int n) {
	__disable_irq();
	for (int i = 0; i < n * 8; i++) {
		int one = (grb[i / 8] >> (7 - i % 8)) & 1;
		GPIOA->BSRR = GPIO_PIN_5;
		for (volatile int k = one ? 3 : 0; k > 0; k--);
		GPIOA->BRR = GPIO_PIN_5;
		for (volatile int k = one ? 0 : 3; k > 0; k--);
	}
	__enable_irq();
}

int main(void) {
	HAL_Init();
	clock64();
	__HAL_RCC_GPIOA_CLK_ENABLE(); __HAL_RCC_GPIOB_CLK_ENABLE(); __HAL_RCC_USART2_CLK_ENABLE(); __HAL_RCC_SPI1_CLK_ENABLE();
	__HAL_RCC_DMA1_CLK_ENABLE(); __HAL_RCC_I2C1_CLK_ENABLE(); __HAL_RCC_TIM3_CLK_ENABLE(); __HAL_RCC_ADC_CLK_ENABLE();
	af(GPIOA, GPIO_PIN_2 | GPIO_PIN_3, GPIO_MODE_AF_PP, GPIO_AF1_USART2);
	af(GPIOA, GPIO_PIN_4 | GPIO_PIN_5, GPIO_MODE_OUTPUT_PP, 0);
	af(GPIOA, GPIO_PIN_6, GPIO_MODE_AF_PP, GPIO_AF1_TIM3);
	af(GPIOA, GPIO_PIN_7, GPIO_MODE_AF_PP, GPIO_AF0_SPI1);
	af(GPIOA, GPIO_PIN_1, GPIO_MODE_ANALOG, 0);
	af(GPIOB, GPIO_PIN_6 | GPIO_PIN_7, GPIO_MODE_AF_OD, GPIO_AF6_I2C1);
	GPIO_InitTypeDef b = { .Pin = GPIO_PIN_0, .Mode = GPIO_MODE_IT_FALLING, .Pull = GPIO_PULLUP };
	HAL_GPIO_Init(GPIOA, &b);
	HAL_NVIC_EnableIRQ(EXTI0_1_IRQn);
	HAL_NVIC_EnableIRQ(DMA1_Channel1_IRQn);

	uart.Instance = USART2; uart.Init.BaudRate = 115200; uart.Init.WordLength = UART_WORDLENGTH_8B; uart.Init.StopBits = UART_STOPBITS_1;
	uart.Init.Mode = UART_MODE_TX_RX; uart.Init.OverSampling = UART_OVERSAMPLING_16;
	HAL_UART_Init(&uart);
	say("hello g030\n");
	number(HAL_RCC_GetSysClockFreq() / 1000000);

	tim.Instance = TIM3; tim.Init.Prescaler = 63; tim.Init.Period = 999;
	HAL_TIM_PWM_Init(&tim);
	TIM_OC_InitTypeDef oc = { .OCMode = TIM_OCMODE_PWM1, .Pulse = 250, .OCPolarity = TIM_OCPOLARITY_HIGH };
	HAL_TIM_PWM_ConfigChannel(&tim, &oc, TIM_CHANNEL_1);
	HAL_TIM_PWM_Start(&tim, TIM_CHANNEL_1);

	dma.Instance = DMA1_Channel1; dma.Init.Request = DMA_REQUEST_SPI1_TX; dma.Init.Direction = DMA_MEMORY_TO_PERIPH;
	dma.Init.MemInc = DMA_MINC_ENABLE; dma.Init.PeriphInc = DMA_PINC_DISABLE;
	dma.Init.PeriphDataAlignment = DMA_PDATAALIGN_BYTE; dma.Init.MemDataAlignment = DMA_MDATAALIGN_BYTE;
	HAL_DMA_Init(&dma);
	__HAL_LINKDMA(&spi, hdmatx, dma);
	spi.Instance = SPI1; spi.Init.Mode = SPI_MODE_MASTER; spi.Init.Direction = SPI_DIRECTION_2LINES; spi.Init.DataSize = SPI_DATASIZE_8BIT;
	spi.Init.NSS = SPI_NSS_SOFT; spi.Init.BaudRatePrescaler = SPI_BAUDRATEPRESCALER_8; spi.Init.FirstBit = SPI_FIRSTBIT_MSB;
	HAL_SPI_Init(&spi);
	const uint8_t first[] = { 0, 40, 0, 40, 0, 0, 0, 0, 40 }, second[] = { 1, 2, 3 };
	pixels(first, 9);
	bang(second, 3);
	HAL_Delay(1);

	i2c.Instance = I2C1; i2c.Init.Timing = 0x00602173; i2c.Init.AddressingMode = I2C_ADDRESSINGMODE_7BIT;
	HAL_I2C_Init(&i2c);
	number(HAL_I2C_IsDeviceReady(&i2c, 0x50 << 1, 1, 10));
	uint8_t trigger[] = { 0xAC, 0x33, 0 }, data[7];
	HAL_I2C_Master_Transmit(&i2c, 0x38 << 1, trigger, 3, 50);
	HAL_Delay(80);
	HAL_I2C_Master_Receive(&i2c, 0x38 << 1, data, 7, 50);
	number((int)((((uint32_t)(data[3] & 15) << 16 | data[4] << 8 | data[5]) * 2000ULL >> 20) - 500));
	const uint8_t start[] = { 0x00, 0xAE, 0x20, 0x00, 0x21, 0, 127, 0x22, 0, 7, 0x8D, 0x14, 0xAF };
	HAL_I2C_Master_Transmit(&i2c, 0x3C << 1, (uint8_t *)start, sizeof start, 50);
	memset(page, 0, sizeof page); memset(page + 1, 0xFF, 8);
	HAL_I2C_Mem_Write(&i2c, 0x3C << 1, 0x40, 1, page + 1, 128, 50);

	adc.Instance = ADC1; adc.Init.ClockPrescaler = ADC_CLOCK_SYNC_PCLK_DIV4; adc.Init.Resolution = ADC_RESOLUTION_12B;
	adc.Init.ScanConvMode = ADC_SCAN_DISABLE; adc.Init.EOCSelection = ADC_EOC_SINGLE_CONV; adc.Init.NbrOfConversion = 1;
	HAL_ADC_Init(&adc);
	HAL_ADCEx_Calibration_Start(&adc);
	ADC_ChannelConfTypeDef ch = { .Channel = ADC_CHANNEL_1, .Rank = ADC_REGULAR_RANK_1, .SamplingTime = ADC_SAMPLINGTIME_COMMON_1 };
	HAL_ADC_ConfigChannel(&adc, &ch);
	HAL_ADC_Start(&adc); HAL_ADC_PollForConversion(&adc, 10);
	number(HAL_ADC_GetValue(&adc));
	number(HAL_GetTick() / 100);
	say("ready\n");
	int seen = 0;
	while (1) {
		uint8_t c;
		HAL_GPIO_TogglePin(GPIOA, GPIO_PIN_4);
		uint32_t t = HAL_GetTick();
		while (HAL_GetTick() - t < 20) __WFI();
		if (presses != seen) { seen = presses; say("pressed "); number(seen); }
		if (HAL_UART_Receive(&uart, &c, 1, 1) == HAL_OK) { say("got "); HAL_UART_Transmit(&uart, &c, 1, 10); say("\n"); }
	}
}
