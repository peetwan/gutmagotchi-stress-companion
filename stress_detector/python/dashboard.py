"""
dashboard.py — Comprehensive live dashboard for the desk stress monitor.

Serves at http://<uno-q-ip>:8080 — a multi-panel real-time view of EVERY signal
the brain is producing, refreshed every 3 seconds.

Panels:
  • Top status (stress index, state, flare, consensus, BLE / sensors)
  • Stress timeline (last 5 / 15 / 60 minutes / 6h, selectable)
  • Five-channel overlay (voice/respiration/motion/posture/behavior over time)
  • Channel SNR bars (live)
  • Raw sensors (distance mm, IMU az, respiration bpm, temp, humidity)
  • Z-scores heatmap (all 19 features at current tick)
  • Gastritis flare risk over time + stomach state
  • Events log (meals, episodes, nudges)

Uses Chart.js from CDN — your browser fetches it; the UNO Q only serves HTML +
JSON. Single Python file, no JS build step, no framework deps. SQLite reads.
"""

import json
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

DB_PATH = Path(__file__).with_name("stress_log.db")
PORT = 8080


# --------------------------------------------------------------------------- #
# Data access
# --------------------------------------------------------------------------- #
# Hot-path cache. Brain writes new frames at ~1Hz, so a 250ms TTL serves
# all overlapping client polls from memory without ever staling the feel of
# the dashboard. Schema is cached once because PRAGMA table_info has more
# overhead than the SELECT itself.
_CACHE_LATEST = {"data": None, "ts": 0.0}
_CACHE_LATEST_TTL = 0.25
_COLS_CACHE = {"log": None}


def _conn():
    con = sqlite3.connect(DB_PATH, timeout=5.0)
    con.execute("PRAGMA journal_mode=WAL")
    return con


def fetch_latest():
    now = time.time()
    cached = _CACHE_LATEST
    if cached["data"] is not None and (now - cached["ts"]) < _CACHE_LATEST_TTL:
        return cached["data"]
    if not DB_PATH.exists():
        return None
    con = _conn()
    try:
        if _COLS_CACHE["log"] is None:
            cur = con.execute("PRAGMA table_info(log)")
            _COLS_CACHE["log"] = [r[1] for r in cur.fetchall()]
        cols = _COLS_CACHE["log"]
        if not cols:
            return None
        row = con.execute("SELECT * FROM log ORDER BY ts DESC LIMIT 1").fetchone()
        latest = dict(zip(cols, row)) if row else None
        if latest is not None:
            # Also pull the rich JSON frame
            frame_row = con.execute(
                "SELECT data FROM frames ORDER BY ts DESC LIMIT 1"
            ).fetchone()
            if frame_row:
                try:
                    latest["_rich"] = json.loads(frame_row[0])
                except Exception:
                    latest["_rich"] = {}
        _CACHE_LATEST["data"] = latest
        _CACHE_LATEST["ts"] = now
        return latest
    finally:
        con.close()


