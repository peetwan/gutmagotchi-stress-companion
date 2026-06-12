"""
main.py  —  AIoT Stress & Gastritis desk monitor : the "AI brain".

Runs on the UNO Q Linux side (Qualcomm QRB2210) inside Arduino App Lab.

Stress is detected from PURE PASSIVE SIGNALS — no user input. Every second it:
  1. pulls the Modulino sensor frame from the MCU sketch (Bridge.call("read_sensors")):
     motion / posture / ToF-respiration / thermo  (+ meal buttons, see below)
  2. reads the latest acoustic + APDS + Nano-IMU features streamed over USB
  3. fuses ~19 contactless features across 5 channels -> Stress Index + state
  4. updates the gastritis flare risk and drives a NON-intrusive response
     (Pixels colour / breathing pacer / rare gentle chime)
  5. logs everything to a local SQLite file (all on-device, nothing leaves the desk)

The only buttons used are for MEAL logging (not for stress): one tap encodes meal
size -> A = snack, B = light, C = full. This sets the empty-stomach timer that the
gastritis flare model uses. Stress scoring itself never needs any input.

Privacy: the microphone never emits raw audio — only numeric features cross USB.
"""

import asyncio
import sqlite3
import threading
import time
from collections import deque
from pathlib import Path

import numpy as np

try:
    from bleak import BleakClient, BleakScanner
    HAVE_BLE = True
except Exception:
    HAVE_BLE = False

from stress_model import StressModel

# --------------------------------------------------------------------------- #
# Arduino App Lab bridge (graceful fallback so the file also runs on a PC)     #
# --------------------------------------------------------------------------- #
try:
    from arduino.app_utils import App, Bridge
    HAVE_BRIDGE = True
except Exception:
    HAVE_BRIDGE = False

    class _FakeBridge:
        def call(self, method, *args):
            if method == "read_sensors":
                # vib,taps,jerk,distMean,distVar,microMove,respRate,respIrreg,
                # presence,temp,hum,btnA,btnB,btnC
                return "0.01,0,0.005,650,30,0.2,14.0,0.10,1,24.5,48,0,0,0"
            return None
    Bridge = _FakeBridge()

    class App:
        @staticmethod
        def run(user_loop):
            while True:
                user_loop()


# --------------------------------------------------------------------------- #
# Config                                                                       #
# --------------------------------------------------------------------------- #
NANO_BLE_NAME = "StressNano"
FEATURES_CHAR_UUID = "19b10001-e8f2-537e-4f6c-d104768a1214"
DB_PATH = Path(__file__).with_name("stress_log.db")
HIGH_BUZZ_COOLDOWN = 180             # s between "High" chimes
FLARE_NUDGE_COOLDOWN = 1800          # s between gastritis nudges
FLARE_THRESHOLD = 60.0
HUMIDITY_WINDOW = 90                 # samples for the humidity-variance proxy

# Phase A signal cleaning (from the 10-min audit):
# - NANO_CLIP caps physically-implausible spikes before they reach the
#   personal baseline. Nano features occasionally produce huge outliers
#   (peak hit 25,000 vs typical 300; rms_var hit 2,000 vs typical 30)
#   that destabilize MAD-based z-scoring.
# - NANO_MEDIAN_FILTER smooths features whose autocorrelation was below
#   ~0.2 in the audit (alternating-sign noise). A length-3 median is
#   enough to kill single-sample spikes without dulling real changes.
NANO_CLIP = {
    "rms":      1500.0,
    "peak":     5000.0,
    "rms_var":   500.0,
    "hf_ratio":    1.0,
    "crest":      30.0,
    "prox_var":    3.0,
}
NANO_MEDIAN_FILTER = ("zcr", "peak", "rms_var", "hf_ratio", "prox_var")

COLORS = {                           # base RGB the MCU renders (0..255)
    "Calm":     (0, 40, 0),          # green
    "Elevated": (45, 22, 0),         # amber
    "High":     (70, 0, 0),          # red
    "Gastritis": (0, 28, 40),        # teal pulse
    "Away":     (2, 2, 2),           # dim
}
# Meal logging used to come from physical Modulino buttons (A=snack, B=light,
# C=full). Now meals are logged from the RealDashboard web UI via
# POST /api/meal → the dashboard inserts into the meal_log SQLite table, and
# this brain drains that table once per tick (_handle_pending_meals). The
# btnA/B/C fields still arrive in the sensor frame; they are simply ignored.
MEAL_SIZES = {"snack", "light", "full"}


