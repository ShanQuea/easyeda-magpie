// 测试用：串口、点灯、PWM、WS2812（掐时间翻转 D6）、OLED、AHT20、按键、模拟输入、串口收字
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#define N 3
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
uint8_t px[N * 3] = {0, 40, 0, 40, 0, 0, 0, 0, 40};

void show() {
  volatile uint8_t *port = &PORTD;
  uint8_t hi = PORTD | _BV(6), lo = PORTD & ~_BV(6);
  noInterrupts();
  for (uint8_t i = 0; i < sizeof px; i++) {
    uint8_t b = px[i];
    for (uint8_t k = 0; k < 8; k++, b <<= 1) {
      if (b & 0x80) {
        *port = hi; __asm__ volatile("nop\nnop\nnop\nnop\nnop\nnop\nnop\nnop\nnop\nnop\n"); *port = lo;
      } else {
        *port = hi; __asm__ volatile("nop\nnop\n"); *port = lo; __asm__ volatile("nop\nnop\nnop\nnop\nnop\nnop\n");
      }
    }
  }
  interrupts();
  delayMicroseconds(300);
}

void setup() {
  Serial.begin(115200);
  pinMode(13, OUTPUT);
  pinMode(6, OUTPUT);
  pinMode(2, INPUT_PULLUP);
  digitalWrite(13, HIGH);
  analogWrite(9, 64);
  Serial.println(F("hello uno"));
  show();
  Serial.println(oled.begin(SSD1306_SWITCHCAPVCC, 0x3C) ? F("oled ok") : F("oled missing"));
  oled.clearDisplay();
  oled.fillRect(0, 0, 8, 8, SSD1306_WHITE);
  oled.display();
  Wire.beginTransmission(0x38);
  Wire.write(0xAC); Wire.write(0x33); Wire.write((uint8_t)0);
  Serial.println(Wire.endTransmission());
  delay(80);
  uint8_t d[6];
  Wire.requestFrom(0x38, 6);
  for (int i = 0; i < 6; i++) d[i] = Wire.read();
  uint32_t t = ((uint32_t)(d[3] & 0x0F) << 16) | ((uint32_t)d[4] << 8) | d[5];
  Serial.println(t * 200.0 / 1048576 - 50, 1);
  Serial.println(analogRead(A0));
  Serial.print(F("ms ")); Serial.println(millis());
  Serial.println(F("ready"));
}

void loop() {
  static bool was = false;
  bool down = digitalRead(2) == LOW;
  if (down != was) { was = down; Serial.println(down ? F("down") : F("up")); }
  if (Serial.available()) Serial.write(Serial.read() + 1);
}
