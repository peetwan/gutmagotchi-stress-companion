"""
stress_model.py  —  Contactless, fully-unsupervised stress scoring engine.

No user input is needed for stress: the score is built purely from fused passive
signals.  Because there are no self-report labels, the engine is unsupervised:

  1. Personal robust baseline  -> each feature is normalised against THIS user's
     own recent normal (median / MAD).  No fixed thresholds, self-calibrating.
  2. Directional channel fusion -> features carry a known "stress direction" and
     are grouped into 5 contactless channels (voice, respiration, motion,
     posture, behavior), each collapsed to a sub-score.
  3. Cross-channel CONSENSUS boost -> when many independent channels agree the
     score is trusted and amplified; a lone spiking channel (likely an artifact)
     is damped.  This is what turns "many signals" into accuracy.
  4. Confidence gating -> channels with no valid signal (no voice, no breathing,
     user away) are dropped from the fusion so they neither add nor remove stress.

A separate GastritisRisk layer combines sustained stress with meal timing.  Meals
are logged by a single button tap that encodes meal SIZE (snack / light / full),
which sets how long until the stomach is empty again — the key flare trigger.
"""

from __future__ import annotations

from collections import deque
import math
import time

import numpy as np

# Online-ML layer (Option A — anomaly detection bolt-on).
# river is imported optionally so the engine still runs if the package isn't
# installed yet; in that case anomaly_score stays 0 and nothing else changes.
try:
    from river import anomaly, compose, drift, preprocessing
    HAVE_RIVER = True
except Exception:
    HAVE_RIVER = False


# --------------------------------------------------------------------------- #
# Feature configuration                                                       #
# --------------------------------------------------------------------------- #
# Each feature: (sign, channel, weight)
#   sign  = +1 if a higher value means MORE stress, -1 otherwise
#   weight= relative importance inside its channel
FEATURE_SPEC = {
    # ---- voice (Nano 33 PDM mic, on-device features, raw audio never leaves) --
    "rms":          (+1.0, "voice", 0.8),    # loudness / raised voice
    "zcr":          (+1.0, "voice", 0.9),    # zero-crossing ~ pitch / tension
    "voiced_ratio": (+1.0, "voice", 0.3),    # amount of speech
    "peak":         (+1.0, "voice", 0.5),    # loudness spikes
    "rms_var":      (+1.0, "voice", 1.0),    # unsteady / agitated voice
    "hf_ratio":     (+1.0, "voice", 1.0),    # high-freq energy ~ vocal tension
    "crest":        (+1.0, "voice", 0.5),    # peak/rms dynamics
    "env_mod":      (+1.0, "voice", 0.6),    # envelope modulation ~ speech rate
    # ---- respiration (Modulino Distance ToF -> chest micro-displacement) ------
    "resp_rate":    (+1.0, "respiration", 0.3),  # bpm — low weight (noisy, kept for display)
    "resp_zone":    (+1.0, "respiration", 1.0),  # Phase 9: discrete 0-4 zone (robust)
    "resp_irreg":   (+1.0, "respiration", 1.0),  # erratic breathing under stress
    # ---- motion (Modulino Movement on desk + Nano onboard IMU) ---------------
    "vib":          (+1.0, "motion", 1.0),   # desk vibration energy
    "taps":         (+1.0, "motion", 1.0),   # tapping events
    "jerk":         (+1.0, "motion", 0.8),   # sudden movements
    "nano_vib":     (+1.0, "motion", 0.7),   # second desk-vibration vantage
    # ---- posture / restlessness (Modulino Distance ToF) ----------------------
    "dist_mean":    (-0.6, "posture", 0.6),  # closer = leaning in / tense
    "dist_var":     (+1.0, "posture", 1.0),  # postural restlessness
    "micro_move":   (+0.8, "posture", 0.8),  # frequency of posture shifts
    # ---- behavior / autonomic proxies (Nano APDS + Modulino Thermo) ----------
    "prox_var":     (+1.0, "behavior", 1.0), # hand/face fidget near the Nano
    "humidity_var": (+0.6, "behavior", 0.6), # micro-humidity transient ~ sweat
}