# --------------------------------------------------------------------------- #
# Acoustic + APDS + Nano-IMU feature reader (BLE — connects to "StressNano")   #
# --------------------------------------------------------------------------- #
class NanoReader(threading.Thread):
    """Subscribe BLE feature ของ Nano 33 BLE Sense (StressNano)
    เก็บค่า latest ที่ถูก decode แล้ว reconnect อัตโนมัติเมื่อหลุด

    Nano firmware ส่งข้อมูลในรูป "A,rms,zcr,voiced_ratio,peak,..." ผ่าน notify

    Stale-connection guard (เพิ่งเพิ่มหลังเจอ bug Nano ค้าง):
      - บันทึก timestamp ของ notify ล่าสุด (_last_notify_ts)
      - get() คืน zeros ถ้า notify ขาดเกิน STALE_AFTER_SEC
        → กัน baseline ดูดค่าเก่าค้างเข้าไปเรื่อยๆ ทำให้ z-score เป็น 0
      - _ble_loop watch ค่านี้ด้วย — ถ้า stale ก็ break เพื่อ force reconnect
    """

    # 11 features ที่ Nano firmware ประมวลผลและส่งมา
    KEYS = ["rms", "zcr", "voiced_ratio", "peak", "rms_var",
            "hf_ratio", "crest", "env_mod", "nano_vib", "prox_var", "light"]

    # ถ้าไม่มี notify เกิน N วินาที = stale connection
    STALE_AFTER_SEC = 8.0

    def __init__(self):
        super().__init__(daemon=True)
        self.latest = {k: 0.0 for k in self.KEYS}
        self._last_notify_ts = 0.0
        self._lock = threading.Lock()
        self._stop = False

    def _on_notify(self, _sender, data):
        """callback ที่ bleak เรียกทุกครั้งที่ Nano ส่ง notify"""
        try:
            line = bytes(data).decode("ascii", "ignore").strip()
        except Exception:
            return
        if not line.startswith("A,"):
            return
        parts = line.split(",")[1:]
        if len(parts) != len(self.KEYS):
            return
        try:
            vals = [float(p) for p in parts]
        except ValueError:
            return
        with self._lock:
            self.latest = dict(zip(self.KEYS, vals))
            self._last_notify_ts = time.time()

    async def _ble_loop(self):
        while not self._stop:
            try:
                print(f"[nano-ble] scanning for '{NANO_BLE_NAME}'...")
                device = await BleakScanner.find_device_by_name(
                    NANO_BLE_NAME, timeout=10.0
                )
                if device is None:
                    await asyncio.sleep(2)
                    continue
                print(f"[nano-ble] found {device.address}, connecting...")
                async with BleakClient(device) as client:
                    print("[nano-ble] connected, subscribing to features")
                    await client.start_notify(FEATURES_CHAR_UUID, self._on_notify)
                    # Reset timestamp ตอนเพิ่ง connect (เพื่อให้ stale check ไม่ trigger ทันที)
                    with self._lock:
                        self._last_notify_ts = time.time()
                    # Watch loop — ถ้า notify ขาด > STALE_AFTER_SEC ก็ break ออกไป reconnect
                    while client.is_connected and not self._stop:
                        await asyncio.sleep(1.0)
                        with self._lock:
                            stale = (time.time() - self._last_notify_ts) > self.STALE_AFTER_SEC
                        if stale:
                            print(f"[nano-ble] stale connection (no notify > "
                                  f"{self.STALE_AFTER_SEC}s) — forcing reconnect")
                            break
                    print("[nano-ble] disconnected; will rescan")
                    # Clear latest ทันทีที่ disconnect — กัน baseline ดูดค่าเก่าซ้ำ
                    with self._lock:
                        self.latest = {k: 0.0 for k in self.KEYS}
            except Exception as e:
                print(f"[nano-ble] error: {e}; retrying in 2 s")
                # On error — clear latest ด้วย (กันค่าเก่าค้าง)
                with self._lock:
                    self.latest = {k: 0.0 for k in self.KEYS}
                await asyncio.sleep(2)

    def run(self):
        if not HAVE_BLE:
            print("[nano-ble] bleak not installed — voice channel will stay 0")
            return
        # สร้าง event loop ของ thread นี้เอง (เพราะอยู่คนละ thread กับ main)
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        loop.run_until_complete(self._ble_loop())

    def get(self):
        """Thread-safe get latest features

        ถ้าไม่มี notify ล่าสุดเกิน STALE_AFTER_SEC → คืน zeros (Nano disconnected)
        ทำให้ baseline ไม่ดูดค่าเก่าค้างเข้าไป + voice channel = 0 ที่ตรงกับความจริง
        """
        with self._lock:
            stale = (self._last_notify_ts == 0.0
                     or (time.time() - self._last_notify_ts) > self.STALE_AFTER_SEC)
            if stale:
                return {k: 0.0 for k in self.KEYS}
            return dict(self.latest)


