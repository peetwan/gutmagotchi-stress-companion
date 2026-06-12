// stress.js — bridge to the UNO Q Stress_Detector dashboard.
//
// Two jobs:
//   1. Proxy the Stress dashboard's JSON endpoints (/api/latest, /api/series,
//      /api/raw, /api/events) so the browser can fetch them same-origin from
//      this Express server, no CORS dance.
//   2. Poll /api/latest every few seconds and translate the real stress signals
//      into a /api/wellness POST so Mochi's mood mirrors the actual measured
//      stress (Calm → happy/content, Elevated → tense, High → overwhelmed; near
//      desk → slouch).
//
// Configurable via env:
//   STRESS_BASE_URL=http://<uno-q-ip>:8080   (default http://127.0.0.1:8080)
//   STRESS_POLL_MS=3000                       (default 3000)

const http = require('http');
const { applyWellness } = require('./state');
const { readState, writeState } = require('./persistence');

const STRESS_BASE_URL = process.env.STRESS_BASE_URL || 'http://127.0.0.1:8080';
// Brain writes new SQLite frames at ~1Hz. Polling at exactly 1Hz causes
// request overlap (when upstream is slow) so we run at 1.5Hz — close to
// real-time (~1.5-2s lag) without queueing up backlog at the dashboard.py.
// Override via STRESS_POLL_MS env if CPU pressure returns.
const STRESS_POLL_MS  = Number(process.env.STRESS_POLL_MS) || 1500;

// Lightweight stress link health (mirrored to /api/stress/link for the HUD)
const linkStatus = {
    base: STRESS_BASE_URL,
    online: false,
    lastOkAt: 0,
    lastError: null
};

function getLinkStatus() {
    return { ...linkStatus, linked: linkStatus.online && (Date.now() - linkStatus.lastOkAt < STRESS_POLL_MS * 3) };
}

// Tiny GET helper — Node 18+ has global fetch, but we keep this on `http` so the
// app also runs on the older Node that ships with some Debian images on Uno Q.
function fetchUpstream(pathWithQuery, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const url = new URL(pathWithQuery, STRESS_BASE_URL);
        const req = http.get(url, { timeout: timeoutMs }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    resolve({ status: res.statusCode, body });
                } else {
                    reject(new Error(`upstream ${res.statusCode || '???'}`));
                }
            });
        });
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.on('error', reject);
    });
}

// POST helper for the meal-log endpoint. Mirrors fetchUpstream but accepts a
// JSON body and pipes the upstream response back verbatim (so the front-end
// sees the brain's real ack — queued_at timestamp included).
function postUpstream(pathWithQuery, jsonBody, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const url = new URL(pathWithQuery, STRESS_BASE_URL);
        const body = Buffer.from(JSON.stringify(jsonBody || {}), 'utf8');
        const opts = {
            method: 'POST',
            hostname: url.hostname,
            port: url.port,
            path: url.pathname + (url.search || ''),
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': body.length
            },
            timeout: timeoutMs
        };
        const req = http.request(opts, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                resolve({ status: res.statusCode || 200, body: Buffer.concat(chunks).toString('utf8') });
            });
        });
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

async function fetchUpstreamJson(pathWithQuery, timeoutMs) {
    const { body } = await fetchUpstream(pathWithQuery, timeoutMs);
    try { return JSON.parse(body); } catch { return null; }
}

// Same as fetchUpstreamJson but populates the proxy cache so browser hits
// to /api/stress/* between server polls return from memory.
async function fetchUpstreamJsonCached(path, timeoutMs) {
    const { body, status } = await fetchUpstream(path, timeoutMs);
    // Mirror into _proxyCache so makeProxyHandler's TTL window hits it
    if (typeof _proxyCache !== 'undefined') {
        _proxyCache.set(path, { body, status, ts: Date.now() });
    }
    try { return JSON.parse(body); } catch { return null; }
}