# v1.20 (2026-05-28) — behavior channel DISABLED (weight 0).
# v1.22 (2026-05-28) — voice weight LOWERED 0.236 → 0.150 because desk-mounted
# mic catches ambient noise (HVAC, typing, doors, neighbour chat) that bleeds
# into the voice z-score even when user is genuinely calm. Lower channel
# weight means voice contributes less to the fused tension index — keeps
# voice information in the pipeline (still computed, still logged in z-score
# panel) but stops it from dominating the score on noisy ambient days.
# The 0.086 freed weight redistributed proportionally to respiration/motion/
# posture (those have clean direct-contact sensors).
#
# Rationale for behavior=0: see v1.20 note (audit found prox_var + humidity_var
# don't measure what they claim in current Nano placement).
CHANNEL_WEIGHTS = {
    "voice":       0.150,    # was 0.236 — desk mic noise-prone
    "respiration": 0.336,    # was 0.301 — chest oscillation, very reliable
    "motion":      0.300,    # was 0.269 — desk + body IMU
    "posture":     0.214,    # was 0.194 — distance, clean direct signal
    "behavior":    0.000,    # disabled per v1.20
}

# 2D — Per-channel EWMA time constants. Voice & motion respond fast (real
# physiological events change in <5 s); respiration & posture are slow
# (averaging matters). Behavior in the middle.
CHANNEL_EWMA_ALPHA = {
    "voice":       0.20,    # 5-s response
    "motion":      0.20,    # 5-s response
    "respiration": 0.03,    # 30-s response (matches breath physiology)
    "posture":     0.05,    # 20-s response
    "behavior":    0.10,    # 10-s response
}

# index = 100 * sigmoid(K * (fused_z - BIAS))
# Tier 1 sensitivity tweaks:
#   K 0.9 → 1.3   steeper response curve
#   BIAS 0.6 → 0.4 typical activity now reads as light Elevated (~40)
SQUASH_K = 1.3
SQUASH_BIAS = 0.4
EWMA_ALPHA = 0.12          # ~8 s smoothing at 1 Hz (was 0.05/30 s)

# consensus boost: reward many channels agreeing, damp lone spikes.
# CONSENSUS_RAMP makes the agreement contribution continuous: a channel
# contributes 0 at z=CONSENSUS_AGREE_Z and 1 at z=CONSENSUS_AGREE_Z+RAMP.
# Replacing the old binary count (which produced just 4 discrete consensus
# values for 5 active channels) with this ramp gives a smooth boost that
# tracks how strongly channels actually agree.
CONSENSUS_FLOOR = 0.75
CONSENSUS_AGREE_Z = 0.35
CONSENSUS_RAMP = 0.35

# 2A — Stress derivative: if S is rising fast, add a bonus to the
# instantaneous score so spikes are catchable instead of EWMA-smoothed away.
DERIV_WINDOW = 10          # ticks to compute slope over
DERIV_THRESH = 0.5         # ticks/sec slope before bonus kicks in
DERIV_MAX_BONUS = 18.0     # max points added by derivative

# Smart voice gate — voice features fire on loud speech regardless of
# whether the speaker is actually stressed (demo, presentation, phone
# call, naturally loud voice). True vocal arousal under stress rides on
# sympathetic activation, which also speeds up breathing. So when voice
# is elevated but respiration is not, treat it as "talking loudly"
# rather than "stressed talking" and damp the voice channel.
# Phase 3: lowered LEVEL 0.8→0.5 + stronger DAMP 0.5→0.35 — Phase 2 left
# voice still spiking during casual conversation; this catches it earlier.
VOICE_GATE_LEVEL = 0.5     # voice channel score above this triggers the check
VOICE_GATE_RESP_Z = 0.5    # if max resp z below this, voice is damped
VOICE_GATE_DAMP = 0.35     # multiplier applied to voice when gated

