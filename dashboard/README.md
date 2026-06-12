# RealDashboard — Stress Insights + Mochi

A single page that puts the `Stress_Detector` board's live data on the LEFT and
the `Mochi` Tamagotchi companion on the RIGHT, with the stress signal wired
straight into Mochi's mood so the cat reflects how stressed you actually are.

```
┌─────────────────────────────────────┬───────────────────────┐
│  🫁  Stress Insights                │     🐱  Mochi          │
│                                     │                       │
│   Stress index · State · Anomaly    │   ┌───────────────┐   │
│   Stress over time   (Chart.js)     │   │   isometric   │   │
│   5-channel z-scores (Chart.js)     │   │     room      │   │
│   Channel SNR bars                  │   └───────────────┘   │
│   Raw sensors grid                  │   Wellness mirror     │
│   Events log                        │   Needs · Controls    │
└─────────────────────────────────────┴───────────────────────┘
```

The Tamagotchi side is the exact same Mochi from `TamagotDashboard` — same
Phaser scene, same sprites, same care loop, same controls. Only the wellness
panel labels were re-tagged so it shows `UNO Q` and a stress level (Calm /
Elev. / High) instead of the MyoDesk blink-rate it used before.

## How the wiring works

```
[ Arduino UNO Q : Stress_Detector ]
  └── dashboard.py @ :8080
        ├── /api/latest, /api/series, /api/raw, /api/events, /api/health
        │
        ▼  HTTP GET (every 3s)
[ RealDashboard : Express @ :3000 ]
  ├── src/stress.js
  │     ├─ poll /api/latest  →  applyWellness() → pet_state.json
  │     │     • stress (0-100)         → tensionScore
  │     │     • state (Calm/El/High)   → stressLevel (0/1/2)
  │     │     • frame.dist_mean < 350  → postureClose
  │     └─ proxy /api/stress/*  (same-origin shim for the browser)
  └── src/server.js (Express + REST + static)
        ▼
[ Browser ]
  ├── public/stress.js   → fetches /api/stress/* and draws the LEFT panel
  └── public/app.js      → fetches /api/state and drives the Mochi HUD
```

The browser **never** talks to port 8080 directly — every stress request goes
through the local Express, so the page works whether the UNO Q is on
`localhost` or on the LAN.

## Quick start

```bash
cd RealDashboard
npm install
npm start
```

Open `http://localhost:3000`. If a Stress_Detector dashboard is reachable at
`http://127.0.0.1:8080`, the LEFT panel and Mochi's mood will both go live in
a few seconds. If not, the LEFT panel shows `offline` and Mochi runs in
solo-pet mode.

### Pointing at a remote UNO Q

```bash
STRESS_BASE_URL=http://192.168.1.42:8080 PORT=3000 npm start
```

| Env var          | Default                      | What it does                              |
|------------------|------------------------------|-------------------------------------------|
| `PORT`           | `3000`                       | Express HTTP port                         |
| `STRESS_BASE_URL`| `http://127.0.0.1:8080`      | Where Stress_Detector dashboard.py lives  |
| `STRESS_POLL_MS` | `3000`                       | How often to poll + mirror into wellness  |

## Stress → Mochi mood map

| Stress state | tension | stressLevel | Mochi mood    | What you see                  |
|--------------|---------|-------------|---------------|-------------------------------|
| Calm         | <30     | 0           | `happy` / `content` | dancing or idle, green chip   |
| Elevated     | 30-70   | 1           | `tense`       | surprised pose, amber room    |
| High         | 70-100  | 2           | `overwhelmed` | crying, red room tint         |
| —            | —       | —           | `slouch`      | leaning into the desk (<350mm)|

The mapping lives in `src/stress.js → mapToWellness()`. The mood logic that
turns those signals into a pose/colour stays in `src/state.js applyWellness()`
and `public/game.js setMood()` — the same logic Mochi already had.

## Layout

```
RealDashboard/
├── public/
│   ├── index.html        ← 2-column stage (stress LEFT, device RIGHT)
│   ├── style.css         ← cozy cream/orange palette, shared by both panels
│   ├── app.js            ← Mochi HUD + REST (unchanged behaviour)
│   ├── game.js           ← Phaser scene (unchanged)
│   ├── stress.js         ← LEFT panel: Chart.js + cards, polls /api/stress/*
│   ├── assets/           ← cat sprites + isometric room
│   └── vendor/phaser.min.js
├── src/
│   ├── server.js         ← Express + REST + static + mounts stress proxy + bridge
│   ├── stress.js         ← NEW: proxy + poller (Stress_Detector ↔ Wellness)
│   ├── state.js          ← Tamagotchi state machine (unchanged)
│   ├── persistence.js    ← pet_state.json read/write (unchanged)
│   ├── bridge.js         ← Modulino telemetry socket listener (unchanged)
│   └── *.test.js         ← jest suite
└── deploy/
    ├── realdashboard.service   ← systemd unit (Uno Q)
    └── telemetry-producer.js   ← sample MCU→socket client
```

## Deploy on Arduino Uno Q

```bash
# On the Uno Q (assumes Node.js 18+ installed):
cd ~/RealDashboard
npm install

# Make sure Stress_Detector's dashboard service is already up on :8080.
sudo cp deploy/realdashboard.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now realdashboard
sudo systemctl status realdashboard
```

Open `http://<uno-q-ip>:3000`. Stress goes through the loopback to the local
`stress-dashboard.service`, Mochi runs on the same Node process, and the page
serves to any browser on the same Wi-Fi.

## License + credits

- Mochi sprites and room: ToffeeCraft `Retro Cats` (itch.io).
- Built on Phaser 4, Express, Chart.js, msgpack-lite.
