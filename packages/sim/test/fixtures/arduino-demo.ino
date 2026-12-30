// 测试固件：同一份 Arduino 程序编给 STM32F103（BluePill F103C8）和 CH32V203C8
// 编译时给 -DBTN=PB0 -DADC_PIN=PA1 -DPWM_PIN=PA6 -DOUT_PIN=PB12
#include <Wire.h>
#include <SPI.h>
volatile int presses = 0;
void onPress() { presses++; }
static uint64_t mix(uint32_t a, uint32_t b) { return (uint64_t)a * b + 12345678901ULL; }
void setup() {
  Serial.begin(115200);
  Serial.println("hello");
  Serial.println(F_CPU / 1000000);
  // 算术：长乘、除法、浮点、64 位
  volatile uint32_t a = 3000000019UL, b = 4000000007UL;
  volatile int32_t c = -1234567, d = 89;
  uint64_t m = mix(a, b);
  Serial.println((unsigned long)(m >> 32));
  Serial.println((unsigned long)m);
  Serial.println(c / d); Serial.println(c % d); Serial.println(a / 7); Serial.println(a % 7);
  Serial.println((float)c / d, 3);
  volatile double x = 2.0; Serial.println(sqrt(x) * 1000, 4);
  Serial.println((long)((int64_t)c * d / 1000));
  pinMode(BTN, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(BTN), onPress, FALLING);
  analogWrite(PWM_PIN, 64);
  pinMode(OUT_PIN, OUTPUT); digitalWrite(OUT_PIN, HIGH);
  Serial.print("adc "); Serial.println(analogRead(ADC_PIN));
  Wire.begin();
  // 只应答的设备
  for (uint8_t at = 0x38; at <= 0x3D; at++) { Wire.beginTransmission(at); if (!Wire.endTransmission()) { Serial.print("i2c "); Serial.println(at, HEX); } }
  // AHT20：发起测量、收 7 个字节
  Wire.beginTransmission(0x38); Wire.write(0xAC); Wire.write(0x33); Wire.write(0x00); Wire.endTransmission();
  delay(90);
  Wire.requestFrom(0x38, 7);
  uint8_t r[7]; for (int i = 0; i < 7; i++) r[i] = Wire.read();
  uint32_t t = ((uint32_t)(r[3] & 15) << 16) | ((uint32_t)r[4] << 8) | r[5];
  Serial.print("temp "); Serial.println(t * 200.0 / 1048576.0 - 50, 1);
  for (int n = 1; n <= 3; n++) { Wire.requestFrom(0x38, n); Serial.print("got "); Serial.println(Wire.available()); while (Wire.available()) Wire.read(); }
  SPI.begin(); SPI.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0)); SPI.transfer(0x5A); SPI.endTransaction();
  uint32_t from = millis(), u = micros(); delay(100); Serial.print("ms "); Serial.println(millis() - from); Serial.print("us "); Serial.println((micros() - u) / 1000);
  Serial.println("ready");
}
void loop() {
  static int shown = 0;
  if (presses != shown) { shown = presses; Serial.print("pressed "); Serial.println(shown); }
  if (Serial.available()) { int ch = Serial.read(); Serial.print("got "); Serial.println((char)ch); }
  delay(5);
}