# Smart behavior gate (Phase 3) — mirrors voice gate. behavior fires from
# APDS prox_var when face/hand moves near the Nano — including during
# casual conversation (face moves while talking). Same logic: if behavior
# is elevated but respiration isn't, the user is gesturing/talking, not
# stressed. Without this, voice gate damps voice but behavior still pushes
# consensus → false-positive "Elevated" during normal chat.
BEHAVIOR_GATE_LEVEL = 0.4
BEHAVIOR_GATE_RESP_Z = 0.5
BEHAVIOR_GATE_DAMP = 0.5

# Hysteresis thresholds for the state machine.
# Wider exit hysteresis reduces state-machine jitter (was generating ~1
# transition every 43 s in 23 h of data; widening the gaps cuts that).
ENTER_ELEVATED, EXIT_ELEVATED = 55.0, 45.0
ENTER_HIGH,     EXIT_HIGH     = 65.0, 50.0

BASELINE_WINDOW = 1800     # 30 min of 1 Hz samples for the personal baseline
Z_CLIP = 3.0

# ---- gastritis: meal-size-aware empty-stomach model ----
MEAL_DIGEST_HOURS = {"snack": 2.0, "light": 3.5, "full": 5.0}
# fallback prior used until / unless a meal button is pressed: (hour, size)
EXPECTED_MEALS = [(8, "light"), (12, "full"), (19, "full")]


def _sigmoid(x):
    return 1.0 / (1.0 + math.exp(-x))


# --------------------------------------------------------------------------- #
# Robust per-feature baseline (median / MAD)                                  #
# --------------------------------------------------------------------------- #
# Fix A — Validity predicates: when is a sample "real" vs "missing"?
# A value of 0 from a sensor often means "no measurement" not "actual zero".
# We refuse to feed these into the baseline so they don't pollute the median
# (treating an absent target as calm-resting would distort the distribution).
def _valid(feat, v):
    if v is None or not math.isfinite(v):
        return False
    # Distance-derived features — 0 mm means "no target detected"
    if feat in ("dist_mean", "dist_var", "micro_move"):
        return v > 1.0
    # Respiration — restrict to physiologically plausible bpm so values
    # below the refractory cap or above stress hyperventilation don't
    # contaminate the baseline. 6 ≤ rate ≤ 30 covers everything from
    # paced breathing to panic. (resp_irreg paired with valid resp_rate.)
    if feat == "resp_rate":
        # Phase 3 update: widened to 6-35 bpm to accept panic-level
        # hyperventilation. MCU refractory cap was raised from 2.5s to 1.7s
        # (max 35 bpm), so the gate has to match. Lower bound 6 stays — that's
        # paced/meditative breathing. Anything above 35 is artifact.
        return 6.0 <= v <= 35.0
    if feat == "resp_irreg":
        return v > 0.0
    # Humidity variance — only valid once we have meaningful spread
    if feat == "humidity_var":
        return v > 0.0
    # Three features the MCU/Nano report but never actually derive on this
    # build (DEAD in 10-min audit). Masking them keeps their weight out of
    # the channel denominator so the live features carry full influence.
    # (dist_mean / dist_var are handled by the earlier 1 mm gate.)
    if feat in ("vib", "jerk", "nano_vib"):
        return abs(v) > 0.001
    return True


