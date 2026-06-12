// telegram_bot.js — proactive Mochi over Telegram.
//
// Phase 1 (this file):
//   • Long-polling bot listens for /start /status /meal /breathe /help
//   • First message captures the authorised chat_id and saves it to
//     chat_state.json (no manual TELEGRAM_CHAT_ID env needed)
//   • Background tick (30 s) reads live stress + state, runs triggers.js
//     rules, and pushes proactive messages with throttling.
//
// Phase 2 (mochi_brain.js, separate file) plugs into onMessage() to let the
// user chat naturally; this file already routes non-command text through a
// hook the brain can register.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { runRules } = require('./triggers');

const STATE_FILE = path.join(__dirname, '..', 'chat_state.json');
const POLL_MS = 30_000;                              // proactive rule cadence
const LOCAL_PORT = Number(process.env.PORT) || 3000; // RealDashboard local
const STRESS_BASE = process.env.STRESS_BASE_URL || 'http://127.0.0.1:8080';

// --- chat_state.json -------------------------------------------------------
function loadState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
    catch (e) { return { chatId: null, ruleMemory: {}, lastFired: {} }; }
}
function saveState(s) {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }
    catch (e) { console.error('[bot] saveState failed:', e.message); }
}

// --- small http GET / POST helpers (no extra deps) -------------------------
function httpJson(method, url, body, timeoutMs = 5000) {
    return new Promise((resolve) => {
        try {
            const u = new URL(url);
            const opts = {
                method,
                hostname: u.hostname,
                port: u.port || (u.protocol === 'https:' ? 443 : 80),
                path: u.pathname + (u.search || ''),
                headers: { 'Accept': 'application/json' },
                timeout: timeoutMs
            };
            let payload;
            if (body) {
                payload = Buffer.from(JSON.stringify(body), 'utf8');
                opts.headers['Content-Type'] = 'application/json';
                opts.headers['Content-Length'] = payload.length;
            }
            const lib = u.protocol === 'https:' ? require('https') : require('http');
            const req = lib.request(opts, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    try { resolve({ ok: true, status: res.statusCode, data: JSON.parse(text) }); }
                    catch (e) { resolve({ ok: true, status: res.statusCode, data: text }); }
                });
            });
            req.on('timeout', () => { req.destroy(new Error('timeout')); resolve({ ok: false, error: 'timeout' }); });
            req.on('error', (e) => resolve({ ok: false, error: e.message }));
            if (payload) req.write(payload);
            req.end();
        } catch (e) { resolve({ ok: false, error: e.message }); }
    });
}

// --- Telegram API wrapper (uses long-polling getUpdates) --------------------
function tg(token, method, params) {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    return httpJson('POST', url, params, 35000);
}

// --- snapshot: live data we feed to the triggers ----------------------------
async function snapshotFor(state) {
    const [latestRes, stateRes] = await Promise.all([
        httpJson('GET', `${STRESS_BASE}/api/latest`, null, 4000),
        httpJson('GET', `http://127.0.0.1:${LOCAL_PORT}/api/state`, null, 3000)
    ]);
    const latest = (latestRes.ok && latestRes.data) ? latestRes.data : {};
    const realState = (stateRes.ok && stateRes.data) ? stateRes.data : {};
    const hr = new Date().getHours();
    const timeOfDay =
        hr < 5  ? 'late night' :
        hr < 11 ? 'morning'    :
        hr < 14 ? 'midday'     :
        hr < 18 ? 'afternoon'  :
        hr < 22 ? 'evening'    : 'night';
    return {
        ts: Date.now(),
        // User-side (from Stress_Detector)
        stress: Number(latest.stress) || 0,
        state:  latest.state || 'Calm',
        hours_since_meal: Number(latest.hours_since_meal) || 0,
        presence: (latest._rich && latest._rich.frame && latest._rich.frame.presence) || 0,
        // Mochi-side (from /api/state) — drives HER own tone
        mochi: {
            energy:    Number(realState.energy)    || 100,
            hunger:    Number(realState.hunger)    || 0,
            happiness: Number(realState.happiness) || 100,
            focus:     Number(realState.focus)     || 100,
            level:     Number(realState.level)     || 1,
            isSleeping: !!realState.isSleeping,
            mood:      realState.mood || 'content'
        },
        timeOfDay,
        wellness: realState.wellness || null
    };
}

