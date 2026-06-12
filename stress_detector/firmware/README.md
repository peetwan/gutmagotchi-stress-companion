# firmware/ — โค้ด MCU ที่ใช้จริง (เฉพาะเวอร์ชันที่ deploy)

โฟลเดอร์นี้รวม firmware ของบอร์ดทั้ง 2 ตัวที่ระบบ `Stress_Detector` ใช้จริง
เก็บไว้คู่กันเพื่อให้แฟลชซ้ำ / อ้างอิงได้ง่าย โดยไม่ต้องไปไล่หาในโปรเจกต์อื่น

```
firmware/
├── uno_q_sensor_hub/      ← Arduino UNO Q (STM32U585 MCU)
│   ├── uno_q_sensor_hub.ino   มิเรอร์ของ ../sketch/sketch.ino แบบ byte-identical
│   └── sketch.yaml            library dependencies (platform arduino:zephyr)
└── nano33_acoustic/       ← Arduino Nano 33 BLE Sense (Rev1 + Rev2)
    └── nano33_acoustic.ino
```

## uno_q_sensor_hub — บอร์ดหลัก (UNO Q)

อ่าน Modulino stack (Distance / Movement / Thermo / Buttons / Pixels / Buzzer)
ผ่าน I2C แล้วส่ง sensor frame + respiration ที่สกัดบนบอร์ด (biquad bandpass
0.1–0.6 Hz + adaptive-threshold peak detect + Goertzel filter bank) ออกมาทาง
`Bridge RPC` (`arduino-router`) ให้ `python/main.py` อ่าน มี Distance/IMU
watchdog กัน sensor ค้าง (re-init เองภายใน 5 วินาที)

`source of truth` ของไฟล์นี้คือ `Stress_Arduino/sketch/sketch.ino` — Arduino
App Lab แฟลชจากโฟลเดอร์ `sketch/` ตัวนั้น สำเนาในที่นี้มีไว้เปิดด้วย Arduino IDE
ปกติ / อ่านอ้างอิงเฉยๆ ถ้าแก้ตัวจริง ให้แก้ที่ `sketch/sketch.ino` แล้ว copy
ทับไฟล์นี้อีกที (อย่าแก้ที่นี่ที่เดียว ไม่งั้นสองไฟล์จะหลุดกัน)

แฟลช: เปิด Arduino App Lab → project `Stress_Detector` → `Run` (แฟลชครั้งเดียว
อยู่ใน flash persistent ของ STM32)

## nano33_acoustic — บอร์ด companion (Nano 33 BLE Sense)

ประมวลผล acoustic + IMU + APDS features บนบอร์ดเอง แล้วส่งออกมาแค่ตัวเลข
`11 features` ต่อวินาที — raw audio ไม่เคยออกจากบอร์ด (privacy สูงสุด)

ส่งทาง 2 ช่องพร้อมกัน:
- `USB Serial` (CSV `"A,..."`) — ไว้ verify ใน Serial Monitor
- `BLE notify` (CSV เดียวกัน) — ให้ฝั่ง Linux ของ UNO Q อ่านแบบไร้สาย

BLE GATT ที่ `python/main.py` คาดหวัง (ตรงกันเป๊ะ):
- Local name: `StressNano`
- Features characteristic UUID: `19b10001-e8f2-537e-4f6c-d104768a1214`
- Features (เรียงตามนี้): `rms, zcr, voiced_ratio, peak, rms_var, hf_ratio,
  crest, env_mod` (voice) + `nano_vib` (IMU) + `prox_var, light` (APDS)

รองรับทั้ง Rev1 (LSM9DS1) และ Rev2 (BMI270) — เลือก IMU library ให้อัตโนมัติ
ตอน compile (ดู comment ในหัวไฟล์ว่าต้องติดตั้ง library ตัวไหน)

แฟลช: Arduino IDE → เลือกบอร์ด `Arduino Nano 33 BLE` → `Upload` บรรทัดแรกที่
Serial Monitor พิมพ์ `# IMU using <BMI270|LSM9DS1>: <ok|FAIL>` ใช้ยืนยันว่าเลือก
library ถูกตัว

> หมายเหตุ: เวอร์ชัน `lean` (8 features, USB-only, ไม่มี BLE/IMU/APDS) ใน
> `stress_detector_Gastritis/lean/` เป็นของเก่า — ไม่ได้ใช้กับ brain ตัวนี้
