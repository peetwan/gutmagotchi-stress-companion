// mock_stress_dashboard.js — fake Stress_Detector dashboard for local demos.
//
// Stands in for the real UNO Q's dashboard.py on port 8080 so you can
// experience the full RealDashboard wiring (live stress data, channel charts,
// Mochi mood mirror, meal logging → flare recalc) without any hardware.
//
// Run side-by-side with the app:
//   npm run mock      # this file, listens on :8080
//   npm start         # the Express app, polls :8080
// then open http://localhost:3000
//
// The fake brain cycles slowly through Calm → Elevated → High → Calm so you
// can watch Mochi's mood flip live; meal POSTs are stored in-memory and
// surfaced in /api/events.

const http = require('http');

const PORT = Number(process.env.MOCK_STRESS_PORT) || 8080;

// --- in-memory state --------------------------------------------------------
const startedAt = Date.now();
const meals = [];                // POSTed via /api/meal
let lastMealAt = Date.now() - 2.5 * 3600 * 1000;   // pretend you ate ~2.5h ago
let lastMealSize = 'light';
let lastMealDigestH = 3.5;

function nowSec() { return Date.now() / 1000; }
function hoursSinceMeal() { return (Date.now() - lastMealAt) / 3600000; }

// Drive a smooth synthetic stress curve: 0..100 sine that swings every ~80s
// with a touch of noise. Maps to a Calm/Elevated/High state by simple cuts.
function syntheticStress() {
    const elapsed = (Date.now() - startedAt) / 1000;
    const base    = 50 + 42 * Math.sin(elapsed / 14);     // 8..92
    const noise   = (Math.random() - 0.5) * 8;
    const stress  = Math.max(0, Math.min(100, base + noise));
    const state   = stress >= 70 ? 'High' : (stress >= 35 ? 'Elevated' : 'Calm');
    return { stress, state };
}

function buildFrame(stress) {
    // Distance walks 280..650mm so Mochi occasionally goes into `slouch` mode
    const elapsed = (Date.now() - startedAt) / 1000;
    const dist    = 460 + 180 * Math.sin(elapsed / 23);
    const resp    = 14 + 6 * (stress / 100);
    const vib     = 0.01 + 0.05 * Math.random();
    return {
        dist_mean:  Math.round(dist),
        vib:        Number(vib.toFixed(4)),
        taps:       0,
        jerk:       Number((vib * 0.5).toFixed(4)),
        resp_rate:  Number(resp.toFixed(1)),
        resp_zone:  resp > 22 ? 3 : (resp > 18 ? 2 : 1),
        resp_irreg: Number((0.1 + 0.2 * Math.random()).toFixed(2)),
        micro_move: Number((0.4 * Math.random()).toFixed(3)),
        temp:       Number((25 + 2 * Math.sin(elapsed / 60)).toFixed(1)),
        hum:        Number((50 + 5 * Math.sin(elapsed / 90)).toFixed(0)),
        presence:   1
    };
}

function fiveChannels(stress) {
    // Faintly correlated z-scores around the current stress level
    const z = (stress - 50) / 50 * 1.6;       // -1.6 .. +1.6
    const j = () => (Math.random() - 0.5) * 0.6;
    return {
        voice:       z * 0.9 + j(),
        respiration: z * 0.7 + j(),
        motion:      z * 0.8 + j(),
        posture:     z * 0.6 + j(),
        behavior:    z * 0.5 + j()
    };
}

// --- API handlers -----------------------------------------------------------
function apiLatest() {
    const { stress, state } = syntheticStress();
    const frame = buildFrame(stress);
    const channels = fiveChannels(stress);
    const consensus = Math.min(1, 0.4 + 0.6 * (Math.abs(stress - 50) / 50));
    const anomaly   = Math.max(0, Math.min(1, 0.15 + (stress / 100) * 0.7 + (Math.random() - 0.5) * 0.1));
    const hsm       = hoursSinceMeal();
    const empty     = Math.max(0, hsm - lastMealDigestH);
    const flare     = Math.min(100, 30 * (empty / 3) + (stress > 60 ? 30 : 0) + 10);

    return {
        stress: Number(stress.toFixed(1)),
        state,
        flare: Number(flare.toFixed(1)),
        consensus: Number(consensus.toFixed(2)),
        voice: channels.voice,
        respiration: channels.respiration,
        motion: channels.motion,
        posture: channels.posture,
        behavior: channels.behavior,
        anomaly_score: Number(anomaly.toFixed(2)),
        drift: 0,
        hours_since_meal: Number(hsm.toFixed(2)),
        digest_h: lastMealDigestH,
        _rich: {
            frame,
            nano: { rms: Number((2 + 6 * Math.random()).toFixed(1)), zcr: 0.04, voiced_ratio: 0.2, hf_ratio: 0.1 },
            channels,
            snr: { voice: 0.95, respiration: 1.1, motion: 0.85, posture: 1.0, behavior: 0.9 },
            raw_z: { rms: channels.voice, resp_rate: channels.respiration, vib: channels.motion, dist_mean: channels.posture, micro_move: channels.behavior },
            mask: {}
        }
    };
}