// ─────────────────────────────────────────────────────────────────────────
// Motion pattern classifier — distinguishes leg-shake from typing
// ─────────────────────────────────────────────────────────────────────────
// Hypothesis (matches PDF section 2 + observation):
//   • Leg shake = sustained smooth oscillation transmitted through floor →
//     desk. High vib, very few taps, low jerk variance.
//   • Typing = bursty impacts. Moderate vib, many taps, high jerk peaks.
//   • Mouse click = single tap, low vib.
// Single-window samples are noisy, so we accumulate the last 8 polls
// (~24-32s at 3s cadence) and classify on aggregated stats.
const _MOTION_HISTORY = [];
const _MOTION_HISTORY_LEN = 8;
const _VIB_BASELINE  = 0.012;  // Modulino RMS at rest (lowered from 0.015 — subtle motion above baseline counts)
const _NANO_BASELINE = 0.018;  // Nano IMU RMS at rest (lowered from 0.020)

function _trackMotion(vib, taps, jerk, nanoVib) {
    _MOTION_HISTORY.push({
        vib: Number(vib) || 0,
        taps: Number(taps) || 0,
        jerk: Number(jerk) || 0,
        nanoVib: Number(nanoVib) || 0
    });
    while (_MOTION_HISTORY.length > _MOTION_HISTORY_LEN) _MOTION_HISTORY.shift();
}

function _fidgetPattern() {
    if (!_MOTION_HISTORY.length) return { score: 0, pattern: 'unknown' };
    const n = _MOTION_HISTORY.length;
    let sumVib = 0, sumTaps = 0, sumNano = 0, sumJerk = 0, jerkPeak = 0;
    for (const r of _MOTION_HISTORY) {
        sumVib += r.vib; sumTaps += r.taps; sumNano += r.nanoVib; sumJerk += r.jerk;
        if (r.jerk > jerkPeak) jerkPeak = r.jerk;
    }
    const avgVib  = sumVib  / n;
    const avgNano = sumNano / n;
    const totTaps = sumTaps;
    const tapDensity = totTaps / n;    // taps per sample window
    const jerkVariance = sumJerk / n;  // crude smoothness proxy

    // Baseline-subtracted active motion (so small leg-shake registers)
    const deskActive = Math.max(0, (avgVib  - _VIB_BASELINE)  * 1500);
    const bodyActive = Math.max(0, (avgNano - _NANO_BASELINE) * 2000);
    const tapImpact  = Math.min(40, totTaps * 4);  // capped — typing shouldn't dominate

    // Pattern classification — sustained smooth vs bursty
    // Thresholds lowered (movement <5, leg_shake ≥8 was 15) so subtle desk
    // wobble / light leg shake gets classified instead of falling through
    // to 'calm' or 'movement'.
    const motionMagnitude = Math.max(deskActive, bodyActive);
    let pattern;
    if (motionMagnitude < 5) {
        pattern = 'calm';
    } else if (tapDensity >= 1.2) {
        pattern = 'typing';                 // many impacts per window
    } else if (motionMagnitude >= 8 && tapDensity < 0.4 && jerkVariance < 0.015) {
        pattern = 'leg_shake';              // sustained, smooth, low-impact
    } else {
        pattern = 'movement';               // mixed / unclassified
    }

    // Score: leg-shake gets a sustain bonus (it's the harder pattern to catch
    // and a stronger tension proxy per PDF section 2 fidgeting research).
    const sustainBonus = pattern === 'leg_shake' ? 1.25 : 1.0;
    const score = Math.min(100, Math.round(
        (motionMagnitude + 0.3 * Math.min(deskActive, bodyActive) + tapImpact) * sustainBonus
    ));

    return { score, pattern, tapDensity: Math.round(tapDensity * 10) / 10 };
}