def fetch_series(seconds):
    """Compact arrays for a given time window. Decimates to ~600 points max.
    Includes anomaly_score (Phase 2 — river HalfSpaceTrees output).
    """
    empty = {"t": [], "stress": [], "state": [], "channels": {},
             "flare": [], "consensus": [], "anomaly": []}
    if not DB_PATH.exists():
        return empty
    since = time.time() - seconds
    con = _conn()
    try:
        # COALESCE so older rows (before anomaly_score column was added) stay 0
        try:
            rows = con.execute(
                "SELECT ts,stress,state,flare,consensus,voice,respiration,motion,"
                "posture,behavior,COALESCE(anomaly_score,0) FROM log "
                "WHERE ts >= ? ORDER BY ts ASC",
                (since,),
            ).fetchall()
        except sqlite3.OperationalError:
            # DB pre-Phase-2 — no anomaly_score column
            rows = con.execute(
                "SELECT ts,stress,state,flare,consensus,voice,respiration,motion,"
                "posture,behavior FROM log WHERE ts >= ? ORDER BY ts ASC",
                (since,),
            ).fetchall()
            rows = [(*r, 0.0) for r in rows]
    finally:
        con.close()
    if not rows:
        return empty
    # Decimate
    step = max(1, len(rows) // 600)
    rows = rows[::step]
    return {
        "t": [r[0] for r in rows],
        "stress": [r[1] for r in rows],
        "state": [r[2] for r in rows],
        "flare": [r[3] for r in rows],
        "consensus": [r[4] for r in rows],
        "anomaly": [r[10] for r in rows],
        "channels": {
            "voice": [r[5] for r in rows],
            "respiration": [r[6] for r in rows],
            "motion": [r[7] for r in rows],
            "posture": [r[8] for r in rows],
            "behavior": [r[9] for r in rows],
        },
    }


def fetch_raw_series(seconds):
    """Raw sensor values over time from the frames table."""
    if not DB_PATH.exists():
        return {"t": [], "dist_mean": [], "vib": [], "resp_rate": [], "resp_zone": [],
                "temp": [], "hum": [], "rms": [], "voiced_ratio": []}
    since = time.time() - seconds
    con = _conn()
    try:
        rows = con.execute(
            "SELECT ts,data FROM frames WHERE ts >= ? ORDER BY ts ASC", (since,)
        ).fetchall()
    finally:
        con.close()
    out = {"t": [], "dist_mean": [], "vib": [], "resp_rate": [], "resp_zone": [],
           "temp": [], "hum": [], "rms": [], "voiced_ratio": []}
    step = max(1, len(rows) // 600)
    for ts, blob in rows[::step]:
        try:
            d = json.loads(blob)
        except Exception:
            continue
        out["t"].append(ts)
        f = d.get("frame", {}); n = d.get("nano", {})
        out["dist_mean"].append(f.get("dist_mean", 0))
        out["vib"].append(f.get("vib", 0))
        out["resp_rate"].append(f.get("resp_rate", 0))
        out["resp_zone"].append(f.get("resp_zone", 1))
        out["temp"].append(f.get("temp", 0))
        out["hum"].append(f.get("hum", 0))
        out["rms"].append(n.get("rms", 0))
        out["voiced_ratio"].append(n.get("voiced_ratio", 0))
    return out


def fetch_health():
    """Live MCU health probe via Bridge RPC. Calls into the running brain
    container (docker exec) so the dashboard can show init flags + watchdog
    counters without the brain having to publish them every tick.
    Read-only, ~30 ms overhead. Cached client-side so polling rate is fine."""
    import subprocess
    out = {"init": "", "health": "", "i2c": "", "error": None}
    try:
        res = subprocess.run(
            ["docker", "exec", "stress_ble", "python3", "-c",
             "from arduino.app_utils import Bridge\n"
             "print(Bridge.call('check_init'))\n"
             "print(Bridge.call('get_health'))\n"
             "print(Bridge.call('scan_i2c'))"],
            capture_output=True, text=True, timeout=4
        )
        lines = res.stdout.strip().split("\n")
        if len(lines) >= 3:
            out["init"]   = lines[0]
            out["health"] = lines[1]
            out["i2c"]    = lines[2]
        elif res.stderr:
            out["error"] = res.stderr.strip()[:160]
    except (subprocess.TimeoutExpired, FileNotFoundError, Exception) as e:
        out["error"] = str(e)[:160]
    return out


VALID_MEAL_SIZES = {"snack", "light", "full"}


def log_meal(size, source="dashboard"):
    """Queue a meal for the brain to consume on its next tick.

    The brain (main.py) drains the meal_log table once per second in
    _handle_pending_meals() — that's where the gastritis flare calculation
    actually picks up the new digest window. We just write to the shared DB.
    """
    size = (size or "").strip().lower()
    if size not in VALID_MEAL_SIZES:
        return False, f"invalid size {size!r}; expected snack/light/full"
    con = _conn()
    try:
        # Defensive create — brain creates this too, but we don't want to fail
        # the first POST if the dashboard happens to be up before the brain.
        con.execute(
            "CREATE TABLE IF NOT EXISTS meal_log ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, "
            "ts REAL, size TEXT, source TEXT, consumed INTEGER DEFAULT 0)"
        )
        con.execute(
            "INSERT INTO meal_log(ts, size, source, consumed) VALUES (?, ?, ?, 0)",
            (time.time(), size, source),
        )
        con.commit()
    finally:
        con.close()
    return True, size


def fetch_events(limit=50, hours=24):
    if not DB_PATH.exists():
        return []
    con = _conn()
    since = time.time() - hours * 3600
    try:
        rows = con.execute(
            "SELECT ts,type,meta FROM events WHERE ts>=? "
            "ORDER BY ts DESC LIMIT ?", (since, limit)
        ).fetchall()
    except sqlite3.OperationalError:
        rows = []
    finally:
        con.close()
    return [{"t": r[0], "type": r[1], "meta": r[2]} for r in rows]


# --------------------------------------------------------------------------- #
# History tables — read endpoints for the doctor view (Phase A)              #
# --------------------------------------------------------------------------- #
def fetch_flare_episodes(days=14):
    if not DB_PATH.exists(): return []
    since = time.time() - days * 86400
    con = _conn()
    try:
        rows = con.execute(
            "SELECT id, started_at, ended_at, peak_flare, duration_min, "
            "trigger, hours_empty_stomach, avg_stress_during, resolved_by "
            "FROM flare_episode WHERE started_at >= ? ORDER BY started_at DESC LIMIT 200",
            (since,)
        ).fetchall()
    except sqlite3.OperationalError:
        rows = []
    finally:
        con.close()
    return [
        {"id": r[0], "started_at": r[1], "ended_at": r[2], "peak_flare": r[3],
         "duration_min": r[4], "trigger": r[5], "hours_empty_stomach": r[6],
         "avg_stress_during": r[7], "resolved_by": r[8]}
        for r in rows
    ]


def fetch_breathing_sessions(days=14):
    if not DB_PATH.exists(): return []
    since = time.time() - days * 86400
    con = _conn()
    try:
        rows = con.execute(
            "SELECT id, started_at, ended_at, completed, "
            "stress_before, stress_after, stress_delta, source "
            "FROM breathing_session WHERE started_at >= ? ORDER BY started_at DESC LIMIT 100",
            (since,)
        ).fetchall()
    except sqlite3.OperationalError:
        rows = []
    finally:
        con.close()
    return [
        {"id": r[0], "started_at": r[1], "ended_at": r[2], "completed": bool(r[3]),
         "stress_before": r[4], "stress_after": r[5], "stress_delta": r[6], "source": r[7]}
        for r in rows
    ]


def fetch_notes(days=90):
    if not DB_PATH.exists(): return []
    since = time.time() - days * 86400
    con = _conn()
    try:
        rows = con.execute(
            "SELECT id, ts, type, text, severity FROM user_note "
            "WHERE ts >= ? ORDER BY ts DESC LIMIT 500",
            (since,)
        ).fetchall()
    except sqlite3.OperationalError:
        rows = []
    finally:
        con.close()
    return [
        {"id": r[0], "ts": r[1], "type": r[2], "text": r[3], "severity": r[4]}
        for r in rows
    ]


def fetch_daily_summary(days=90):
    if not DB_PATH.exists(): return []
    con = _conn()
    try:
        rows = con.execute(
            "SELECT date, calm_pct, elev_pct, high_pct, avg_stress, peak_stress, peak_hour, "
            "avg_flare, max_flare, meals_count, meal_regularity, breathing_sessions, "
            "flare_episodes, flare_minutes_total, discipline_score "
            "FROM daily_summary ORDER BY date DESC LIMIT ?",
            (days,)
        ).fetchall()
    except sqlite3.OperationalError:
        rows = []
    finally:
        con.close()
    return [
        {"date": r[0], "calm_pct": r[1], "elev_pct": r[2], "high_pct": r[3],
         "avg_stress": r[4], "peak_stress": r[5], "peak_hour": r[6],
         "avg_flare": r[7], "max_flare": r[8], "meals_count": r[9],
         "meal_regularity": r[10], "breathing_sessions": r[11],
         "flare_episodes": r[12], "flare_minutes_total": r[13],
         "discipline_score": r[14]}
        for r in rows
    ]


def log_note(text, type_="symptom", severity=None, ts=None):
    if not text or not text.strip(): return False, "empty note"
    ts = ts if ts is not None else time.time()
    con = _conn()
    try:
        con.execute(
            "CREATE TABLE IF NOT EXISTS user_note ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, type TEXT, text TEXT, severity INTEGER)"
        )
        con.execute(
            "INSERT INTO user_note(ts, type, text, severity) VALUES (?,?,?,?)",
            (ts, type_, text.strip()[:1000], severity)
        )
        con.commit()
    finally:
        con.close()
    return True, "ok"


def log_breathing_session(started_at, ended_at, completed,
                          stress_before=None, stress_after=None, source="dashboard"):
    con = _conn()
    try:
        con.execute(
            "CREATE TABLE IF NOT EXISTS breathing_session ("
            "id INTEGER PRIMARY KEY AUTOINCREMENT, started_at REAL, ended_at REAL, "
            "completed INTEGER, stress_before REAL, stress_after REAL, stress_delta REAL, source TEXT)"
        )
        delta = None
        if stress_before is not None and stress_after is not None:
            delta = round(float(stress_after) - float(stress_before), 1)
        con.execute(
            "INSERT INTO breathing_session(started_at, ended_at, completed, "
            "stress_before, stress_after, stress_delta, source) VALUES (?,?,?,?,?,?,?)",
            (started_at, ended_at, int(bool(completed)),
             stress_before, stress_after, delta, source)
        )
        con.commit()
    finally:
        con.close()
    return True


# --------------------------------------------------------------------------- #
# HTML page (Chart.js, vanilla JS)
# --------------------------------------------------------------------------- #
HTML = r"""<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>UNO Q · Stress Monitor</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/chartjs-adapter-date-fns/dist/chartjs-adapter-date-fns.bundle.min.js"></script>
<style>
 *{box-sizing:border-box}
 body{font-family:system-ui,-apple-system,sans-serif;background:#0e1014;color:#e8eaed;margin:0;padding:1rem}
 .wrap{max-width:1280px;margin:0 auto}
 h1{font-size:1.1rem;font-weight:600;margin:0 0 .5rem;opacity:.85}
 .hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:.8rem;flex-wrap:wrap;gap:.5rem}
 .range{display:flex;gap:.25rem}
 .range button{background:#1a1d24;color:#9ca0a8;border:1px solid #2a2e36;padding:.3rem .7rem;border-radius:6px;cursor:pointer;font-size:.78rem}
 .range button.active{background:#2a3140;color:#e8eaed;border-color:#3a4256}
 .grid{display:grid;gap:.75rem}
 .top{grid-template-columns:repeat(6,1fr)}
 .row2{grid-template-columns:1fr 1fr}
 .row3{grid-template-columns:1fr 1fr 1fr}
 .row4{grid-template-columns:repeat(4,1fr)}
 .card{background:#1a1d24;border-radius:10px;padding:.85rem 1rem}
 .label{font-size:.66rem;opacity:.5;text-transform:uppercase;letter-spacing:.06em;margin-bottom:.35rem}
 .val{font-size:1.8rem;font-weight:700;font-variant-numeric:tabular-nums;line-height:1}
 .pill{display:inline-block;padding:.25rem .7rem;border-radius:999px;font-size:.85rem;font-weight:600;color:#0e1014}
 .sub{font-size:.7rem;opacity:.55;margin-top:.25rem}
 .chart-card{padding:.85rem 1rem}
 .chart-card .label{margin-bottom:.4rem}
 .chartbox{position:relative;height:200px}
 .chartbox.tall{height:240px}
 .bars{margin-top:.2rem}
 .bar{display:grid;grid-template-columns:6.5rem 1fr 4rem;align-items:center;gap:.5rem;margin-bottom:.3rem;font-size:.82rem}
 .bar .name{opacity:.7}
 .bar .track{height:.45rem;background:#2a2e36;border-radius:999px;overflow:hidden}
 .bar .fill{height:100%;background:linear-gradient(90deg,#6fdca0,#ffc771 55%,#ff8585);border-radius:999px;transition:width .3s}
 .bar .fillneg{background:linear-gradient(90deg,#4a90e2,#6fa5d8 100%)}
 .bar .v{text-align:right;opacity:.75;font-variant-numeric:tabular-nums;font-size:.75rem}
 .events{font-size:.78rem;max-height:300px;overflow-y:auto}
 .events .e{display:flex;gap:.7rem;padding:.3rem 0;border-bottom:1px solid #22262e;align-items:baseline}
 .events .t{opacity:.5;font-variant-numeric:tabular-nums;min-width:3.2rem}
 .events .type{min-width:4rem;font-weight:600;font-size:.7rem;letter-spacing:.04em}
 .events .type.meal{color:#6fdca0}
 .events .type.episode{color:#ff8585}
 .events .type.nudge{color:#ffc771}
 .events .meta{opacity:.55;font-size:.74rem}
 .heat{display:grid;grid-template-columns:repeat(5,1fr);gap:.4rem;margin-top:.4rem;font-size:.7rem}
 .heat .hcell{padding:.45rem .5rem;border-radius:6px;background:#22262e;text-align:center}
 .heat .hcell .hk{opacity:.6;font-size:.62rem;text-transform:uppercase;letter-spacing:.05em}
 .heat .hcell .hv{font-weight:700;font-size:.95rem;margin-top:.15rem;font-variant-numeric:tabular-nums}
 .heat .hcell.missing{opacity:.35;background:#1a1d24}
 .row-snr{margin-top:.4rem}
 @media (max-width:880px){.top{grid-template-columns:1fr 1fr}.row2,.row3,.row4{grid-template-columns:1fr}}
 .health-list{font-size:.74rem;line-height:1.55;font-variant-numeric:tabular-nums}
 .health-list .row{display:flex;gap:.4rem;padding:.18rem 0;border-bottom:1px solid #22262e}
 .health-list .row:last-child{border-bottom:none}
 .health-list .k{opacity:.55;min-width:5.5rem}
 .health-list .v{flex:1}
 .health-list .ok{color:#6fdca0}
 .health-list .bad{color:#ff8585}
 .health-list .warn{color:#ffc771}
</style></head><body><div class="wrap">

<div class="hd">
 <h1>🫁 UNO Q Stress Monitor — comprehensive view</h1>
 <div class="range" id="range">
  <button data-s="60">1m</button>
  <button data-s="300" class="active">5m</button>
  <button data-s="900">15m</button>
  <button data-s="3600">1h</button>
  <button data-s="21600">6h</button>
 </div>
</div>

<div class="grid top">
 <div class="card"><div class="label">Stress Index</div><div class="val" id="stress" style="color:#e0b656">—</div></div>
 <div class="card"><div class="label">State</div><div class="val"><span class="pill" id="state">—</span></div></div>
 <div class="card"><div class="label">Consensus</div><div class="val" id="consensus">—</div><div class="sub" id="consensus_sub">channels agreeing</div></div>
 <div class="card"><div class="label">Flare risk</div><div class="val" id="flare">—</div><div class="sub" id="flare_sub">gastritis</div></div>
 <div class="card"><div class="label">BLE Nano</div><div class="val" id="nano" style="font-size:1.05rem">—</div><div class="sub" id="nano_sub"></div></div>
 <div class="card"><div class="label">Anomaly (ML)</div><div class="val" id="anomaly" style="color:#c478ff">—</div><div class="sub" id="anomaly_sub">HalfSpaceTrees</div></div>
</div>

<div class="grid row2" style="margin-top:.75rem">
 <div class="card chart-card">
  <div class="label">Stress index — timeline</div>
  <div class="chartbox tall"><canvas id="ch_stress"></canvas></div>
 </div>
 <div class="card chart-card">
  <div class="label">Five channels (z-scores)</div>
  <div class="chartbox tall"><canvas id="ch_channels"></canvas></div>
 </div>
</div>

<div class="grid row3" style="margin-top:.75rem">
 <div class="card chart-card">
  <div class="label">Distance (mm)  +  IMU vibration</div>
  <div class="chartbox"><canvas id="ch_motion"></canvas></div>
 </div>
 <div class="card chart-card">
  <div class="label">Respiration rate (bpm)</div>
  <div class="chartbox"><canvas id="ch_resp"></canvas></div>
 </div>
 <div class="card chart-card">
  <div class="label">Voice — RMS &amp; voiced ratio</div>
  <div class="chartbox"><canvas id="ch_voice"></canvas></div>
 </div>
</div>

<div class="grid row3" style="margin-top:.75rem">
 <div class="card chart-card">
  <div class="label">Temperature (°C) + humidity (%)</div>
  <div class="chartbox"><canvas id="ch_thermo"></canvas></div>
 </div>
 <div class="card chart-card">
  <div class="label">Flare risk over time</div>
  <div class="chartbox"><canvas id="ch_flare"></canvas></div>
 </div>
 <div class="card chart-card">
  <div class="label">Consensus over time</div>
  <div class="chartbox"><canvas id="ch_consensus"></canvas></div>
 </div>
 <div class="card chart-card">
  <div class="label">Anomaly score (HalfSpaceTrees)</div>
  <div class="chartbox"><canvas id="ch_anomaly"></canvas></div>
 </div>
</div>

<div class="grid row2" style="margin-top:.75rem">
 <div class="card">
  <div class="label">Channel SNR (live) — Fix B</div>
  <div class="bars row-snr" id="snr_bars"></div>
  <div class="sub">A channel below 0.7 = quiet/no info → automatically downweighted in fusion.</div>
 </div>
 <div class="card">
  <div class="label">Live z-scores (19 features) — Fix A masks missing</div>
  <div class="heat" id="heat"></div>
 </div>
</div>

<div class="grid row3" style="margin-top:.75rem">
 <div class="card">
  <div class="label">Latest stress raw</div>
  <div id="latest_extras" style="font-size:.78rem;line-height:1.55"></div>
 </div>
 <div class="card">
  <div class="label">MCU sensor health (live)</div>
  <div class="health-list" id="mcu_health">loading…</div>
 </div>
 <div class="card">
  <div class="label">Events (last 24h)</div>
  <div class="events" id="events"></div>
 </div>
</div>

</div>
<script>
const STATE_COLORS = {Calm:'#6fdca0', Elevated:'#ffc771', High:'#ff8585', '—':'#7a7e88'};
let RANGE = 300;

function mkChart(canvasId, datasets, opts={}) {
  try {
    return new Chart(document.getElementById(canvasId), {
      type:'line',
      data:{datasets},
      options:{
        animation:false, responsive:true, maintainAspectRatio:false,
        parsing:false, normalized:true,
        plugins:{legend:{display:opts.legend!==false, labels:{color:'#9ca0a8', boxWidth:10, font:{size:10}}}, tooltip:{enabled:false}},
        elements:{point:{radius:0}, line:{borderWidth:1.4, tension:0.18}},
        scales:{
          x:{type:'time', time:{unit: RANGE<=900?'minute':'hour'}, ticks:{color:'#5d6068', font:{size:10}}, grid:{color:'#22262e'}},
          y:{ticks:{color:'#5d6068', font:{size:10}}, grid:{color:'#22262e'}, suggestedMin:opts.min, suggestedMax:opts.max}
        }
      }
    });
  } catch (e) {
    // If Chart.js fails (CDN blocked, adapter missing, etc.) keep the rest of
    // the page working — status panels + heatmap + events use plain DOM.
    console.warn('Chart init failed for', canvasId, e);
    return {data:{datasets}, update:()=>{}, options:{scales:{x:{time:{}}}}};
  }
}

const charts = {
  stress: mkChart('ch_stress', [
    {label:'S', data:[], borderColor:'#e0b656', backgroundColor:'#e0b65622', fill:'origin'},
  ], {min:0, max:100, legend:false}),
  channels: mkChart('ch_channels', [
    {label:'voice', data:[], borderColor:'#ff8585'},
    {label:'respiration', data:[], borderColor:'#6fdca0'},
    {label:'motion', data:[], borderColor:'#ffc771'},
    {label:'posture', data:[], borderColor:'#4a90e2'},
    {label:'behavior', data:[], borderColor:'#c478ff'},
  ], {min:-3, max:3}),
  motion: mkChart('ch_motion', [
    {label:'dist_mean (mm)', data:[], borderColor:'#4a90e2', yAxisID:'y'},
    {label:'vib×100', data:[], borderColor:'#ffc771', yAxisID:'y'},
  ]),
  resp: mkChart('ch_resp', [
    {label:'bpm', data:[], borderColor:'#6fdca0'},
  ], {min:0, max:35, legend:false}),
  voice: mkChart('ch_voice', [
    {label:'rms', data:[], borderColor:'#ff8585'},
    {label:'voiced×500', data:[], borderColor:'#c478ff'},
  ]),
  thermo: mkChart('ch_thermo', [
    {label:'temp °C', data:[], borderColor:'#ffc771'},
    {label:'hum %', data:[], borderColor:'#4a90e2'},
  ]),
  flare: mkChart('ch_flare', [
    {label:'flare', data:[], borderColor:'#c478ff', backgroundColor:'#c478ff22', fill:'origin'},
  ], {min:0, max:100, legend:false}),
  consensus: mkChart('ch_consensus', [
    {label:'consensus', data:[], borderColor:'#6fdca0'},
  ], {min:0, max:1, legend:false}),
  anomaly: mkChart('ch_anomaly', [
    {label:'anomaly', data:[], borderColor:'#c478ff', backgroundColor:'#c478ff22', fill:'origin'},
  ], {min:0, max:1, legend:false}),
};

function setData(c, datasets) {
  datasets.forEach((ds, i) => { c.data.datasets[i].data = ds; });
  c.options.scales.x.time.unit = RANGE <= 900 ? 'minute' : 'hour';
  c.update('none');
}

function pairs(t, v, scale=1) {
  const out = [];
  for (let i=0;i<t.length;i++) out.push({x: t[i]*1000, y: (v[i]||0)*scale});
  return out;
}

async function tick() {
  try {
    const [latest, series, raws, events] = await Promise.all([
      fetch('/api/latest').then(r=>r.json()),
      fetch('/api/series?s='+RANGE).then(r=>r.json()),
      fetch('/api/raw?s='+RANGE).then(r=>r.json()),
      fetch('/api/events').then(r=>r.json()),
    ]);
    // Anomaly score in top bar (purple = "ML detected anomaly")
    if (latest && latest.anomaly_score != null) {
      const a = Number(latest.anomaly_score) || 0;
      document.getElementById('anomaly').textContent = a.toFixed(2);
      // Color shift: green<0.3, amber<0.7, red>=0.7
      const aColor = a >= 0.7 ? '#ff8585' : (a >= 0.3 ? '#ffc771' : '#6fdca0');
      document.getElementById('anomaly').style.color = aColor;
      document.getElementById('anomaly_sub').textContent =
        latest.drift ? 'DRIFT detected ⚡' : 'HalfSpaceTrees';
    }
    if (latest && latest.stress != null) {
      document.getElementById('stress').textContent = latest.stress.toFixed(0);
      document.getElementById('stress').style.color = STATE_COLORS[latest.state] || '#e0b656';
      const stateEl = document.getElementById('state');
      stateEl.textContent = latest.state || '—';
      stateEl.style.background = STATE_COLORS[latest.state] || '#7a7e88';
      document.getElementById('consensus').textContent = (latest.consensus||0).toFixed(2);
      document.getElementById('flare').textContent = (latest.flare||0).toFixed(0);
      document.getElementById('flare_sub').textContent = 'meal '+(latest.hours_since_meal||0).toFixed(1)+'h ago';
      const rich = latest._rich || {};
      const nano = rich.nano || {};
      const nonzero_nano = (nano.rms || nano.voiced_ratio);
      document.getElementById('nano').textContent = nonzero_nano ? '🎤 active' : '⏸ idle';
      document.getElementById('nano_sub').textContent = nonzero_nano ?
        `rms=${nano.rms} voiced=${nano.voiced_ratio}` : '—';
      // SNR bars
      const snr = rich.snr || {};
      const snrEl = document.getElementById('snr_bars');
      snrEl.innerHTML = ['voice','respiration','motion','posture','behavior'].map(ch => {
        const v = snr[ch] || 1.0;
        const pct = Math.min(100, (v/1.5)*100);
        const neg = v < 0.7 ? 'fillneg' : '';
        return `<div class="bar"><div class="name">${ch}</div>
                <div class="track"><div class="fill ${neg}" style="width:${pct.toFixed(0)}%"></div></div>
                <div class="v">${v.toFixed(2)}</div></div>`;
      }).join('');
      // Z-score heatmap
      const z = rich.raw_z || {}, mask = rich.mask || {};
      const heatEl = document.getElementById('heat');
      const keys = ['rms','zcr','voiced_ratio','peak','rms_var','hf_ratio','crest','env_mod',
                    'resp_rate','resp_irreg','vib','taps','jerk','nano_vib','dist_mean','dist_var',
                    'micro_move','prox_var','humidity_var'];
      heatEl.innerHTML = keys.map(k => {
        const v = z[k] == null ? 0 : z[k];
        const m = mask[k];
        const intensity = Math.min(1, Math.abs(v)/3);
        const color = v>=0 ? `rgba(255,133,133,${intensity*0.5+0.1})` : `rgba(74,144,226,${intensity*0.5+0.1})`;
        const cls = m === 0 ? 'hcell missing' : 'hcell';
        const style = m === 0 ? '' : `style="background:${color}"`;
        return `<div class="${cls}" ${style}><div class="hk">${k}</div><div class="hv">${m===0?'—':v.toFixed(1)}</div></div>`;
      }).join('');
      // Latest extras
      const frame = rich.frame || {};
      document.getElementById('latest_extras').innerHTML = `
        <div>Distance: <b>${(frame.dist_mean||0).toFixed(0)} mm</b>${frame.dist_mean===0?' <span style="color:#ff8585">(no target)</span>':''}</div>
        <div>Motion (vib): <b>${(frame.vib||0).toFixed(4)}</b>  Taps: <b>${frame.taps||0}</b>  Jerk: <b>${(frame.jerk||0).toFixed(4)}</b></div>
        <div>Resp rate: <b>${(frame.resp_rate||0).toFixed(1)} bpm</b>  Zone: <b>${["Hold","Calm","Active","Elevated","Heavy"][frame.resp_zone||1]}</b>  Irregularity: <b>${(frame.resp_irreg||0).toFixed(2)}</b></div>
        <div>Ambient: <b>${(frame.temp||0).toFixed(1)}°C, ${(frame.hum||0).toFixed(0)}% hum</b></div>
        <div>Presence: <b>${frame.presence===1?'yes':'no'}</b></div>
        <div style="margin-top:.3rem;opacity:.7">Nano BLE — rms=<b>${(nano.rms||0).toFixed(1)}</b> zcr=<b>${(nano.zcr||0).toFixed(3)}</b> hf=<b>${(nano.hf_ratio||0).toFixed(3)}</b></div>
      `;
    }
    // Time-series
    setData(charts.stress, [pairs(series.t, series.stress)]);
    setData(charts.channels, [
      pairs(series.t, series.channels.voice),
      pairs(series.t, series.channels.respiration),
      pairs(series.t, series.channels.motion),
      pairs(series.t, series.channels.posture),
      pairs(series.t, series.channels.behavior),
    ]);
    setData(charts.motion, [pairs(raws.t, raws.dist_mean), pairs(raws.t, raws.vib, 100)]);
    setData(charts.resp, [pairs(raws.t, raws.resp_rate)]);
    setData(charts.voice, [pairs(raws.t, raws.rms), pairs(raws.t, raws.voiced_ratio, 500)]);
    setData(charts.thermo, [pairs(raws.t, raws.temp), pairs(raws.t, raws.hum)]);
    setData(charts.flare, [pairs(series.t, series.flare)]);
    setData(charts.consensus, [pairs(series.t, series.consensus)]);
    setData(charts.anomaly, [pairs(series.t, series.anomaly || [])]);
    // Events
    const evEl = document.getElementById('events');
    evEl.innerHTML = events.length ? events.map(e => {
      const t = new Date(e.t*1000);
      const hh = t.getHours().toString().padStart(2,'0');
      const mm = t.getMinutes().toString().padStart(2,'0');
      const cls = {meal:'meal', high_entered:'episode', flare_nudge:'nudge'}[e.type] || 'evt';
      const lbl = {meal:'MEAL', high_entered:'HIGH', flare_nudge:'NUDGE'}[e.type] || (e.type||'').toUpperCase();
      return `<div class="e"><span class="t">${hh}:${mm}</span><span class="type ${cls}">${lbl}</span><span class="meta">${e.meta||''}</span></div>`;
    }).join('') : '<div class="sub">No events today.</div>';
  } catch(e) {
    console.warn('tick failed', e);
  }
}

document.getElementById('range').addEventListener('click', e => {
  if (e.target.tagName !== 'BUTTON') return;
  document.querySelectorAll('#range button').forEach(b => b.classList.remove('active'));
  e.target.classList.add('active');
  RANGE = parseInt(e.target.dataset.s);
  tick();
});

tick();
setInterval(tick, 3000);

// MCU health probe runs slower (each call = docker exec ~30-50ms)
// Refresh every 15s — sensor init flags don't change often
async function healthTick() {
  try {
    const h = await fetch('/api/health').then(r=>r.json());
    const el = document.getElementById('mcu_health');
    if (!el) return;
    if (h.error) {
      el.innerHTML = `<div class="row"><span class="k">error</span><span class="v bad">${h.error}</span></div>`;
      return;
    }
    // Parse init=distance=1,movement=1,...  →  per-sensor rows
    const initParts = (h.init || '').split(',').map(p => p.split('='));
    const initRows = initParts.map(([k,v]) => {
      const ok = v === '1';
      return `<div class="row"><span class="k">${k}</span><span class="v ${ok?'ok':'bad'}">${ok?'✅ init':'❌ fail'}</span></div>`;
    }).join('');
    // Parse health string
    const health = h.health || '';
    const m_dwd  = health.match(/dist_wd=(\d+)/);
    const m_iwd  = health.match(/imu_wd=(\d+)/);
    const m_sd   = health.match(/since_dist=(\d+)ms/);
    const m_si   = health.match(/since_imu_nz=(\d+)ms/);
    const dwd = m_dwd ? Number(m_dwd[1]) : 0;
    const iwd = m_iwd ? Number(m_iwd[1]) : 0;
    const sd  = m_sd  ? Number(m_sd[1])  : 0;
    const si  = m_si  ? Number(m_si[1])  : 0;
    const stale = (sd > 3000 || si > 3000);
    const wdRows = `
      <div class="row"><span class="k">dist_wd</span><span class="v ${dwd>20?'warn':''}">${dwd}</span></div>
      <div class="row"><span class="k">imu_wd</span><span class="v ${iwd>20?'warn':''}">${iwd}</span></div>
      <div class="row"><span class="k">since_dist</span><span class="v ${stale?'bad':'ok'}">${sd}ms</span></div>
      <div class="row"><span class="k">since_imu</span><span class="v ${si>3000?'bad':'ok'}">${si}ms</span></div>
      <div class="row"><span class="k">I2C dev</span><span class="v">${(h.i2c||'').split(',').length} on bus</span></div>
    `;
    el.innerHTML = initRows + wdRows;
  } catch (e) {
    const el = document.getElementById('mcu_health');
    if (el) el.innerHTML = `<div class="row"><span class="k">error</span><span class="v bad">${e.message}</span></div>`;
  }
}
healthTick();
setInterval(healthTick, 15000);
</script>
</body></html>"""


# --------------------------------------------------------------------------- #
# Server
# --------------------------------------------------------------------------- #
class Handler(BaseHTTPRequestHandler):
    def _send_json(self, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _send_html(self, html):
        body = html.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        try:
            if u.path == "/":
                self._send_html(HTML)
            elif u.path == "/api/latest":
                self._send_json(fetch_latest() or {})
            elif u.path == "/api/series":
                qs = parse_qs(u.query)
                s = int((qs.get("s") or ["300"])[0])
                self._send_json(fetch_series(min(max(s, 30), 6 * 3600)))
            elif u.path == "/api/raw":
                qs = parse_qs(u.query)
                s = int((qs.get("s") or ["300"])[0])
                self._send_json(fetch_raw_series(min(max(s, 30), 6 * 3600)))
            elif u.path == "/api/events":
                self._send_json(fetch_events())
            elif u.path == "/api/health":
                self._send_json(fetch_health())
            elif u.path == "/api/episodes":
                qs = parse_qs(u.query)
                d = int((qs.get("days") or ["14"])[0])
                self._send_json(fetch_flare_episodes(min(max(d, 1), 365)))
            elif u.path == "/api/breathing-sessions":
                qs = parse_qs(u.query)
                d = int((qs.get("days") or ["14"])[0])
                self._send_json(fetch_breathing_sessions(min(max(d, 1), 365)))
            elif u.path == "/api/notes":
                qs = parse_qs(u.query)
                d = int((qs.get("days") or ["90"])[0])
                self._send_json(fetch_notes(min(max(d, 1), 365)))
            elif u.path == "/api/daily":
                qs = parse_qs(u.query)
                d = int((qs.get("days") or ["90"])[0])
                self._send_json(fetch_daily_summary(min(max(d, 1), 365)))
            else:
                self.send_response(404); self.end_headers()
                self.wfile.write(b"not found")
        except Exception as e:
            err = f"<pre>dashboard error: {e}</pre>".encode("utf-8")
            self.send_response(500); self.end_headers(); self.wfile.write(err)

    def do_POST(self):
        """Dashboard → brain channel. Right now only meal logging uses this."""
        u = urlparse(self.path)
        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b""
            try:
                payload = json.loads(raw.decode("utf-8")) if raw else {}
            except Exception:
                payload = {}

            if u.path == "/api/meal":
                size = payload.get("size", "")
                source = payload.get("source") or "dashboard"
                ok, info = log_meal(size, source=source)
                if ok:
                    self._send_json({"ok": True, "size": info, "queued_at": time.time()})
                else:
                    body = json.dumps({"ok": False, "error": info}).encode("utf-8")
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.end_headers()
                    self.wfile.write(body)
            elif u.path == "/api/notes":
                text = payload.get("text", "")
                type_ = payload.get("type") or "symptom"
                severity = payload.get("severity")
                ok, info = log_note(text, type_=type_, severity=severity)
                self._send_json({"ok": ok, "info": info, "ts": time.time()})
            elif u.path == "/api/breathing-session":
                ok = log_breathing_session(
                    started_at=float(payload.get("started_at") or time.time() - 60),
                    ended_at=float(payload.get("ended_at") or time.time()),
                    completed=bool(payload.get("completed", True)),
                    stress_before=payload.get("stress_before"),
                    stress_after=payload.get("stress_after"),
                    source=payload.get("source") or "dashboard"
                )
                self._send_json({"ok": ok})
            else:
                self.send_response(404); self.end_headers()
                self.wfile.write(b"not found")
        except Exception as e:
            err = f"<pre>dashboard POST error: {e}</pre>".encode("utf-8")
            self.send_response(500); self.end_headers(); self.wfile.write(err)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    print(f"Dashboard on http://0.0.0.0:{PORT}  (DB: {DB_PATH})")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
