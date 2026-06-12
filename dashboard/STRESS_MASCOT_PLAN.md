# Plan — Stress-Aware Mascot: a Tamagotchi that mirrors your MyoDesk wellness

> Goal: replace `Rusty` the Red Panda with a cute, 32-bit, emotion-capable pet whose
> mood is driven live by `MyoDesk`'s stress / eye-strain / posture detection. The pet
> becomes the friendly "face" of MyoDesk: a wellness mirror, not just a toy. Runs on the
> Arduino UNO Q exactly like the current build (static PNG art + the Node daemon).

Author: planning pass, 2026-05-25 (UTC+7). Status: plan only — no code changed yet.

---

## 1. Concept — `Wellness Mirror`

The pet reflects how *you* are doing at your desk:

- Calm + healthy blinking + good posture  → pet is happy / playful / dancing.
- Brow furrow / high tension              → pet looks tense, shaky, ears-back.
- Eye strain (low blink rate, micro-naps) → pet gets sleepy, rubs eyes, lies down.
- Leaning too close to the screen         → pet flinches / "lean back" surprise.
- Sustained calm                          → happiness/focus rise, the pet levels up.

Why this wins the demo: judges see a closed loop they *feel* — your face drives a living
character in real time, on-device, no cloud. It reuses MyoDesk's existing science (EAR
blink detection, corrugator/brow tension, ToF posture) and turns the numbers into an
emotion anyone reads at a glance. The current emoji-thought + day/night + care-loop engine
already in `game.js` is the perfect substrate for this.

---

## 2. Chosen art — ToffeeCraft `Pet Mobile Pixel Asset Pack`

Source: https://toffeecraft.itch.io/pet-virtual-mobile-pixel-asset

| Property | Value |
|---|---|
| Animals | `cat`, `dog`, `bunny`, `bird` (swappable — pick one, keep the rest as alternates) |
| States | `idle`, `walk`, `run`, `dash`, `sleep`, `eating`, `lay down`, `sitting`, `attack`, `hurt`, `bark`, `die`, `dancing`, `surprising`, `fly` |
| Frame size | `32x32` (matches our current 32×32 atlas exactly) |
| Formats | PNG sprite sheet, Aseprite source, GIF, individual frames |
| Extras | backgrounds + furniture sprites (the "cute 32-bit background" you asked for) |
| Price | `$0.00 USD or more` (free / pay-what-you-want) |
| License | commercial or personal use, editable freely, no redistribute/resell |

Recommended creature: `Cat` — the most expressive line and the most universally "cozy
desk buddy." Suggested name: `Mochi`. Because `dog`/`bunny`/`bird` ship in the same pack at
the same 32×32 size, switching the creature later is a one-line asset swap.

Honest note on "emotions" (answering your question directly): this is a behavior pack, not a
labelled happy/sad/angry pack. There is no stock "stressed face" frame. We get emotion three
ways, in order of effort:

1. Map the behavior animations to moods (free, immediate) — e.g. `dancing` = great,
   `idle` = calm, `surprising` = alert/tense, `hurt`+shake = overwhelmed, `lay down`/`sleep`
   = eye-tired. This is the same trick the current build already uses (`Attack`→eat,
   `Damage`→hurt), so it's consistent with the codebase.
2. Layer the existing emoji-thought + colour-tint engine on top (😣 💢 😴 🥰 …) for
   fine-grained, unmistakable emotion. Already built in `game.js` (`showThought`, `moodEmoji`).
3. (Optional polish) Author 1–2 custom expression frames in Aseprite — a sweat-drop
   "stressed" pose and a teary "sad" pose — the license allows editing. ~30 min of pixel work
   for true emotion faces if we want them.

Fallback (zero-risk): Elthen's same-rig `Cat`/`Fox` (the same artist as the current panda)
is a near drop-in if the ToffeeCraft atlas conversion is fiddly. Kept as plan B only.

---

## 3. The emotion model — stress → expression mapping