class RobustBaseline:
    """Rolling per-feature window yielding a robust, personal z-score."""

    def __init__(self, maxlen=BASELINE_WINDOW):
        self.buf = {k: deque(maxlen=maxlen) for k in FEATURE_SPEC}
        # Fix C — short rolling window per feature for variability tracking.
        # 30 samples ~ 30 s at 1 Hz: catches "currently more variable than baseline"
        # which is a known stress signature for voice/breath/motion.
        self.recent = {k: deque(maxlen=30) for k in FEATURE_SPEC}

    def update(self, feats, voiced=True):
        for k in FEATURE_SPEC:
            v = feats.get(k)
            if not _valid(k, v):
                continue
            # Voice features need active speech to be meaningful;
            # otherwise we'd treat silence as a low-stress voice reading.
            channel = FEATURE_SPEC[k][1]
            if channel == "voice" and not voiced:
                continue
            self.buf[k].append(float(v))
            self.recent[k].append(float(v))

    # Per-feature MAD floor — prevents pathological z-blowup when the baseline
    # is built during a too-static period (MAD ~ 0).  Each feature has a sane
    # minimum spread expressed in its own native units.  Tuned so a typical
    # signal change produces z ~ 1, a strong event z ~ 2-3.
    _MAD_FLOOR = {
        "rms": 5.0, "zcr": 0.005, "voiced_ratio": 0.05, "peak": 200.0,
        "rms_var": 1.0, "hf_ratio": 0.01, "crest": 0.5, "env_mod": 0.5,
        "resp_rate": 0.5, "resp_zone": 0.5, "resp_irreg": 0.02,
        "vib": 0.005, "taps": 0.5, "jerk": 0.005, "nano_vib": 0.005,
        "dist_mean": 20.0, "dist_var": 5.0, "micro_move": 0.2,
        "prox_var": 0.2, "humidity_var": 0.05,
    }

    def zscores(self, feats):
        """Return (z_dict, mask_dict). z = z-score per feature. mask = 1 if
        we had a valid measurement this tick, 0 if the sample was missing."""
        z = {}
        mask = {}
        for k in FEATURE_SPEC:
            b = self.buf[k]
            v = feats.get(k, 0.0)
            valid = _valid(k, v)
            mask[k] = 1 if valid else 0
            if not valid or len(b) < 100:
                # Either no measurement this tick, or baseline isn't ready.
                # Either way: z=0 contributes nothing to the channel.
                z[k] = 0.0
                continue
            arr = np.fromiter(b, dtype=float)
            med = float(np.median(arr))
            mad = float(np.median(np.abs(arr - med)))
            floor = self._MAD_FLOOR.get(k, 0.01)
            mad = max(mad, floor)
            scale = 1.4826 * mad + 1e-6
            z[k] = float(np.clip((v - med) / scale, -Z_CLIP, Z_CLIP))
        return z, mask

    def recent_std(self, feat):
        """Fix C — std-dev of the last 30 valid samples, used as a
        'variability is rising' bonus for stress channels."""
        r = self.recent[feat]
        if len(r) < 5:
            return 0.0
        return float(np.std(np.fromiter(r, dtype=float)))