# --------------------------------------------------------------------------- #
# Local logging                                                                #
# --------------------------------------------------------------------------- #
def init_db():
    con = sqlite3.connect(DB_PATH, check_same_thread=False, timeout=5.0)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA busy_timeout=3000")
    con.execute(
        """CREATE TABLE IF NOT EXISTS log (
               ts REAL, stress REAL, state TEXT, flare REAL, consensus REAL,
               voice REAL, respiration REAL, motion REAL, posture REAL, behavior REAL,
               resp_rate REAL, resp_irreg REAL, vib REAL, dist_var REAL,
               temp REAL, hum REAL, presence INT, episode INT,
               stress_load REAL, hours_since_meal REAL, digest_h REAL,
               anomaly_score REAL, drift INT)"""
    )
    # Live migration: add the new online-ML columns if the table predates them.
    existing = {c[1] for c in con.execute("PRAGMA table_info(log)").fetchall()}
    for col, decl in (("anomaly_score", "REAL"), ("drift", "INT")):
        if col not in existing:
            try:
                con.execute(f"ALTER TABLE log ADD COLUMN {col} {decl}")
            except sqlite3.OperationalError:
                pass
    con.execute(
        """CREATE TABLE IF NOT EXISTS events (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               ts REAL, type TEXT, meta TEXT)"""
    )
    # New rich log table — single JSON column per tick keeps schema migrations
    # painless and lets the dashboard show ALL raw signals (sensor frame,
    # nano features, z-scores, masks, SNR) without code changes here.
    con.execute(
        """CREATE TABLE IF NOT EXISTS frames (
               ts REAL PRIMARY KEY, data TEXT)"""
    )
    # Dashboard → brain queue. dashboard.py inserts a row when the user taps a
    # meal-size button in the web UI; the brain drains it each tick (_handle_
    # pending_meals) and marks it consumed.
    con.execute(
        """CREATE TABLE IF NOT EXISTS meal_log (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               ts REAL, size TEXT, source TEXT, consumed INTEGER DEFAULT 0)"""
    )

    # ─── Doctor-assist + history tables (Phase A) ──────────────────────────
    # Each row of these is something a doctor / patient looks back at:
    # episodes, sessions, notes, daily summaries. db_maintenance.py (Phase B)
    # owns the daily aggregation + retention; the brain just writes events.

    # One row per sustained flare > FLARE_THRESHOLD. Open when threshold is
    # crossed for ≥1 min, close when flare drops back. Lets the doctor see
    # "how many flare hours per week / what triggered each one".
    con.execute(
        """CREATE TABLE IF NOT EXISTS flare_episode (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               started_at REAL, ended_at REAL,
               peak_flare REAL, duration_min REAL,
               trigger TEXT,                       -- 'missed_meal' | 'high_stress' | 'late_night'
               hours_empty_stomach REAL,
               avg_stress_during REAL,
               resolved_by TEXT                    -- 'meal' | 'breathing' | 'sleep' | null
        )"""
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_flare_started ON flare_episode(started_at)")

    # Each completed (or skipped) breathing exercise the user did. Lets us
    # measure intervention adoption AND average stress-drop per session.
    con.execute(
        """CREATE TABLE IF NOT EXISTS breathing_session (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               started_at REAL, ended_at REAL,
               completed INTEGER,
               stress_before REAL, stress_after REAL,
               stress_delta REAL,
               source TEXT                         -- 'dashboard' | 'telegram'
        )"""
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_breath_started ON breathing_session(started_at)")

    # Free-form patient/doctor notes — typed via dashboard or Telegram chat.
    # See dashboard.py POST /api/notes.
    con.execute(
        """CREATE TABLE IF NOT EXISTS user_note (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               ts REAL,
               type TEXT,                          -- 'symptom' | 'food_detail' | 'mood' | 'medication'
               text TEXT,
               severity INTEGER                    -- 1-5 for symptoms; null otherwise
        )"""
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_note_ts ON user_note(ts)")

    # Pre-computed daily roll-ups (1 row/day, written nightly by
    # db_maintenance.py). Kept forever — tiny, year-over-year readable.
    con.execute(
        """CREATE TABLE IF NOT EXISTS daily_summary (
               date TEXT PRIMARY KEY,              -- 'YYYY-MM-DD'
               calm_pct REAL, elev_pct REAL, high_pct REAL,
               avg_stress REAL, peak_stress REAL, peak_hour INTEGER,
               avg_flare REAL, max_flare REAL,
               meals_count INTEGER,
               meal_regularity REAL,               -- 0-1: how evenly spaced the day's meals were
               breathing_sessions INTEGER,
               flare_episodes INTEGER,
               flare_minutes_total REAL,
               discipline_score REAL               -- 0-100 composite (Phase D)
        )"""
    )

    # Mid-fidelity 5-min buckets. Recent 7d of `log` stays at 1-Hz; older data
    # gets aggregated here so a doctor can drill back ~3 months without the DB
    # exploding to GB. Pre-aggregated avg+max per bucket.
    con.execute(
        """CREATE TABLE IF NOT EXISTS log_5min (
               ts INTEGER PRIMARY KEY,             -- bucket start, unix sec
               avg_stress REAL, max_stress REAL,
               avg_flare REAL, max_flare REAL,
               state TEXT,
               samples INTEGER
        )"""
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_log5min_ts ON log_5min(ts)")

    con.commit()
    return con


# --------------------------------------------------------------------------- #
# Sensor frame parsing                                                         #
# --------------------------------------------------------------------------- #
FRAME_KEYS = ["vib", "taps", "jerk", "dist_mean", "dist_var", "micro_move",
              "resp_rate", "resp_irreg", "presence", "temp", "hum",
              "btnA", "btnB", "btnC"]


def parse_frame(s):
    parts = (s or "").split(",")
    if len(parts) != len(FRAME_KEYS):
        return None
    try:
        return dict(zip(FRAME_KEYS, [float(p) for p in parts]))
    except ValueError:
        return None


def is_quiet_hours():
    h = time.localtime().tm_hour
    return h >= 22 or h < 7


# --------------------------------------------------------------------------- #
# Application                                                                  #
# --------------------------------------------------------------------------- #
class Brain:
    def __init__(self):
        self.model = StressModel()
        self.nano = NanoReader()
        self.nano.start()
        self.db = init_db()
        self.last_high_buzz = 0.0
        self.last_flare_nudge = 0.0
        self.prev_state = "Calm"
        self._present = True
        # Flare-episode state machine (Phase A). When flare_risk rises above
        # FLARE_THRESHOLD for ≥1 tick we open a row; when it drops back below
        # for ≥6 ticks (filter twitches) we close it and stamp duration + peak.
        # See _maybe_update_flare_episode().
        self._flare_open_at = None          # epoch sec when current episode opened
        self._flare_peak = 0.0
        self._flare_below_streak = 0
        self._flare_stress_sum = 0.0
        self._flare_samples = 0
        self._hum_hist = deque(maxlen=HUMIDITY_WINDOW)
        # Tiny rolling buffers for the median filter on noisy nano features.
        self._nano_med = {k: deque(maxlen=3) for k in NANO_MEDIAN_FILTER}
        # Phase 8: energy-based breath intensity display.
        # Maps chest-motion energy (micro_move) onto a bpm-shaped display so
        # the dashboard responds visibly to fast/slow/hold breathing even
        # when the ToF signal isn't clean enough for accurate Goertzel.
        self._mm_hist = deque(maxlen=10)        # last 10 s of micro_move
        self._resp_demo_ewma = 14.0             # initialize at typical resting

    def _build_features(self, frame, nano):
        self._hum_hist.append(frame["hum"])
        hum_var = float(np.std(self._hum_hist)) if len(self._hum_hist) > 5 else 0.0
        # Clean nano features first: clip outliers, then median-filter the
        # ones the audit flagged as noisy (alternating-sign sample jitter).
        cleaned = {}
        for k, v in nano.items():
            try:
                vf = float(v)
            except (TypeError, ValueError):
                vf = 0.0
            cap = NANO_CLIP.get(k)
            if cap is not None and vf > cap:
                vf = cap
            if k in self._nano_med:
                self._nano_med[k].append(vf)
                buf = sorted(self._nano_med[k])
                vf = buf[len(buf) // 2]
            cleaned[k] = vf
        # Phase 8: energy-based breath intensity override.
        # Chest motion energy = mean(|micro_move|) over recent window.
        # Map log-scale onto bpm range so weak signal still produces a useful
        # visible display. Overrides resp_rate so the dashboard line moves.
        mm = float(frame.get("micro_move", 0.0) or 0.0)
        self._mm_hist.append(abs(mm))
        energy = (sum(self._mm_hist) / len(self._mm_hist)) if self._mm_hist else 0.0
        # Log-scale map: energy=0.01→7 bpm, 0.1→14, 1.0→21, 5.0→28
        import math
        target_bpm = 7.0 + 7.0 * math.log10(max(energy, 0.01) / 0.01)
        if target_bpm < 6: target_bpm = 6.0
        if target_bpm > 30: target_bpm = 30.0
        # Light EWMA to smooth the visible line (α=0.35 → tau ~3 ticks)
        self._resp_demo_ewma = 0.65 * self._resp_demo_ewma + 0.35 * target_bpm
        # Override the MCU's resp_rate value with the demo intensity number.
        # The "real" MCU resp_rate is preserved internally but the dashboard
        # only sees this energy-based proxy.
        frame_resp_override = float(self._resp_demo_ewma)
        # Phase 8b: write override back into frame so DB + dashboard graph see it
        frame["resp_rate"] = frame_resp_override

        # Phase 9: Discrete respiration zone — robust feature for stress.
        # 0=Hold, 1=Calm, 2=Active, 3=Elevated, 4=Heavy. Less noisy than bpm.
        # v1.21 (2026-05-28) — thresholds recalibrated against the actual
        # energy↔bpm log-scale used above (energy=0.6→20bpm, 2.0→24bpm,
        # 5.0→28bpm). Previous fixed thresholds pushed users at 22-28 bpm
        # (their personal "calm sitting" range) into zone=4 Heavy because
        # body posture shifts + typing + casual movement bleed into chest
        # distance energy. New scale matches subjective experience:
        #   Calm     < 0.5   → covers 6-20 bpm   (resting, truly still)
        #   Active   < 2.0   → covers 20-24 bpm  (working, mild movement)
        #   Elevated < 5.0   → covers 24-28 bpm  (animated, noticeable)
        #   Heavy    ≥ 5.0   → 28+ bpm           (genuine deep/rapid breath)
        if energy < 0.005:    resp_zone = 0
        elif energy < 0.5:    resp_zone = 1
        elif energy < 2.0:    resp_zone = 2
        elif energy < 5.0:    resp_zone = 3
        else:                 resp_zone = 4
        frame["resp_zone"] = float(resp_zone)

        feats = dict(cleaned)                    # voice + prox_var + nano_vib + light
        feats.update({
            "vib": frame["vib"], "taps": frame["taps"], "jerk": frame["jerk"],
            "dist_mean": frame["dist_mean"], "dist_var": frame["dist_var"],
            "micro_move": frame["micro_move"],
            "resp_rate": frame_resp_override, "resp_irreg": frame["resp_irreg"],
            "resp_zone": float(resp_zone),       # Phase 9: discrete zone (primary)
            "humidity_var": hum_var, "presence": frame["presence"],
        })
        return feats

    def _log_event(self, kind, meta=""):
        self.db.execute("INSERT INTO events(ts,type,meta) VALUES (?,?,?)",
                        (time.time(), kind, meta))
        self.db.commit()

    def _handle_pending_meals(self):
        """Drain meals queued by dashboard.py (POST /api/meal → meal_log table).
        Returns True if at least one meal was consumed this tick — used to
        trigger the confirmation LED chime in _decide_feedback."""
        try:
            rows = self.db.execute(
                "SELECT id, size, source FROM meal_log "
                "WHERE consumed = 0 ORDER BY id ASC"
            ).fetchall()
        except sqlite3.OperationalError:
            return False
        if not rows:
            return False
        for rid, size, source in rows:
            size = (size or "").strip().lower()
            if size in MEAL_SIZES:
                self.model.gastritis.log_meal(size)
                self._log_event("meal", f"{size} (via {source or 'dashboard'})")
                print(f"[meal] logged from {source or 'dashboard'}: {size} "
                      f"(empty stomach in ~{self.model.gastritis.digest:.1f} h)")
            else:
                print(f"[meal] skipping queued row id={rid} bad size={size!r}")
            self.db.execute("UPDATE meal_log SET consumed = 1 WHERE id = ?", (rid,))
        self.db.commit()
        return True

    def _maybe_update_flare_episode(self, res):
        """State-machine writing rows into flare_episode.

        Opens an episode when flare_risk crosses FLARE_THRESHOLD.
        Closes when flare_risk has been below the threshold for ≥6 ticks
        (filters out brief dips so we don't fragment one real episode into many).
        """
        now = time.time()
        above = res.flare_risk >= FLARE_THRESHOLD

        if above:
            self._flare_below_streak = 0
            if self._flare_open_at is None:
                # opening a new episode
                self._flare_open_at = now
                self._flare_peak = res.flare_risk
                self._flare_stress_sum = res.index
                self._flare_samples = 1
            else:
                self._flare_peak = max(self._flare_peak, res.flare_risk)
                self._flare_stress_sum += res.index
                self._flare_samples += 1
            return

        # below threshold
        if self._flare_open_at is None:
            return                                   # nothing to close

        self._flare_below_streak += 1
        if self._flare_below_streak < 6:
            # carry the episode through the dip, still counting samples
            self._flare_stress_sum += res.index
            self._flare_samples += 1
            return

        # ≥6 sec below threshold → episode is over, write the row
        started = self._flare_open_at
        ended   = now - self._flare_below_streak     # back-date to last-above tick
        duration_min = max(0.0, (ended - started) / 60.0)
        avg_stress = (self._flare_stress_sum / self._flare_samples) if self._flare_samples else 0.0
        h_empty = res.flare_detail.get("hours_since_meal", 0.0) - res.flare_detail.get("digest_h", 0.0)
        h_empty = max(0.0, h_empty)
        # crude trigger labelling — first match wins
        trigger = "missed_meal" if h_empty > 0.5 else (
                  "late_night" if (time.localtime(started).tm_hour >= 22 or time.localtime(started).tm_hour < 4)
                  else "high_stress")
        try:
            self.db.execute(
                "INSERT INTO flare_episode(started_at, ended_at, peak_flare, duration_min, "
                "trigger, hours_empty_stomach, avg_stress_during, resolved_by) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (started, ended, round(self._flare_peak, 1), round(duration_min, 2),
                 trigger, round(h_empty, 2), round(avg_stress, 1), None)
            )
            self.db.commit()
            print(f"[episode] flare closed: peak={self._flare_peak:.0f} "
                  f"dur={duration_min:.1f}min trigger={trigger}")
        except sqlite3.OperationalError as e:
            print(f"[episode] write failed: {e}")
        # reset state
        self._flare_open_at = None
        self._flare_peak = 0.0
        self._flare_below_streak = 0
        self._flare_stress_sum = 0.0
        self._flare_samples = 0

    def _decide_feedback(self, res, meal_ack):
        now = time.time()
        quiet = is_quiet_hours()

        if meal_ack:                              # quick confirmation chime
            r, g, b = COLORS["Calm"]
            return 0, r, g, b, 1

        if (res.flare_risk >= FLARE_THRESHOLD
                and now - self.last_flare_nudge > FLARE_NUDGE_COOLDOWN):
            self.last_flare_nudge = now
            r, g, b = COLORS["Gastritis"]
            h = res.flare_detail["hours_since_meal"]
            self._log_event("flare_nudge", f"risk={res.flare_risk:.0f} h={h:.1f}")
            print(f"[nudge] gastritis flare risk {res.flare_risk:.0f} "
                  f"({h:.1f} h since meal) -> breathe + hydrate")
            return 3, r, g, b, (0 if quiet else 2)

        if not self._present:
            r, g, b = COLORS["Away"]
            return 0, r, g, b, 0

        state = res.state
        r, g, b = COLORS[state]
        buzz = 0
        if state == "High" and self.prev_state != "High":
            self._log_event("high_entered", f"index={res.index}")
            if not quiet and now - self.last_high_buzz > HIGH_BUZZ_COOLDOWN:
                self.last_high_buzz = now
                buzz = 1
                print(f"[nudge] sustained stress (index {res.index}) -> paced breathing")
        return {"Calm": 0, "Elevated": 1, "High": 2}[state], r, g, b, buzz

    def _log(self, res, frame, feats):
        c = res.channels
        ts = time.time()
        # Explicit column list — robust to future schema additions and matches
        # the migration in init_db().
        self.db.execute(
            "INSERT INTO log (ts,stress,state,flare,consensus,"
            "voice,respiration,motion,posture,behavior,"
            "resp_rate,resp_irreg,vib,dist_var,temp,hum,presence,episode,"
            "stress_load,hours_since_meal,digest_h,anomaly_score,drift) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (ts, res.index, res.state, res.flare_risk, res.consensus,
             c["voice"], c["respiration"], c["motion"], c["posture"], c["behavior"],
             frame["resp_rate"], frame["resp_irreg"], frame["vib"], frame["dist_var"],
             frame["temp"], frame["hum"], int(frame["presence"]), int(res.episode),
             self.model.gastritis.stress_load,
             res.flare_detail["hours_since_meal"],
             res.flare_detail["digest_h"],
             float(res.anomaly_score), int(bool(res.drift_detected))),
        )
        # Rich JSON blob — dashboard reads this for "raw signals" + "why" panels
        import json
        payload = {
            "frame": {k: round(float(frame.get(k, 0)), 4) for k in
                      ("vib", "taps", "jerk", "dist_mean", "dist_var",
                       "micro_move", "resp_rate", "resp_zone", "resp_irreg", "temp",
                       "hum", "presence")},
            "nano": {k: round(float(feats.get(k, 0)), 4) for k in
                     ("rms", "zcr", "voiced_ratio", "peak", "rms_var",
                      "hf_ratio", "crest", "env_mod", "nano_vib", "prox_var")},
            "channels": c,
            "snr": res.snr,
            "raw_z": res.raw_z,
            "mask": res.mask,
        }
        self.db.execute("INSERT OR REPLACE INTO frames VALUES (?,?)",
                        (ts, json.dumps(payload, separators=(",", ":"))))
        self.db.commit()

    def loop(self):
        # Read sensor frame from MCU.  Tolerate Bridge errors (router restart,
        # MCU not yet registered, etc.) — just sleep and retry next tick.
        try:
            raw = Bridge.call("read_sensors")
        except Exception as e:
            print(f"[bridge] read_sensors error: {e}")
            time.sleep(1)
            return
        frame = parse_frame(raw)
        if frame is None:
            time.sleep(1)
            return
        self._present = bool(frame["presence"])

        meal_ack = self._handle_pending_meals()
        feats = self._build_features(frame, self.nano.get())
        res = self.model.update(feats)

        code, r, g, b, buzz = self._decide_feedback(res, meal_ack)
        # Actuator command — non-critical if it fails (LEDs won't update once).
        try:
            Bridge.call("set_feedback", code, r, g, b, buzz)
        except Exception as e:
            print(f"[bridge] set_feedback error: {e}")
        self.prev_state = res.state
        self._maybe_update_flare_episode(res)

        self._log(res, frame, feats)
        drift_tag = " DRIFT" if res.drift_detected else ""
        print(f"S={res.index:5.1f} [{res.state:8s}] consensus={res.consensus:.2f} "
              f"flare={res.flare_risk:4.0f} anom={res.anomaly_score:.3f}{drift_tag} "
              f"ch={res.channels}")
        time.sleep(1)


def main():
    brain = Brain()
    print("AIoT stress monitor running (pure-signal). Meals are now logged "
          "from the RealDashboard web UI (POST /api/meal → meal_log table).")
    App.run(user_loop=brain.loop)


if __name__ == "__main__":
    main()
