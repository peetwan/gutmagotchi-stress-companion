# 😀 Stress_Detector — ระบบตรวจจับความเครียดแบบ Contactless

ระบบ `AIoT` ที่ตรวจจับความเครียดของผู้ใช้โดยไม่ต้องสวมใส่อุปกรณ์
รันทั้งหมดบน `Arduino UNO Q` + `Nano 33 BLE Sense` + `Modulino sensor stack`

## โครงสร้างโปรเจกต์

```
Stress_Arduino/
├── app.yaml                       ← metadata สำหรับ Arduino App Lab
├── sketch/                        ← โค้ดที่รันบน MCU (STM32U585) — App Lab แฟลชจากตรงนี้
│   ├── sketch.ino                 ← UNO Q sensor hub: Modulino + resp Phase4/5 + watchdog + Bridge RPC
│   └── sketch.yaml                ← config สำหรับ App Lab
├── firmware/                      ← สำเนา firmware ที่ใช้จริง 2 บอร์ด (อ้างอิง + แฟลชด้วย Arduino IDE)
│   ├── uno_q_sensor_hub/          ← มิเรอร์ของ sketch/sketch.ino (UNO Q MCU)
│   └── nano33_acoustic/           ← Nano 33 BLE Sense: 11 features → BLE "StressNano"
├── python/                        ← โค้ดที่รันบน Linux side (Qualcomm QRB2210)
│   ├── main.py                    ← brain @ 1Hz (Phase 8/8b/9: energy proxy + zone)
│   ├── stress_model.py            ← scoring engine (resp_zone + threshold 55/45)
│   ├── dashboard.py               ← web dashboard 8080 (Zone label + /api/raw resp_zone)
│   ├── stress.sh                  ← script ควบคุม brain container
│   └── requirements.txt           ← Python dependencies
├── realdashboard/                 ← Mochi web UI (Node/Express :3000) — snapshot จาก RealDashboard
└── services/                      ← systemd unit files + recovery scripts
    ├── stress-dashboard.service   ← auto-start dashboard
    ├── bluez-power-keeper.service ← กัน BlueZ Powered=no flip
    ├── bluez-power-keeper.sh
    ├── applab-blocker.service     ← kill App Lab dev container conflict
    └── applab-blocker.sh
```

## หลักการทำงาน 30 วินาที

1. `Modulino sensors` (Distance, Movement, Thermo, Buttons, Pixels, Buzzer) ต่อ I2C
   กับ STM32 บน UNO Q → MCU sketch รวมข้อมูลออกมาเป็น sensor frame ทุก 100ms
2. `Nano 33 BLE Sense` (Mic + IMU + APDS) ประมวลผล acoustic features บนบอร์ดเอง
   แล้วส่งแค่ตัวเลขผ่าน BLE → ความเป็นส่วนตัวสูงสุด (raw audio ไม่ออกบอร์ด)
3. `main.py` บน Linux side รับข้อมูลทั้ง 2 ฝั่ง → รวมเป็น 19 features
4. `stress_model.py` คำนวณ z-score เทียบ `personal baseline` แบบ rolling 30 นาที
   แล้ว fuse เป็น 5 channels (voice / respiration / motion / posture / behavior)
5. `Online ML layer` (HalfSpaceTrees + ADWIN จาก River) จับ anomaly แบบ unsupervised
6. ผลออกมาเป็น `stress index 0-100` + `state` (Calm/Elevated/High)
7. `Pixels LED` แสดงสี + paced breathing pacer / `Buzzer` chime แจ้งเตือน

## การติดตั้งและใช้งาน

ดูเอกสาร `Stree_score.md` ที่ root ของ workspace สำหรับรายละเอียดเต็ม

### First-time setup (ทำครั้งเดียว)

```bash
# 1. SSH เข้า UNO Q แล้ว deploy code + systemd services
ssh arduino@<UNO_Q_IP>
cd /home/arduino/ArduinoApps/stress_detector

sudo cp services/*.sh      /usr/local/bin/
sudo chmod +x              /usr/local/bin/bluez-power-keeper.sh /usr/local/bin/applab-blocker.sh
sudo cp services/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now stress-dashboard bluez-power-keeper applab-blocker

# 2. เปิด Nano 33 BLE Sense (USB power หรือแบต)

# 3. ใน Arduino App Lab → เปิด project stress_detector → กด Run
#    → flash MCU sketch ครั้งเดียวพอ (sketch ใน flash persistent)
```

### Daily operation

ไม่ต้องทำอะไรเลย — `power on board → ทุกอย่าง auto-start ใน 30s`:
- `arduino-router` (systemd, built-in)
- `stress_ble container` (Docker `restart=unless-stopped`)
- `stress-dashboard.service` (systemd, port 8080)
- `bluez-power-keeper.service` (กัน BLE flip)
- `applab-blocker.service` (kill App Lab dev container)
- `MCU sketch` (persistent ใน STM32 flash)

เปิด browser ที่ `http://<UNO_Q_IP>:8080` ดู dashboard ได้ทันที

## เครื่องมือสำคัญที่ใช้

- `Arduino UNO Q` — บอร์ด dual-core (QRB2210 Linux + STM32U585 MCU)
- `Arduino App Lab` — IDE สำหรับ flash MCU sketch + monitor
- `Modulino` — sensor stack แบบ Qwiic
- `Nano 33 BLE Sense` — เครื่อง companion สำหรับ voice features
- `River 0.24.2` — Python streaming ML library
- `Bridge RPC` (`arduino-router`) — protocol คุยระหว่าง Linux ↔ MCU

## License + Credits

โปรเจกต์สำหรับ Hackathon3 — ดูรายละเอียดเพิ่มเติมที่ `Stree_score.md`