// Map a Stress_Detector `state` string + raw frame to MyoDesk-style wellness
// signals understood by state.js applyWellness().
function mapToWellness(latest) {
    if (!latest || typeof latest !== 'object') return null;

    const stressIdx = Number(latest.stress);
    if (!Number.isFinite(stressIdx)) return null;

    // state → stressLevel (0/1/2). Stress_Detector emits "Calm" / "Elevated" / "High".
    // Brain state string has hysteresis (enter Elevated at 55, exit at 45) so we
    // RESPECT IT FIRST — that's the source of truth users see in the Tension
    // Insights panel. Numeric fallback only applies when no string is provided.
    // This keeps Mochi mood aligned with the dashboard reading.
    const stateStr = String(latest.state || '').toLowerCase();
    let stressLevel = 0;
    if (stateStr.startsWith('high'))      stressLevel = 2;
    else if (stateStr.startsWith('elev')) stressLevel = 1;
    else if (stateStr.startsWith('calm')) stressLevel = 0;
    else if (stressIdx >= 70)             stressLevel = 2;
    else if (stressIdx >= 45)             stressLevel = 1;

    // Posture + breathing — both come from the same ModulinoDistance sensor
    // pointed at the user's chest. The brain decomposes the raw chest-distance
    // stream into two layers (per PDF section 3):
    //   • Posture proxy:  dist_mean → close/ok/far + rigidity from dist_var
    //   • Breathing proxy: resp_rate, resp_irreg, resp_zone
    const rich  = latest._rich || {};
    const frame = rich.frame || {};
    const dist  = Number(frame.dist_mean);

    // Relaxed threshold: 470mm (was 420mm) so even a small forward lean trips
    // it. Most users sit ~480-560mm from a chest-pointed ToF, so 470mm catches
    // micro-leans (reading screen, looking at something specific) and not just
    // dramatic "face close to screen" gestures.
    const postureClose = Number.isFinite(dist) && dist > 50 && dist < 470;
    const postureFar   = Number.isFinite(dist) && dist > 700;
    const postureState = !Number.isFinite(dist) ? 'unknown'
        : postureClose ? 'close'
        : postureFar   ? 'far'
        : 'ok';
    const postureDist  = Number.isFinite(dist) ? Math.round(dist) : null;

    // Breathing — from chest oscillation decoded by the brain.
    // resp_zone codes:  0=Hold  1=Calm  2=Active  3=Elevated  4=Heavy
    // (matches Stress_Arduino dashboard.py legend).
    const respRate  = Number(frame.resp_rate);
    const respIrreg = Number(frame.resp_irreg);
    const respZone  = Number(frame.resp_zone);
    const breathRate  = Number.isFinite(respRate)  ? Math.round(respRate * 10) / 10 : null;
    const breathIrreg = Number.isFinite(respIrreg) ? Math.round(respIrreg * 100) / 100 : null;
    const breathZone  = Number.isFinite(respZone)  ? Math.round(respZone) : null;

    // Voice/acoustic — surface the brain's already-computed z-score for the
    // voice channel (fuses Nano mic features: rms_var, hf_ratio, crest, etc.
    // against a personal baseline). Per Cambridge 2025 vocal-biomarker study,
    // amplitude variability + spectral tilt track cortisol; the brain's
    // channel encapsulates those without us having to recompute on the dashboard.
    // We DON'T render this on the UI — it silently informs mood derivation.
    const voiceArousal = Number(latest.voice);
    const voiceScore = Number.isFinite(voiceArousal)
        ? Math.round(voiceArousal * 100) / 100
        : null;

    // IMU vibration → fidgetScore + pattern classification.
    // We fuse TWO independent vantage points:
    //   • Modulino IMU on the desk (vib/taps/jerk)  — typing, desk thumps, foot tap thru floor
    //   • Nano 33 BLE IMU (nano_vib)                — body/hand motion that doesn't shake the desk
    // The classifier (above) keeps a 24-32s rolling buffer and distinguishes
    // sustained smooth oscillation (leg shake) from bursty impacts (typing).
    // Per PDF section 2 + Richer 2024 Sci Reports: fidgeting patterns are
    // valid tension proxy but only when calibrated against personal baseline
    // — single thresholds false-positive too easily.
    const vib     = Number(frame.vib)  || 0;
    const taps    = Number(frame.taps) || 0;
    const jerk    = Number(frame.jerk) || 0;
    const nanoVib = Number((rich.nano || {}).nano_vib) || 0;
    _trackMotion(vib, taps, jerk, nanoVib);
    const fp = _fidgetPattern();
    const fidgetScore   = fp.score;
    const fidgetPattern = fp.pattern;   // 'calm' | 'leg_shake' | 'typing' | 'movement' | 'unknown'

    // hours_since_meal + digest_h → Mochi's hunger mirrors user's real gut state
    // (the gastritis model on the brain has its own meal-timing reasoning we
    // just surface to the pet).
    const hoursSinceMeal = (typeof latest.hours_since_meal === 'number')
        ? latest.hours_since_meal : null;
    const digestH = (typeof latest.digest_h === 'number')
        ? latest.digest_h : null;

    return {
        tensionScore: Math.round(stressIdx),
        stressLevel,
        postureClose,
        postureState,        // 'close' | 'ok' | 'far' | 'unknown'
        postureDist,         // mm
        fidgetScore,
        fidgetPattern,       // 'calm' | 'leg_shake' | 'typing' | 'movement' | 'unknown' (backend-only)
        breathRate,          // bpm
        breathIrreg,         // 0..1
        breathZone,          // 0..4
        voiceScore,          // brain z-score, ~0 baseline / >=2 stressed (backend-only)
        hoursSinceMeal,
        digestH
    };
}