function apiSeries(seconds) {
    // Build a synthetic timeline that matches the live syntheticStress()
    const now    = nowSec();
    const step   = Math.max(1, Math.round(seconds / 80));      // ~80 points
    const points = Math.floor(seconds / step);
    const t      = [];
    const stress = [];
    const flare  = [];
    const cons   = [];
    const anom   = [];
    const ch     = { voice: [], respiration: [], motion: [], posture: [], behavior: [] };
    for (let i = points; i >= 0; i--) {
        const ts = now - i * step;
        const elapsed = (ts * 1000 - startedAt) / 1000;
        const s = Math.max(0, Math.min(100, 50 + 42 * Math.sin(elapsed / 14)));
        t.push(ts);
        stress.push(Number(s.toFixed(1)));
        flare.push(Number(Math.min(100, 25 + (s > 60 ? 25 : 0) + (Math.random() - 0.5) * 5).toFixed(1)));
        cons.push(Number((0.4 + 0.6 * (Math.abs(s - 50) / 50)).toFixed(2)));
        anom.push(Number((0.1 + (s / 100) * 0.7).toFixed(2)));
        const z = (s - 50) / 50 * 1.4;
        ch.voice.push(z * 0.9);
        ch.respiration.push(z * 0.7);
        ch.motion.push(z * 0.8);
        ch.posture.push(z * 0.6);
        ch.behavior.push(z * 0.5);
    }
    return { t, stress, state: [], flare, consensus: cons, anomaly: anom, channels: ch };
}

function apiRaw(seconds) {
    return { t: [], dist_mean: [], vib: [], resp_rate: [], resp_zone: [], temp: [], hum: [], rms: [], voiced_ratio: [] };
}

function apiEvents() {
    // Newest first, like dashboard.py's fetch_events
    return [...meals].reverse();
}

function logMeal(body) {
    const size = (body && body.size || '').toLowerCase();
    if (!['snack', 'light', 'full'].includes(size)) {
        return { ok: false, status: 400, error: 'expected size: snack | light | full' };
    }
    const digestMap = { snack: 2.0, light: 3.5, full: 5.0 };
    lastMealAt = Date.now();
    lastMealSize = size;
    lastMealDigestH = digestMap[size];
    meals.push({
        t: nowSec(),
        type: 'meal',
        meta: `${size} (via ${body.source || 'dashboard'})`
    });
    // keep at most 100
    if (meals.length > 100) meals.shift();
    return { ok: true, status: 200, body: { ok: true, size, queued_at: nowSec() } };
}

// --- HTTP server ------------------------------------------------------------
function sendJson(res, body, status) {
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status || 200, {
        'Content-Type': 'application/json',
        'Content-Length': buf.length,
        'Access-Control-Allow-Origin': '*'
    });
    res.end(buf);
}

function parseQuery(url) {
    const q = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
    const out = {};
    q.split('&').filter(Boolean).forEach(kv => {
        const [k, v] = kv.split('=');
        out[decodeURIComponent(k)] = decodeURIComponent(v || '');
    });
    return out;
}

const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    try {
        if (req.method === 'POST' && path === '/api/meal') {
            let raw = '';
            req.on('data', c => raw += c);
            req.on('end', () => {
                let body = {};
                try { body = JSON.parse(raw || '{}'); } catch (e) {}
                const result = logMeal(body);
                if (result.ok) {
                    sendJson(res, result.body, 200);
                    const m = meals[meals.length - 1];
                    console.log(`[mock] meal logged: ${m.meta}`);
                } else {
                    sendJson(res, { ok: false, error: result.error }, result.status);
                }
            });
            return;
        }
        if (path === '/api/latest')    return sendJson(res, apiLatest());
        if (path === '/api/series') {
            const s = Math.min(6 * 3600, Math.max(30, Number(parseQuery(req.url).s) || 300));
            return sendJson(res, apiSeries(s));
        }
        if (path === '/api/raw') {
            const s = Math.min(6 * 3600, Math.max(30, Number(parseQuery(req.url).s) || 300));
            return sendJson(res, apiRaw(s));
        }
        if (path === '/api/events')    return sendJson(res, apiEvents());
        if (path === '/api/health')    return sendJson(res, { init: 'distance=1,movement=1,thermo=1,buttons=1,pixels=1,buzzer=1', health: 'dist_wd=0 imu_wd=0 since_dist=120ms since_imu_nz=80ms', i2c: '0x29,0x6a,0x44,0x7c,0x6d' });
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
    } catch (e) {
        sendJson(res, { error: String(e) }, 500);
    }
});

server.listen(PORT, () => {
    console.log(`[mock] Stress_Detector simulator on http://localhost:${PORT}`);
    console.log(`[mock]   GET  /api/latest /api/series /api/raw /api/events /api/health`);
    console.log(`[mock]   POST /api/meal  { "size": "snack|light|full" }`);
    console.log(`[mock] Run RealDashboard alongside: STRESS_BASE_URL=http://localhost:${PORT} npm start`);
});
