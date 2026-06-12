"""db_maintenance.py — nightly rollup + retention for stress_log.db.

Designed to be run by a systemd timer at 03:00 every day. Idempotent — safe
to run multiple times the same day (uses INSERT OR REPLACE keyed by date).

What it does, in order:
  1. Aggregate yesterday's rows from `log` into one `daily_summary` row.
  2. Roll up `log` entries older than HIGH_RES_DAYS into 5-minute buckets
     (`log_5min`), then DELETE those rows from `log`.
  3. Purge `frames` rows older than FRAMES_KEEP_HOURS (heavy JSON, doctor
     doesn't need raw frame replay after a day).
  4. Purge `log_5min` rows older than MID_RES_DAYS (~3 months covers a full
     gastritis recovery cycle + buffer).
  5. Purge `events` rows older than EVENT_KEEP_DAYS.
  6. Compute a `discipline_score` for yesterday and write it back into the
     same daily_summary row (Phase D).
  7. VACUUM to reclaim disk if we deleted much.

Tuning:
  - HIGH_RES_DAYS=14   → recent 2 weeks of 1-sec rows kept verbatim
  - MID_RES_DAYS=90    → ~3 months of 5-min rows (covers 2-month discipline)
  - FRAMES_KEEP_HOURS=24
  - EVENT_KEEP_DAYS=90 → matches MID_RES_DAYS so charts align cleanly
"""
from __future__ import annotations

import argparse
import datetime as dt
import math
import sqlite3
import sys
import time
from pathlib import Path

DB_PATH = Path(__file__).with_name("stress_log.db")

HIGH_RES_DAYS    = 14
MID_RES_DAYS     = 90
FRAMES_KEEP_HOURS = 24
EVENT_KEEP_DAYS  = 90

CALM_CUT, HIGH_CUT = 35.0, 70.0


# --------------------------------------------------------------------------- #
def open_db():
    if not DB_PATH.exists():
        print(f"[maint] DB not found: {DB_PATH}"); sys.exit(0)
    con = sqlite3.connect(DB_PATH, timeout=10.0)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA busy_timeout=8000")
    return con


def day_bounds(day: dt.date):
    """Return (start_ts, end_ts) for `day` in local time, as unix seconds."""
    start = dt.datetime.combine(day, dt.time.min).timestamp()
    end   = dt.datetime.combine(day, dt.time.max).timestamp()
    return start, end


# --------------------------------------------------------------------------- #
def aggregate_day(con, day: dt.date):
    """Compute one daily_summary row for `day`."""
    start, end = day_bounds(day)
    rows = con.execute(
        "SELECT stress, flare, state FROM log WHERE ts >= ? AND ts <= ?",
        (start, end)
    ).fetchall()
    if not rows:
        print(f"[maint] no log rows for {day} — skipping aggregate")
        return False

    n = len(rows)
    calm = sum(1 for r in rows if r[0] < CALM_CUT)
    high = sum(1 for r in rows if r[0] >= HIGH_CUT)
    elev = n - calm - high
    avg_stress = sum(r[0] for r in rows) / n
    peak_stress = max(r[0] for r in rows)
    avg_flare = sum(r[1] for r in rows) / n
    max_flare = max(r[1] for r in rows)

    # peak hour
    hour_sum = {}
    for r in rows:
        # The row doesn't carry ts directly here; pull a second pass with ts.
        pass
    # Need ts for the hour. Re-query lightweight version.
    ts_rows = con.execute(
        "SELECT ts, stress FROM log WHERE ts >= ? AND ts <= ?",
        (start, end)
    ).fetchall()
    hour_sum = {}
    for ts, s in ts_rows:
        h = dt.datetime.fromtimestamp(ts).hour
        hour_sum.setdefault(h, [0.0, 0])
        hour_sum[h][0] += s
        hour_sum[h][1] += 1
    if hour_sum:
        peak_hour = max(hour_sum.items(), key=lambda kv: kv[1][0] / kv[1][1])[0]
    else:
        peak_hour = None

    # meal count + regularity (std-dev of inter-meal gaps; lower = more regular)
    meal_ts = [r[0] for r in con.execute(
        "SELECT ts FROM events WHERE type='meal' AND ts >= ? AND ts <= ? ORDER BY ts ASC",
        (start, end)
    ).fetchall()]
    meals_count = len(meal_ts)
    if len(meal_ts) >= 2:
        gaps = [(meal_ts[i+1] - meal_ts[i]) / 3600.0 for i in range(len(meal_ts) - 1)]
        mean_gap = sum(gaps) / len(gaps)
        var = sum((g - mean_gap) ** 2 for g in gaps) / len(gaps)
        sd = math.sqrt(var)
        # regularity: 1.0 = perfectly regular (sd=0), → 0 as sd grows (cap at 4h sd)
        meal_regularity = max(0.0, 1.0 - min(1.0, sd / 4.0))
    else:
        meal_regularity = 0.0

    breathing_sessions = con.execute(
        "SELECT COUNT(*) FROM breathing_session WHERE started_at >= ? AND started_at <= ?",
        (start, end)
    ).fetchone()[0]

    flare_eps = con.execute(
        "SELECT COUNT(*), COALESCE(SUM(duration_min), 0) FROM flare_episode "
        "WHERE started_at >= ? AND started_at <= ?",
        (start, end)
    ).fetchone()
    flare_episodes = flare_eps[0]
    flare_minutes_total = flare_eps[1]

    # Composite discipline score (Phase D, computed here):
    #   - meal_regularity      → 40 pts
    #   - 3+ meals per day     → 20 pts (else proportional)
    #   - ≥1 breathing session  → 20 pts
    #   - <30 flare minutes    → 20 pts (else 0)
    meal_pts   = 40.0 * meal_regularity
    count_pts  = 20.0 * min(1.0, meals_count / 3.0)
    breath_pts = 20.0 if breathing_sessions >= 1 else 0.0
    flare_pts  = 20.0 if flare_minutes_total < 30 else max(0.0, 20.0 - (flare_minutes_total - 30) / 2)
    discipline_score = round(meal_pts + count_pts + breath_pts + flare_pts, 1)

    con.execute(
        "INSERT OR REPLACE INTO daily_summary("
        "date, calm_pct, elev_pct, high_pct, avg_stress, peak_stress, peak_hour, "
        "avg_flare, max_flare, meals_count, meal_regularity, breathing_sessions, "
        "flare_episodes, flare_minutes_total, discipline_score) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (day.isoformat(),
         round(calm / n * 100, 1), round(elev / n * 100, 1), round(high / n * 100, 1),
         round(avg_stress, 1), round(peak_stress, 1), peak_hour,
         round(avg_flare, 1), round(max_flare, 1),
         meals_count, round(meal_regularity, 2), breathing_sessions,
         flare_episodes, round(flare_minutes_total, 1), discipline_score)
    )
    con.commit()
    print(f"[maint] aggregated {day}: calm={calm}/{n} meals={meals_count} "
          f"flare_ep={flare_episodes} discipline={discipline_score}")
    return True