let pollTimer = null;

async function pollOnce() {
    try {
        // Use the cached variant so this fetch also primes the proxy cache —
        // browser GETs to /api/stress/latest in the next 500ms hit memory.
        const latest = await fetchUpstreamJsonCached('/api/latest', 4000);
        linkStatus.online = true;
        linkStatus.lastOkAt = Date.now();
        linkStatus.lastError = null;

        const signals = mapToWellness(latest);
        if (signals) {
            const current = readState();
            const updated = applyWellness(current, signals, Date.now());
            writeState(updated);
        }
    } catch (err) {
        linkStatus.online = false;
        linkStatus.lastError = String(err && err.message || err).slice(0, 160);
        // Silent at INFO — first failure is logged, retries are quiet to avoid spam.
        if (!pollOnce._warned) {
            console.warn('[Stress] upstream unreachable:', linkStatus.lastError, '(', STRESS_BASE_URL, ')');
            pollOnce._warned = true;
        }
    }
}

function startStressPoller() {
    if (pollTimer) return;
    pollOnce(); // immediate first tick
    pollTimer = setInterval(pollOnce, STRESS_POLL_MS);
    if (pollTimer.unref) pollTimer.unref();
}

function stopStressPoller() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// ─────────────────────────────────────────────────────────────────────────
// Proxy cache — collapse overlapping browser requests onto a single
// upstream fetch. Without this, the same /api/stress/latest endpoint hit
// by the server-side poller AND the browser doubles the load on the
// dashboard.py (which is the bottleneck at demo-scale CPU budget).
// ─────────────────────────────────────────────────────────────────────────
const _proxyCache = new Map();    // key: upstream path+qs  → {body, status, ts}
const _PROXY_CACHE_TTL = {        // ms — tuned per endpoint
    '/api/latest': 500,           // live data → tight TTL (browser at 1.5s)
    '/api/series': 1500,          // charts → slow-changing
    '/api/events': 2000,
    '/api/raw': 500,
    '/api/health': 5000,
    '/api/episodes': 5000,
    '/api/breathing-sessions': 5000,
    '/api/notes': 5000,
    '/api/daily': 30000
};
const _inFlight = new Map();      // de-dupe simultaneous requests (request coalescing)

async function _cachedFetchUpstream(path, qs, timeoutMs) {
    const key = path + qs;
    const now = Date.now();
    const ttl = _PROXY_CACHE_TTL[path] || 500;
    const hit = _proxyCache.get(key);
    if (hit && (now - hit.ts) < ttl) return hit;
    // Coalesce: if a fetch is already in flight for this key, await it
    const pending = _inFlight.get(key);
    if (pending) return pending;
    const promise = fetchUpstream(path + qs, timeoutMs).then((r) => {
        _proxyCache.set(key, { body: r.body, status: r.status, ts: Date.now() });
        _inFlight.delete(key);
        return _proxyCache.get(key);
    }).catch((e) => { _inFlight.delete(key); throw e; });
    _inFlight.set(key, promise);
    return promise;
}

// Express handler: GET /api/stress/* → proxy upstream JSON with TTL cache.
function makeProxyHandler(upstreamPath) {
    return async (req, res) => {
        try {
            const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            const { status, body } = await _cachedFetchUpstream(upstreamPath, qs, 5000);
            res.status(status).type('application/json').send(body);
        } catch (err) {
            // Return a clean empty payload so the dashboard can show "offline"
            // without crashing — single source of truth lives in linkStatus.
            res.status(200).json({ _offline: true, _error: String(err.message || err) });
        }
    };
}