# --------------------------------------------------------------------------- #
# Gastritis flare-risk (meal-size-aware empty-stomach model)                  #
# --------------------------------------------------------------------------- #
class GastritisRisk:
    """Sustained stress + an empty stomach + late nights -> flare risk (0..100).

    Meals are logged with a SIZE (snack/light/full) which sets how many hours
    until the stomach is empty.  Flare risk from the meal factor only starts
    rising once that digestion window has passed.
    """

    def __init__(self):
        self.stress_load = 0.0
        self.last_meal = time.time()
        self.digest = 4.0
        self.explicit = False           # has the user logged a real meal?
        self.last_log = 0.0
        self.day = time.localtime().tm_yday
        self._s_hist = deque(maxlen=300)

    def log_meal(self, size):
        self.last_meal = time.time()
        self.digest = MEAL_DIGEST_HOURS.get(size, 3.5)
        self.explicit = True
        self.last_log = time.time()

    def _maybe_reset_day(self):
        d = time.localtime().tm_yday
        if d != self.day:
            self.day = d
            self.stress_load = 0.0

    def update(self, stress_index, dt=1.0):
        self._maybe_reset_day()
        if stress_index > 50:
            self.stress_load += (stress_index - 50) / 50.0 * (dt / 60.0)
        self._s_hist.append(stress_index)

    def hours_since_meal(self):
        """Return (hours_since_meal, digest_hours), using a button log if recent,
        else falling back to the configured typical meal times."""
        h_btn = (time.time() - self.last_meal) / 3600.0
        if self.explicit and h_btn < 18.0:
            return h_btn, self.digest
        now = time.localtime()
        mins = now.tm_hour * 60 + now.tm_min
        past = [(hh * 60, s) for hh, s in EXPECTED_MEALS if hh * 60 <= mins]
        if past:
            mm, s = max(past)
            return (mins - mm) / 60.0, MEAL_DIGEST_HOURS[s]
        last_hh, s = EXPECTED_MEALS[-1]
        return (mins + (24 * 60 - last_hh * 60)) / 60.0, MEAL_DIGEST_HOURS[s]

    def _slope_norm(self):
        if len(self._s_hist) < 30:
            return 0.0
        a = np.fromiter(self._s_hist, dtype=float)
        x = np.arange(len(a))
        slope = float(np.polyfit(x, a, 1)[0])
        return float(np.clip(slope * 60.0 / 20.0, 0.0, 1.0))

    def risk(self):
        load = min(self.stress_load / 120.0, 1.0)       # 2 stress-hours -> 1.0
        h, digest = self.hours_since_meal()
        empty = max(0.0, h - digest)                     # hours past empty
        meal = float(np.clip(empty / 3.0, 0.0, 1.0))     # ramps over 3h once empty
        hour = time.localtime().tm_hour
        late = 1.0 if (hour >= 22 or hour < 4) else 0.0
        slope = self._slope_norm()
        r = 0.40 * load + 0.35 * meal + 0.15 * late + 0.10 * slope
        return float(np.clip(r * 100.0, 0.0, 100.0)), {
            "load": round(load, 2), "meal": round(meal, 2), "late": late,
            "slope": round(slope, 2), "hours_since_meal": round(h, 1),
            "digest_h": digest,
        }


# --------------------------------------------------------------------------- #
# Top-level model                                                             #
# --------------------------------------------------------------------------- #
class StressResult:
    __slots__ = ("index", "state", "channels", "consensus",
                 "flare_risk", "flare_detail", "episode",
                 "snr", "mask", "raw_z",
                 "anomaly_score", "drift_detected")

    def __init__(self, index, state, channels, consensus,
                 flare_risk, flare_detail, episode,
                 snr=None, mask=None, raw_z=None,
                 anomaly_score=0.0, drift_detected=False):
        self.index = index
        self.state = state
        self.channels = channels
        self.consensus = consensus
        self.flare_risk = flare_risk
        self.flare_detail = flare_detail
        self.episode = episode
        # New diagnostic fields (used by the dashboard for "why" panels)
        self.snr = snr or {}        # per-channel signal-to-noise ratio
        self.mask = mask or {}      # per-feature 1=valid this tick, 0=missing
        self.raw_z = raw_z or {}    # per-feature z-score
        # Online-ML layer outputs (0 unless river is installed).
        self.anomaly_score = anomaly_score
        self.drift_detected = drift_detected


# Map feature -> channel for SNR aggregation
_FEATURE_CHANNEL = {k: spec[1] for k, spec in FEATURE_SPEC.items()}