Single source of truth: a `mood` derived every tick from MyoDesk signals (+ the pet's own
stats as a fallback when MyoDesk isn't connected).

MyoDesk inputs (all already computed in `MyoDesk_UnoQ/assets/index.html`):

- `tensionScore` 0–100 and `stressLevel` 0/1/2 (brow-furrow primary + jaw secondary)
- `eyeStrain` `OK`/`STRAIN` and `blinkRate` (per-minute)
- `postureClose` (screen < 400 mm sustained)

Mood state machine (priority top-down — first match wins):

| Mood | Trigger (from MyoDesk) | Pet animation | Emoji set | Tint / FX | MyoDesk actuator (already exists) |
|---|---|---|---|---|---|
| `overwhelmed` | `stressLevel == 2` (tension ≥ 60) | `hurt` + shake tween | 😣 💢 😰 | red pulse | LEDs red + 150 Hz hum |
| `tense` | `stressLevel == 1` (tension 30–59) | `surprising` / stiff idle | 😟 😬 | amber edge | LEDs amber |
| `eye_tired` | `eyeStrain == STRAIN` or blink < 8/min | `lay down` / `sleep`, eye-rub | 😴 👀 💤 | dim + soften | cyan eye-cue + chirp |
| `slouch` | `postureClose` true | `surprising` (lean-back) | ⚠️ 🙅 | quick violet flash | violet posture cue + beep |
| `content` | calm, blink healthy, good posture | `idle` / `walk` wander | 🙂 🍵 🐾 | neutral warm | calm blue |
| `happy` | sustained calm ≥ N seconds | `dancing` / hop | 🥰 ✨ 🎵 💕 | bright | calm blue |

Long-term tie-in (game progression): translate sustained wellness into the existing stats so
the care loop has meaning —

- tension high → drains `happiness` and `focus` over time (you must self-soothe to recover).
- eye strain  → drains `energy` (the pet gets tired when you do).
- calm streak → grants XP → the pet levels up. "Look after yourself, level up your buddy."

This reuses `applyDecay`/`applyAction` in `src/state.js` — we add a `WELLNESS` nudge path,
not a new engine.

---

## 4. Architecture — how MyoDesk drives the pet

Both apps run on the same UNO Q (Debian side). Key constraint discovered: MyoDesk is served
over `HTTPS` (`WebUI(use_tls=True)` so the camera works), and the Tamagotchi daemon is plain
`HTTP` on `:3000`. A browser `fetch` from the https MyoDesk page to `http://…:3000` is blocked
as mixed content. So the browser must not call the Tamagotchi server directly.

Recommended data flow (avoids mixed content, browser stays same-origin):

```
MyoDesk browser (MediaPipe + wellness math)
   │  POST /api/wellness  (SAME ORIGIN — already POSTs /api/command)
   ▼
MyoDesk Python  (MyoDesk_UnoQ/python/main.py)
   │  server-side HTTP POST  ── http://127.0.0.1:3000/api/wellness
   ▼
Tamagotchi Express daemon (src/server.js)  →  state.js mood + stat nudge
   ▲
   │  GET /api/state  (polled every 1s by app.js, already happening)
Tamagotchi browser / kiosk (Phaser pet reacts)
```

Why this shape:
- The wellness numbers live in the MyoDesk browser, so the browser sends them — but only to
  its own Python (same origin, no CORS, no mixed content). Python relays server-to-server on
  localhost. Clean and secure (data never leaves the board — matches MyoDesk's privacy story).
- The Tamagotchi front-end already polls `GET /api/state` every second (`app.js`), so it
  picks up the new `mood` field for free.

Alternatives (documented, not recommended):
- Run the Tamagotchi daemon over HTTPS too and let the MyoDesk browser POST it directly
  (needs a second cert + CORS). More moving parts.
- Merge both dashboards into one page served by MyoDesk's WebUI brick. Biggest rewrite.

---

## 5. Code changes (file-by-file checklist)

Assets — `TamagotDashboard/public/assets/`
- Add the chosen cat sheet. Two integration paths:
  - Path A (preferred, least churn): open the pack's Aseprite source, export `JSON Hash`
    with a filename template that yields frame keys like `Cat (Idle) 0.ase`, matching the
    `generateFrameNames({ prefix, suffix })` pattern already in `game.js`. game.js then only
    needs new prefixes + per-anim frame counts.
  - Path B: load the PNG as a fixed 32×32 `this.load.spritesheet(...)` and define animations
    by frame index ranges. Rewrites the `makeAnim` calls but drops the atlas JSON entirely.
- Add one background image from the pack (`assets/room.png`) for the "cute 32-bit background."

`public/game.js`
- `preload`: load the new atlas/spritesheet + `room.png`.
- Add the background as an image at depth 0 (keep the in-engine day/night tint overlay over
  it — it still works as ambiance; optionally drop the hand-drawn room rectangles).
- Rewrite the `makeAnim(...)` block for the pack's tags + real frame counts.
- Add `setMood(mood)` on `CabinScene`: switches body animation + emoji + tint/FX per §3 table.
- Extend `window.PandaGame` with `setMood(mood)` so `app.js` can push it.

`src/server.js`
- Add `POST /api/wellness` → validate `{ tensionScore, stressLevel, eyeStrain, blinkRate,
  postureClose }`, call a new `applyWellness(state, payload)` in `state.js`, persist, return.
- Add a tiny CORS allowance ONLY if we choose a direct-browser path (not needed for the
  Python-relay flow). Keep it off by default for security.

`src/state.js`
- Add `applyWellness(state, signals, now)`: runs `applyDecay` first, then nudges
  `happiness`/`focus`/`energy` per §3 and computes a `mood` string. Add `mood` to the state
  object (default `content`). Add a `MYODESK` tuning block next to `COMPANION_CONFIGS`.

`public/app.js`
- In `updateUIState`, read `state.mood` and call `window.PandaGame.setMood(state.mood)`.
- Optional: show a small "Wellness: calm/tense/…" readout + the live tension number in the HUD.

`MyoDesk_UnoQ/python/main.py`
- Add `web.expose_api("POST", "/api/wellness", api_wellness)`; `api_wellness` forwards the
  payload to `http://127.0.0.1:3000/api/wellness` via `urllib.request` (stdlib, no new pip dep).
- Make the target URL configurable via env (`TAMAGOTCHI_URL`), default localhost.

`MyoDesk_UnoQ/assets/index.html`
- Where it already computes `tensionScore`, `stress`, `strain`, `blinkRate`, add a throttled
  (~2 Hz) `fetch('/api/wellness', {POST})` with the wellness payload. No new libraries.

Tests (`src/*.test.js`)
- `state.test.js`: `applyWellness` maps each stress band to the right mood + stat direction.
- `server.test.js`: `POST /api/wellness` validates input and returns `mood`.
- Keep the existing 103 green.

Docs
- Update `PROJECT.md` / `README.md`: new creature + art credit (ToffeeCraft), the
  `/api/wellness` contract, and the MyoDesk wiring + mixed-content note.

---

## 6. Runs on Arduino UNO Q?  Yes — no hardware change

- The pet art is just static PNGs the Node daemon already serves; the browser does all
  rendering. Swapping sprites/background adds zero compute on the board.
- Both services run on the UNO Q's Debian side: MyoDesk Python on `:7000` (HTTPS), Tamagotchi
  Node on `:3000` (HTTP). The Python→Express relay is a localhost call on the same board.
- Privacy/security stays intact (a Peet priority): camera frames + wellness never leave the
  board; only derived numbers cross between two local processes on `127.0.0.1`.

---

## 7. Hackathon-paced milestones

1. Asset drop (≈45 min): download pack, pick the cat, export atlas (Path A) or wire
   spritesheet (Path B), add `room.png`. Get the new pet idling on the new background.
2. Mood engine (≈60 min): `setMood` in game.js + the §3 mapping; fake-drive it from the
   browser console to verify every pose/emoji/tint.
3. Backend wellness (≈45 min): `applyWellness` + `/api/wellness` + tests; the pet reacts to
   `curl`-posted wellness payloads.
4. MyoDesk wiring (≈45 min): Python relay + the browser POST; full loop: furrow brow → pet
   gets tense; relax → pet dances.
5. Polish (optional): custom Aseprite stress/sad frames, HUD wellness readout, a "you've been
   calm for 5 min, +1 level" celebration. Update docs + working log.

---

## 8. Trade-offs (pros / cons)

Pros
- Free, license-clean, 32×32 art that matches the existing pipeline size exactly.
- Reuses the current mood/tint/care-loop + the 1 s state poll — minimal new surface.
- The wellness-mirror framing makes the two hackathon projects one coherent story.
- Stays on-device; aligns with MyoDesk's privacy-by-design and Peet's security-first rule.

Cons / risks
- The pack is behavior-based, not emotion-labelled — true "stress faces" need ~30 min of
  optional Aseprite editing (mitigated by the emoji + tint layer).
- Aseprite→`JSON Hash` export must match the `generateFrameNames` naming, or we take Path B
  (spritesheet by index) — small fork in the asset step.
- Mixed-content (HTTPS MyoDesk → HTTP Tamagotchi) is a real gotcha; the Python-relay design
  avoids it but adds one server-side hop to maintain.
- `package.json` pins `phaser ^4.1.0` while docs say Phaser 3 — verify which the vendored
  `public/vendor/phaser.min.js` actually is before relying on any version-specific anim API.

---

## 9. Decisions still open (need a quick call before building)

1. Creature: `Cat` (recommended) vs `dog`/`bunny`/`bird` from the same pack.
2. Background: use the pack's room art as a full background image, or keep the current
   in-engine room and only swap the pet? (You asked for a background, so: full image.)
3. Emotion fidelity: ship with mapped behaviors + emoji (fast), or invest ~30 min for custom
   Aseprite stress/sad faces (richer)?
4. Want me to start with milestone 1 (asset drop) now, or wait for these picks?