# --------------------------------------------------------------------------- #
def rollup_old_log(con):
    """Move log rows older than HIGH_RES_DAYS into log_5min, then delete them."""
    cutoff = time.time() - HIGH_RES_DAYS * 86400
    count = con.execute("SELECT COUNT(*) FROM log WHERE ts < ?", (cutoff,)).fetchone()[0]
    if count == 0:
        print(f"[maint] no log rows older than {HIGH_RES_DAYS}d — nothing to roll up")
        return

    # Bucket by floor(ts / 300) * 300 = 5-min boundary
    rows = con.execute(
        "SELECT CAST(ts / 300 AS INTEGER) * 300 AS bucket, "
        "AVG(stress), MAX(stress), AVG(flare), MAX(flare), state, COUNT(*) "
        "FROM log WHERE ts < ? "
        "GROUP BY bucket, state",   # state is a string label; keep majority via the GROUP
        (cutoff,)
    ).fetchall()

    # Multiple states per bucket can produce >1 row — collapse to the bucket
    # with the most samples per bucket key.
    by_bucket = {}
    for b, avs, mxs, avf, mxf, st, n in rows:
        prev = by_bucket.get(b)
        if (prev is None) or (n > prev[5]):
            by_bucket[b] = (avs, mxs, avf, mxf, st, n)

    for b, (avs, mxs, avf, mxf, st, n) in by_bucket.items():
        con.execute(
            "INSERT OR REPLACE INTO log_5min(ts, avg_stress, max_stress, avg_flare, max_flare, state, samples) "
            "VALUES (?,?,?,?,?,?,?)",
            (int(b), round(avs, 1), round(mxs, 1), round(avf, 1), round(mxf, 1), st, n)
        )
    con.execute("DELETE FROM log WHERE ts < ?", (cutoff,))
    con.commit()
    print(f"[maint] rolled up {count} log rows → {len(by_bucket)} 5-min buckets, deleted source")


# --------------------------------------------------------------------------- #
def purge(con):
    now = time.time()
    deletes = [
        ("frames",   now - FRAMES_KEEP_HOURS * 3600, "ts"),
        ("log_5min", now - MID_RES_DAYS * 86400,     "ts"),
        ("events",   now - EVENT_KEEP_DAYS * 86400,  "ts"),
        # flare_episode + breathing_session + user_note: kept full window;
        # they're tiny and useful for doctor history. Add purges later if needed.
    ]
    for table, cutoff, col in deletes:
        try:
            n = con.execute(f"SELECT COUNT(*) FROM {table} WHERE {col} < ?", (cutoff,)).fetchone()[0]
            if n:
                con.execute(f"DELETE FROM {table} WHERE {col} < ?", (cutoff,))
                con.commit()
                print(f"[maint] purged {n} rows from {table}")
        except sqlite3.OperationalError as e:
            print(f"[maint] {table} purge skipped: {e}")


# --------------------------------------------------------------------------- #
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="YYYY-MM-DD to aggregate (default: yesterday)")
    ap.add_argument("--no-rollup", action="store_true")
    ap.add_argument("--no-purge", action="store_true")
    ap.add_argument("--vacuum", action="store_true", help="VACUUM at the end (slow)")
    args = ap.parse_args()

    con = open_db()
    target = dt.date.fromisoformat(args.date) if args.date else (dt.date.today() - dt.timedelta(days=1))
    print(f"[maint] running for {target}  (DB: {DB_PATH})")

    aggregate_day(con, target)
    if not args.no_rollup:
        rollup_old_log(con)
    if not args.no_purge:
        purge(con)
    if args.vacuum:
        print("[maint] VACUUM...")
        con.execute("VACUUM")
    con.close()
    print("[maint] done")


if __name__ == "__main__":
    main()