class StressModel:
    def __init__(self):
        self.baseline = RobustBaseline()
        self.gastritis = GastritisRisk()
        self.ewma = 37.0
        self.state = "Calm"
        self._high_since = None
        self._elev_since = None
        # Fix B — per-channel rolling history of sub-scores for SNR weighting.
        # 60s window: enough to tell "this channel has been talking" from "silent".
        self._channel_hist = {ch: deque(maxlen=60) for ch in CHANNEL_WEIGHTS}
        # 2D — per-channel EWMA state (each channel smooths on its own clock)
        self._channel_ewma = {ch: 0.0 for ch in CHANNEL_WEIGHTS}
        # 2A — stress derivative: track recent instantaneous scores
        self._inst_hist = deque(maxlen=DERIV_WINDOW)

        # Online-ML anomaly layer (Option A). Runs alongside the rule-based
        # engine — its score is reported but never overrides the state machine,
        # so the existing scoring you already trust stays in charge.
        # HalfSpaceTrees is an online cousin of Isolation Forest; ADWIN is a
        # drift detector that watches stress_index for distribution shifts.
        if HAVE_RIVER:
            self.anomaly_pipe = compose.Pipeline(
                preprocessing.MinMaxScaler(),
                anomaly.HalfSpaceTrees(
                    n_trees=15, height=8, window_size=300, seed=42),
            )
            self.adwin = drift.ADWIN(delta=0.002)
        else:
            self.anomaly_pipe = None
            self.adwin = None
        self.drift_count = 0

    # ---- per-channel sub-scores ----------------------------------------- #
    def _channel_scores(self, z, active_voice, mask):
        """Fuse features into channel sub-scores. Features with mask=0
        contribute nothing (their weight is also dropped from the denominator
        so other features in the same channel aren't diluted)."""
        num, den = {}, {}
        for k, (sign, ch, w) in FEATURE_SPEC.items():
            if mask.get(k, 1) == 0:
                continue                                # Fix A: skip missing
            num[ch] = num.get(ch, 0.0) + w * (sign * z[k])
            den[ch] = den.get(ch, 0.0) + w
        scores = {ch: num.get(ch, 0.0) / (den.get(ch, 0.0) + 1e-9)
                  for ch in CHANNEL_WEIGHTS}

        # Fix C — variability bonus per channel (currently-more-variable-than-
        # baseline = stress signature). Skip the first 30 ticks so warmup
        # noise doesn't fire the bonus. Cap at 0.4 per feature and guard NaN.
        first_buf_len = len(self.baseline.buf.get("rms", []))
        if first_buf_len >= 30:
            for k, (sign, ch, _w) in FEATURE_SPEC.items():
                if mask.get(k, 1) == 0:
                    continue
                recent_std = self.baseline.recent_std(k)
                floor = self.baseline._MAD_FLOOR.get(k, 0.01)
                if math.isfinite(recent_std) and recent_std > 2.0 * floor:
                    # Tier 1: bonus coefficient 0.05 → 0.08 (more sensitive to
                    # rising variability, which is a real stress signature).
                    bonus = min(0.5, max(0.0, (recent_std / floor - 2.0) * 0.08))
                    if math.isfinite(bonus):
                        scores[ch] = scores.get(ch, 0.0) + bonus

        if not active_voice:                  # silence shouldn't read as calm
            scores["voice"] *= 0.25
        else:
            # Smart voice gate (see VOICE_GATE_* constants above): loud
            # speech without faster breathing is more likely talking than
            # stress. Avoids the classic false-positive on demos/calls.
            v_score = scores.get("voice", 0.0)
            if math.isfinite(v_score) and v_score > VOICE_GATE_LEVEL:
                resp_z = max(z.get("resp_rate", 0.0),
                             z.get("resp_irreg", 0.0))
                if resp_z < VOICE_GATE_RESP_Z:
                    scores["voice"] = v_score * VOICE_GATE_DAMP

        # Smart behavior gate (Phase 3): same logic as voice gate.
        # behavior channel fires when prox_var picks up face/hand movement
        # near the Nano — including casual gesturing during conversation.
        # If behavior is elevated but respiration is calm, it's most likely
        # just talking, not stress. Apply only when the user is talking
        # (active_voice) since silent fidgeting could still be a stress
        # signature on its own.
        if active_voice:
            b_score = scores.get("behavior", 0.0)
            if math.isfinite(b_score) and b_score > BEHAVIOR_GATE_LEVEL:
                resp_z = max(z.get("resp_rate", 0.0),
                             z.get("resp_irreg", 0.0))
                if resp_z < BEHAVIOR_GATE_RESP_Z:
                    scores["behavior"] = b_score * BEHAVIOR_GATE_DAMP

        # Track history for SNR (coerce non-finite to 0 so it can't poison snr)
        for ch, s in scores.items():
            v = float(s) if math.isfinite(s) else 0.0
            self._channel_hist[ch].append(v)
            scores[ch] = v
        return scores

    def _channel_snr(self):
        """Fix B — rough SNR proxy per channel: how much has the channel been
        varying lately? A channel with std-dev > 0.3 is 'active' (carrying
        info); below 0.1 it's basically flat. Used to downweight silent
        channels and upweight noisy-but-real ones during fusion."""
        snr = {}
        for ch, hist in self._channel_hist.items():
            if len(hist) < 10:
                snr[ch] = 1.0
                continue
            arr = np.fromiter(hist, dtype=float)
            # Filter NaN/inf so std stays finite (defensive — channels should be
            # finite by construction, but guard against floating-point artifacts
            # propagating into the fusion math).
            arr = arr[np.isfinite(arr)]
            if len(arr) < 5:
                snr[ch] = 1.0
                continue
            s = float(np.std(arr))
            if not math.isfinite(s):
                snr[ch] = 1.0
                continue
            # Map std-dev to weight multiplier:
            #   0.0  -> 0.5  (flat, half weight)
            #   0.3  -> 1.0  (typical, full weight)
            #   1.0+ -> 1.5  (very active, 50% boost)
            snr[ch] = float(np.clip(0.5 + s * 1.7, 0.5, 1.5))
        return snr

    # ---- confidence-gated fusion with consensus boost ------------------- #
    def _fuse(self, channel_scores, feats, presence, snr):
        cw = dict(CHANNEL_WEIGHTS)
        if not presence:                      # no person -> these are just noise
            cw["respiration"] = cw["posture"] = cw["behavior"] = 0.0
        if feats.get("resp_rate", 0.0) <= 0.0:  # no valid breathing signal yet
            cw["respiration"] = 0.0

        # Fix B — multiply channel weights by their SNR factor. Coerce any
        # non-finite snr to 1.0 (neutral) so it can never poison fusion.
        def _safe_snr(c):
            v = snr.get(c, 1.0)
            return v if (v is not None and math.isfinite(v)) else 1.0
        cw = {c: w * _safe_snr(c) for c, w in cw.items()}

        # Also coerce any non-finite channel score to 0 (treat broken channels
        # as silent — they neither raise nor lower the final score).
        cs = {c: (v if (v is not None and math.isfinite(v)) else 0.0)
              for c, v in channel_scores.items()}

        active = [c for c in cw if cw[c] > 0.0]
        total = sum(cw[c] for c in active) or 1.0
        fused = sum(cw[c] * cs.get(c, 0.0) for c in active) / total
        if not math.isfinite(fused):
            fused = 0.0

        # Soft consensus: each channel contributes a ramp 0..1 between
        # CONSENSUS_AGREE_Z and CONSENSUS_AGREE_Z+CONSENSUS_RAMP. This
        # replaces a binary "agrees / doesn't" count (which clipped to a
        # handful of discrete consensus values) with a continuous measure.
        if active:
            contribs = []
            for c in active:
                s = cs.get(c, 0.0)
                ramp = (s - CONSENSUS_AGREE_Z) / CONSENSUS_RAMP
                contribs.append(max(0.0, min(1.0, ramp)))
            frac = sum(contribs) / len(active)
        else:
            frac = 0.0
        boost = CONSENSUS_FLOOR + (1.0 - CONSENSUS_FLOOR) * frac
        if fused > 0:
            fused *= boost
        return fused, frac

    # ---- state machine -------------------------------------------------- #
    def _step_state(self, s):
        st = self.state
        if st == "Calm" and s >= ENTER_ELEVATED:
            st = "Elevated"
        elif st == "Elevated":
            if s >= ENTER_HIGH:
                st = "High"
            elif s < EXIT_ELEVATED:
                st = "Calm"
        elif st == "High" and s < EXIT_HIGH:
            st = "Elevated"
        self.state = st
        return st

    def _episode(self, state):
        now = time.time()
        ep = False
        if state == "High":
            self._high_since = self._high_since or now
            if now - self._high_since >= 300:
                ep = True
        else:
            self._high_since = None
        if state in ("Elevated", "High"):
            self._elev_since = self._elev_since or now
            if now - self._elev_since >= 900:
                ep = True
        else:
            self._elev_since = None
        return ep

    # ---- main step ------------------------------------------------------ #
    def update(self, feats):
        presence = bool(feats.get("presence", 1))
        active_voice = feats.get("voiced_ratio", 0.0) > 0.15

        z, mask = self.baseline.zscores(feats)
        # Presence gate: only fold readings into the personal baseline when
        # someone is actually at the desk. Otherwise "no target" zeros and
        # ambient noise drift the median toward unrealistic values, which then
        # makes any real reading look like a huge z-score when the user returns.
        if presence:
            self.baseline.update(feats, voiced=active_voice)

        raw_channels = self._channel_scores(z, active_voice, mask)

        # 2D — Per-channel EWMA. Each channel has its own time constant so
        # fast-changing channels (voice/motion) react quickly while slow ones
        # (respiration/posture) average out noise.
        smoothed = {}
        for ch, raw in raw_channels.items():
            a = CHANNEL_EWMA_ALPHA.get(ch, 0.1)
            prev = self._channel_ewma.get(ch, 0.0)
            new = a * raw + (1 - a) * prev
            self._channel_ewma[ch] = new
            smoothed[ch] = new

        snr = self._channel_snr()
        fused, consensus = self._fuse(smoothed, feats, presence, snr)
        inst = 100.0 * _sigmoid(SQUASH_K * (fused - SQUASH_BIAS))

        # 2A — Stress derivative. If the instantaneous score has been rising
        # fast over the last DERIV_WINDOW ticks, add a bonus so ramping stress
        # is detected sooner than the main EWMA would.
        self._inst_hist.append(float(inst))
        if len(self._inst_hist) >= DERIV_WINDOW:
            slope = (self._inst_hist[-1] - self._inst_hist[0]) / DERIV_WINDOW
            if slope > DERIV_THRESH:
                bonus = min(DERIV_MAX_BONUS, (slope - DERIV_THRESH) * 8.0)
                inst = min(100.0, inst + bonus)

        if not presence:
            inst = min(self.ewma, 37.0)

        self.ewma = EWMA_ALPHA * inst + (1 - EWMA_ALPHA) * self.ewma
        s = float(np.clip(self.ewma, 0, 100))

        state = self._step_state(s)
        episode = self._episode(state)

        self.gastritis.update(s)
        flare, detail = self.gastritis.risk()

        # ---- Online-ML anomaly layer (Option A) ---------------------------- #
        # Feed the 5 channel sub-scores to HalfSpaceTrees and watch the
        # stress_index with ADWIN. Only learn/score when someone is actually
        # at the desk — empty-desk samples don't represent the user's "normal".
        anomaly_score = 0.0
        drift_detected = False
        if self.anomaly_pipe is not None and presence:
            try:
                av_feats = {ch: float(v) for ch, v in smoothed.items()
                            if math.isfinite(v)}
                if av_feats:
                    anomaly_score = float(
                        self.anomaly_pipe.score_one(av_feats))
                    self.anomaly_pipe.learn_one(av_feats)
                if self.adwin is not None:
                    self.adwin.update(float(s))
                    if self.adwin.drift_detected:
                        drift_detected = True
                        self.drift_count += 1
            except Exception:
                # Online layer never breaks the main pipeline.
                anomaly_score = 0.0

        return StressResult(
            index=round(s, 1), state=state,
            channels={k: round(v, 2) for k, v in smoothed.items()},
            consensus=round(consensus, 2),
            flare_risk=round(flare, 1), flare_detail=detail, episode=episode,
            snr={k: round(v, 2) for k, v in snr.items()},
            mask=mask,
            raw_z={k: round(v, 2) for k, v in z.items()},
            anomaly_score=round(anomaly_score, 4),
            drift_detected=drift_detected,
        )