async function todaySummaryFor() {
    // Best-effort: pull last hour for now (we cap at 6h server-side)
    const seriesRes = await httpJson('GET',
        `http://127.0.0.1:${LOCAL_PORT}/api/stress/series?s=${6 * 3600}`, null, 5000);
    const eventsRes = await httpJson('GET',
        `http://127.0.0.1:${LOCAL_PORT}/api/stress/events`, null, 5000);
    if (!seriesRes.ok || !Array.isArray(seriesRes.data.t)) return null;
    const t = seriesRes.data.t, stress = seriesRes.data.stress;
    let calm = 0, elev = 0, high = 0;
    const hourSum = {};
    for (let i = 0; i < t.length; i++) {
        const s = Number(stress[i]) || 0;
        if (s < 35) calm++; else if (s < 70) elev++; else high++;
        const hr = new Date(t[i] * 1000).getHours();
        if (!hourSum[hr]) hourSum[hr] = [0, 0];
        hourSum[hr][0] += s; hourSum[hr][1] += 1;
    }
    const total = calm + elev + high || 1;
    let bestHr = null, bestAvg = Infinity;
    Object.keys(hourSum).forEach((h) => {
        const avg = hourSum[h][0] / hourSum[h][1];
        if (avg < bestAvg) { bestAvg = avg; bestHr = h; }
    });
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const meals = (eventsRes.ok && Array.isArray(eventsRes.data)
        ? eventsRes.data.filter(e => e.type === 'meal' && (e.t * 1000) >= startOfDay.getTime())
        : []).length;
    return {
        calmPct: (calm / total) * 100,
        elevPct: (elev / total) * 100,
        highPct: (high / total) * 100,
        meals,
        bestHour: bestHr != null ? String(bestHr).padStart(2, '0') + ':00' : '—'
    };
}

// --- command handlers ------------------------------------------------------
async function handleCommand(token, msg, state, onChat) {
    const chatId = msg.chat.id;
    const text = (msg.text || '').trim();

    // Capture first chat to talk to (auth = whoever talks first)
    if (!state.chatId) {
        state.chatId = chatId;
        saveState(state);
        await tg(token, 'sendMessage', {
            chat_id: chatId,
            text: "เหมียว 🐱\n\nเหมียวจะส่งข้อความหาเองนะเวลาเห็นอะไร — เครียดนาน ลืมกินข้าว หรือ calm นานๆ คุยอะไรกับเหมียวก็ได้\n\nลอง /status ดูตอนนี้ก่อน"
        });
        return;
    }
    // Lock to the first authorized chat
    if (chatId !== state.chatId) {
        await tg(token, 'sendMessage', { chat_id: chatId, text: "เหมียวเป็นของคนอื่นอะ 🐱" });
        return;
    }

    if (text === '/start' || text === '/help') {
        await tg(token, 'sendMessage', {
            chat_id: chatId,
            text: "🐱 คำสั่งที่ใช้ได้:\n\n"
                + "/status — stress + อารมณ์เหมียวตอนนี้\n"
                + "/meal snack|light|full — log มื้ออาหาร\n"
                + "/breathe — เปิด breathing exercise\n"
                + "/summary — สรุปวันนี้\n\n"
                + "หรือพิมพ์คุยกับเหมียวได้เลย เหมียวเข้าใจ"
        });
        return;
    }

    if (text === '/status') {
        const s = await snapshotFor(state);
        const m = s.mochi || {};
        await tg(token, 'sendMessage', {
            chat_id: chatId,
            text: `📊 stress=${s.stress.toFixed(0)} (${s.state})\n`
                + `เหมียว mood=${m.mood} · กินครั้งล่าสุด ${s.hours_since_meal.toFixed(1)} ชม.ที่แล้ว`
        });
        return;
    }

    if (text === '/summary') {
        const sum = await todaySummaryFor();
        if (!sum) { await tg(token, 'sendMessage', { chat_id: chatId, text: 'ยังไม่มีข้อมูลวันนี้เลยอะ' }); return; }
        await tg(token, 'sendMessage', {
            chat_id: chatId,
            text: `📊 วันนี้: calm ${sum.calmPct.toFixed(0)}% · elev ${sum.elevPct.toFixed(0)}% · high ${sum.highPct.toFixed(0)}%\n`
                + `กิน ${sum.meals} มื้อ · ช่วงดีที่สุด ${sum.bestHour}`
        });
        return;
    }

    if (text.startsWith('/meal')) {
        const size = (text.split(/\s+/)[1] || '').toLowerCase();
        if (!['snack', 'light', 'full'].includes(size)) {
            await tg(token, 'sendMessage', { chat_id: chatId, text: 'ใช้: /meal snack | light | full' });
            return;
        }
        const r = await httpJson('POST', `http://127.0.0.1:${LOCAL_PORT}/api/stress/meal`, { size }, 5000);
        if (r.ok && r.data && r.data.ok) {
            await tg(token, 'sendMessage', { chat_id: chatId, text: `🍱 บันทึก ${size} แล้ว flare reset 🌿` });
        } else {
            await tg(token, 'sendMessage', { chat_id: chatId, text: `เหมียว... log ไม่ได้: ${(r.data && r.data.error) || r.error}` });
        }
        return;
    }

    if (text === '/breathe') {
        await tg(token, 'sendMessage', {
            chat_id: chatId,
            text: "🫧 มาหายใจด้วยกัน เปิดบนมือถือ:\n"
                + `http://${process.env.PUBLIC_HOST || '<uno-q-ip>'}:${LOCAL_PORT}/`
                + "\nกดปุ่ม 'Breathe with me' ที่ panel ของเหมียว"
        });
        return;
    }

    // Fall through: hand to the Mochi brain (Phase 2 plugs in here)
    if (typeof onChat === 'function') {
        try {
            const reply = await onChat({ text, msg, state, snapshot: await snapshotFor(state) });
            if (reply) await tg(token, 'sendMessage', { chat_id: chatId, text: reply });
            return;
        } catch (e) {
            console.error('[bot] onChat threw:', e.message);
        }
    }

    // No brain wired yet — friendly default
    await tg(token, 'sendMessage', {
        chat_id: chatId,
        text: "เหมียวยังคุยฟรีๆไม่เป็น 🐱 ลอง /status /summary หรือ /meal"
    });
}