function mountStressRoutes(app) {
    app.get('/api/stress/latest',  makeProxyHandler('/api/latest'));
    app.get('/api/stress/series',  makeProxyHandler('/api/series'));
    app.get('/api/stress/raw',     makeProxyHandler('/api/raw'));
    app.get('/api/stress/events',  makeProxyHandler('/api/events'));
    app.get('/api/stress/health',  makeProxyHandler('/api/health'));
    app.get('/api/stress/link',    (req, res) => res.json(getLinkStatus()));

    // Phase A — history endpoints (proxied through to dashboard.py)
    app.get('/api/stress/episodes',           makeProxyHandler('/api/episodes'));
    app.get('/api/stress/breathing-sessions', makeProxyHandler('/api/breathing-sessions'));
    app.get('/api/stress/notes',              makeProxyHandler('/api/notes'));
    app.get('/api/stress/daily',              makeProxyHandler('/api/daily'));

    // Phase 2 — Streak counts computed from daily_summary on the fly.
    // We count consecutive days back from today (today included if it already
    // qualifies — encourages mid-day check-ins).
    app.get('/api/stress/streaks', async (req, res) => {
        try {
            const { body } = await fetchUpstream('/api/daily?days=60', 6000);
            let daily = [];
            try { daily = JSON.parse(body); } catch (e) {}
            if (!Array.isArray(daily)) daily = [];

            // daily is newest → oldest already
            const todayISO = new Date().toISOString().slice(0, 10);
            const isQualifying = {
                meals:     (d) => (d.meals_count || 0) >= 3,
                breathing: (d) => (d.breathing_sessions || 0) >= 1,
                calm:      (d) => (d.calm_pct || 0) >= 60
            };
            const counts = { meals: 0, breathing: 0, calm: 0 };
            for (const kind of Object.keys(counts)) {
                let streak = 0;
                for (let i = 0; i < daily.length; i++) {
                    const d = daily[i];
                    if (!d || !d.date) break;
                    // Don't break the streak for today if it hasn't qualified YET;
                    // just skip past the current day in that case.
                    if (i === 0 && d.date === todayISO && !isQualifying[kind](d)) continue;
                    if (isQualifying[kind](d)) streak++;
                    else break;
                }
                counts[kind] = streak;
            }
            res.json({ ok: true, streaks: counts, days: daily.length });
        } catch (err) {
            res.status(200).json({ ok: false, error: String(err.message || err),
                                   streaks: { meals: 0, breathing: 0, calm: 0 } });
        }
    });

    // Dashboard → brain meal log. The browser POSTs {size: "snack|light|full"}
    // here, this proxies to dashboard.py's /api/meal which writes the meal_log
    // SQLite row that the brain drains next tick to feed the flare model.
    app.post('/api/stress/meal', async (req, res) => {
        const size = (req.body && req.body.size) ? String(req.body.size).toLowerCase() : '';
        if (!['snack', 'light', 'full'].includes(size)) {
            return res.status(400).json({ ok: false, error: 'expected size: snack | light | full' });
        }
        try {
            const { status, body } = await postUpstream('/api/meal', { size, source: 'realdashboard' }, 5000);
            res.status(status).type('application/json').send(body);
        } catch (err) {
            res.status(502).json({ ok: false, error: 'stress dashboard unreachable: ' + (err.message || err) });
        }
    });

    // Phase A — write endpoints (POST through to dashboard.py)
    app.post('/api/stress/notes', async (req, res) => {
        try {
            const { status, body } = await postUpstream('/api/notes', req.body || {}, 5000);
            res.status(status).type('application/json').send(body);
        } catch (err) {
            res.status(502).json({ ok: false, error: 'stress dashboard unreachable: ' + (err.message || err) });
        }
    });

    app.post('/api/stress/breathing-session', async (req, res) => {
        try {
            const payload = Object.assign({ source: 'realdashboard' }, req.body || {});
            const { status, body } = await postUpstream('/api/breathing-session', payload, 5000);
            res.status(status).type('application/json').send(body);
        } catch (err) {
            res.status(502).json({ ok: false, error: 'stress dashboard unreachable: ' + (err.message || err) });
        }
    });
}

module.exports = {
    mountStressRoutes,
    startStressPoller,
    stopStressPoller,
    mapToWellness,
    getLinkStatus,
    STRESS_BASE_URL,
    STRESS_POLL_MS
};
