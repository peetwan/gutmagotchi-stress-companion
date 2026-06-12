# Gutmagotchi — Contactless Stress Companion 🐱

A wellness device that senses how stressed you are without you wearing anything, and mirrors it
into a Tamagotchi cat named Mochi. An `Arduino UNO Q` reads ambient + acoustic signals, an
on-device streaming-ML "brain" turns them into a `0–100` stress index, and a web dashboard shows
your live stress on the left while Mochi's mood on the right reflects exactly how you feel.

> 🔒 Privacy by design: raw audio and camera frames never leave the board — the Nano 33 BLE Sense
> extracts numeric features on-device and only sends numbers over BLE.

> 🎨 Visual assets not included: the pet sprites and isometric room art are third-party packs
> (one is a paid asset) and are intentionally left out — see [Assets](#-assets).

---

## ✨ Highlights

- 🧠 On-device streaming ML — fuses 19 sensor features into 5 channels (voice / respiration /
  motion / posture / behavior), z-scored against a rolling personal baseline, with unsupervised
  anomaly detection (`HalfSpaceTrees` + `ADWIN`, via [River](https://riverml.xyz)). No cloud.
- 🤖 Dual-board, dual-brain — `UNO Q` (QRB2210 Linux + STM32U585 MCU) as the sensor hub, plus a
  `Nano 33 BLE Sense` acoustic companion that keeps audio on-device.
- 🐱 Mochi the mood mirror — a Phaser Tamagotchi whose state (Calm / Elevated / High) is wired
  straight to your live stress index, with an optional Telegram companion.
- ♻️ Runs itself — systemd units + a Docker brain container auto-start the whole stack in ~30s
  on power-on; LED breathing pacer + buzzer give gentle feedback.

## 🏗️ Architecture

```
[ Modulino sensors ]──I2C──┐
                           ▼
                    STM32U585 MCU ──Bridge RPC──► UNO Q Linux (QRB2210)
[ Nano 33 BLE Sense ]──BLE──────────────────────►  main.py  (brain @ 1Hz)
   (acoustic features,                              ├─ stress_model.py  → stress index 0–100 + state
    raw audio stays on-device)                      └─ dashboard.py  → HTTP API @ :8080
                                                            │
                                                            ▼
                                          Node/Express + Phaser dashboard
                                          ├─ left:  live stress insights (Chart.js)
                                          └─ right: Mochi the Tamagotchi (mood = your stress)
```

## 📁 Layout

| Path | What |
|------|------|
| `stress_detector/` | The sensing system. `firmware/` + `sketch/` = the UNO Q / Nano 33 board code; `python/` = the streaming-ML brain (`main.py`, `stress_model.py`) and HTTP dashboard API; `services/` = systemd auto-start units. (README in Thai 🇹🇭.) |
| `dashboard/` | The web companion — Node/Express server (`src/`) + Phaser front-end (`public/`) that polls the stress brain and drives Mochi's mood. Includes a Telegram bot integration (env-configured). |
| `docs/` | A dashboard screenshot of the running system. |

## 🚀 Quickstart (dashboard, mock mode — no hardware)

```bash
cd dashboard
cp .env.example .env        # fill in TELEGRAM_BOT_TOKEN / GEMINI_API_KEY only if you want those features
npm install
npm run mock                # serves a simulated stress brain + the dashboard
npm test                    # jest unit + e2e tests
```

The stress brain (Python) runs on the device: see `stress_detector/README.md` for the
`Arduino App Lab` flash + `systemd` deploy steps.

## 🔐 Secrets

Nothing secret is committed. Copy `dashboard/.env.example` → `dashboard/.env` and supply your own
`TELEGRAM_BOT_TOKEN` / `GEMINI_API_KEY` locally (both are git-ignored). These power the optional
Telegram companion and AI speech; the core stress→Mochi loop works without them.

## 🎨 Assets

To stay license-clean this repo ships code only. The Mochi sprites (`RetroCatsPaid` — a paid pack),
the cat-isometric sprites, and the room backgrounds are not redistributed. Drop your own sprite
sheets into `dashboard/public/assets/` to render the pet; the dashboard logic and stress wiring run
without them.

## 🛠️ Tech stack

`Arduino` (C++ / STM32) · `Python` + `River` (online ML) · `Node.js` / `Express` · `Phaser` ·
`Chart.js` · BLE · `MessagePack` Bridge RPC · `systemd` · `Docker`.

## 📄 License

[MIT](LICENSE) — © 2026 Peet. Covers the code in this repository only; third-party game/sprite
assets referenced above are not included and retain their own licenses.
