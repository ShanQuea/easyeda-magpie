// 新手套件里常见的几样：舵机、超声波、DHT11、人体感应、继电器、ST7735 彩屏。用的都是大家平时用的库
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
#include <DHT.h>
#include <SPI.h>
#include <Servo.h>

Servo arm;
DHT dht(4, DHT11);
Adafruit_ST7735 tft(10, 9, 8);
bool drawn = false;

void setup() {
	Serial.begin(115200);
	arm.attach(6);
	arm.write(30);
	dht.begin();
	pinMode(2, OUTPUT);
	pinMode(3, INPUT);
	pinMode(5, INPUT);
	pinMode(7, OUTPUT);
	tft.initR(INITR_BLACKTAB);
	tft.fillScreen(ST77XX_BLUE);
	tft.fillRect(0, 0, 20, 10, ST77XX_RED);
}

void loop() {
	digitalWrite(2, HIGH);
	delayMicroseconds(10);
	digitalWrite(2, LOW);
	unsigned long wide = pulseIn(3, HIGH, 30000);
	int seen = digitalRead(5);
	digitalWrite(7, seen);
	arm.write(seen ? 120 : 30);
	Serial.print(wide / 58.3, 1);
	Serial.print(' ');
	Serial.print(dht.readTemperature(), 1);
	Serial.print(' ');
	Serial.print(dht.readHumidity(), 0);
	Serial.print(' ');
	Serial.println(seen);
	delay(2100);
}