// --- main bot loop ----------------------------------------------------------
let _updateOffset = 0;
let _tickTimer = null;
let _pollTimer = null;
let _onChat = null;

async function pollLoop(token, state) {
    try {
        const res = await tg(token, 'getUpdates', { offset: _updateOffset, timeout: 25 });
        if (res.ok && res.data && res.data.ok) {
            for (const upd of res.data.result) {
                _updateOffset = Math.max(_updateOffset, upd.update_id + 1);
                const m = upd.message || upd.edited_message;
                if (!m) continue;
                await handleCommand(token, m, state, _onChat);
            }
        }
    } catch (e) {
        console.error('[bot] poll error:', e.message);
    } finally {
        _pollTimer = setTimeout(() => pollLoop(token, state), 200);
    }
}

async function weeklyStatsFor() {
    // db_maintenance.py writes daily_summary at 03:00; we just read it.
    const r = await httpJson('GET', `http://127.0.0.1:${LOCAL_PORT}/api/stress/daily?days=14`, null, 5000);
    if (!r.ok || !Array.isArray(r.data) || !r.data.length) return null;
    const days = r.data.slice(0, 7);                      // newest 7
    const prev = r.data.slice(7, 14);
    const avgCalm = days.reduce((s, d) => s + (d.calm_pct || 0), 0) / days.length;
    const totalMeals = days.reduce((s, d) => s + (d.meals_count || 0), 0);
    const flareEpisodes = days.reduce((s, d) => s + (d.flare_episodes || 0), 0);
    const avgDiscipline = days.reduce((s, d) => s + (d.discipline_score || 0), 0) / days.length;
    let trendStressDelta = null;
    if (prev.length >= 3) {
        const a = days.reduce((s, d) => s + (d.avg_stress || 0), 0) / days.length;
        const b = prev.reduce((s, d) => s + (d.avg_stress || 0), 0) / prev.length;
        trendStressDelta = a - b;
    }
    return { daysCount: days.length, avgCalm, totalMeals, flareEpisodes, avgDiscipline, trendStressDelta };
}

async function triggerTick(token, state) {
    if (!state.chatId) return;            // no authorised user yet
    try {
        const snap = await snapshotFor(state);
        const sum = await todaySummaryFor();
        const weekly = await weeklyStatsFor();
        const fire = runRules(snap, state.ruleMemory, sum, weekly);
        if (!fire) return;
        const last = state.lastFired[fire.id] || 0;
        const wait = (fire.throttleSec || 600) * 1000;
        if (Date.now() - last < wait) return;
        state.lastFired[fire.id] = Date.now();
        saveState(state);
        await tg(token, 'sendMessage', { chat_id: state.chatId, text: fire.message });
        console.log(`[bot] fired ${fire.id} → ${fire.message.slice(0, 60)}`);
    } catch (e) {
        console.error('[bot] trigger tick error:', e.message);
    }
}

function startBot({ onChat } = {}) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
        console.log('[bot] TELEGRAM_BOT_TOKEN not set — bot disabled');
        return null;
    }
    _onChat = onChat || null;
    const state = loadState();
    if (!state.ruleMemory) state.ruleMemory = {};
    if (!state.lastFired)  state.lastFired  = {};

    console.log('[bot] starting (chatId=' + (state.chatId || 'awaiting first /start') + ')');
    pollLoop(token, state);
    _tickTimer = setInterval(() => triggerTick(token, state), POLL_MS);
    return {
        stop() {
            if (_tickTimer) clearInterval(_tickTimer);
            if (_pollTimer) clearTimeout(_pollTimer);
            _tickTimer = null; _pollTimer = null;
        }
    };
}

module.exports = { startBot };
