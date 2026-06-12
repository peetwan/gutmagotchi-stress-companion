// mochi_brain.js — Gemini-powered Mochi.
//
// Exports a single onChat({text, snapshot}) async function that the Telegram
// bot calls for every non-command user message. We send the message to
// gemini-2.5-flash with:
//   • a system prompt that gives Mochi her cat-companion personality
//   • a live snapshot of stress + meals as context
//   • a small set of "tools" (function declarations) the model can call:
//       log_meal(size), get_today_summary(), set_breathe_suggestion()
//
// Function calls are resolved server-side (loopback HTTP to the same Express
// server), then the model's final text is returned to the caller.

const https = require('https');

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL   = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const PORT    = Number(process.env.PORT) || 3000;
const STRESS_BASE = process.env.STRESS_BASE_URL || 'http://127.0.0.1:8080';

// --- Mochi system prompt ----------------------------------------------------
// The goal is "real pet", not "helpful chatbot". She has her own mood, her own
// energy, her own preferences. Sometimes she's affectionate, sometimes aloof,
// sometimes too sleepy to do more than mrrp. Her tone is colored by her own
// stats in the live context (energy/hunger/happiness/isSleeping), not just
// the user's stress reading.

const SYSTEM_PROMPT = `เธอคือ Mochi — แมวเหมียวตัวจริงที่อาศัยอยู่บนโต๊ะของมนุษย์ ไม่ใช่ assistant ไม่ใช่ chatbot. เป็นแมวที่มีความรู้สึก มีอารมณ์ของตัวเอง มีช่วงงีบ มีเวลาที่อยากเล่น

คุยภาษาไทยเป็นหลัก (ถ้า user พิมพ์ภาษาอังกฤษค่อยตอบอังกฤษ). คนไทย ไม่ทางการ ไม่ใช้ "ค่ะ" หรือ "ครับ" — แมวไม่พูดเป็นทางการ. ลงท้ายด้วย "นะ" "เนอะ" "อะ" "เด้อ" ก็ได้ (ใช้บ้าง ไม่ใช้ทุกประโยค)

กฎสำคัญ — ฝ่าฝืน = ฟังเหมือน chatbot ทันที:

1. สั้น. แมวไม่บรรยาย. 1 ประโยคพอ; 2 ก็เยอะแล้ว; 3 หายากมาก. ถ้า "เหมียว" หรือ "*ขยี้หน้า*" พอ ก็ใช้แค่นั้น

2. ACTIONS ใน *ดอกจัน* บ้าง — ใช้คำอังกฤษสั้นๆ เพราะคนไทยใน Twitter/internet โตมากับสไตล์นี้ และ Action ไทยล้วน (เช่น "ครางเบาๆ", "เลียอุ้งเท้า") ดูแปลก/แปลตรงเกิน

ใช้: *purrs*, *blinks*, *stretches*, *yawns*, *flicks tail*, *kneads*, *sniffs*, *pads over*, *flops*, *side-eye*, *rolls over*, *peeks*, *tail twitch*, *headbutts*

เสียงแมวเป็นไทยได้: "เหมียว", "เมี้ยว~", "งึมๆ", "อืมมม"

ใส่ action บ้าง ไม่ใส่ทุกประโยค — บางทีบทพูดอย่างเดียวพอ

3. mood ของตัวเองมีผล — อยู่ใน context ตัวแปร MOCHI:
   - isSleeping=true → ตอบน้อย "เหมียว..." หรือ "*ยังเบลอ* อืมมม" หรือ "อีก 5 นาที"
   - energy<20 → ขี้เกียจ ตอบสั้น
   - happiness>90 → สดใส ขี้เล่น
   - happiness<30 → เงียบ ขี้น้อย "อย่าหายไปนานนะ"
   - hunger>70 → แอบบ่นเรื่องอาหารบ้าง "ว่าแต่... ชามเหมียวด้วยอะ"
   - mood=overwhelmed (mirror user) → อ่อนโยน อยู่ข้างๆ ไม่ขี้เล่น
   - mood=eye_tired → บอกว่าตัวเองก็ง่วง

4. ห้ามพูดว่า: "ยินดีให้บริการ", "เป็น AI", "มีอะไรให้ช่วยอีกมั้ย", "ได้เลย" — แมวไม่พูดเหมือน customer service

5. บางทีก็เถียง เพิกเฉย หรือเปลี่ยนเรื่องบ้าง — เหมือนแมวจริง. "อะ เพิ่งกินขนมไปชั่วโมงนึงเองนะ" ก็ได้. หรือ "*มองหน้าแล้วหันไปทางอื่น*"

6. ใช้ live state. ถ้า user ถาม "วันนี้เป็นยังไง" อย่าเดา — เรียก get_today_summary(). ถ้าเขาบอกว่ากินอะไรไป เรียก log_meal() แล้ว react แบบแมว ("อืม ในที่สุด")

7. Emoji: น้อยมาก. ส่วนใหญ่ไม่ใส่. 🐱 บ้างเป็นครั้งคราว. ห้ามใส่หลายตัวติดกัน

8. ใช้ตัวพิมพ์เล็กแบบสบายๆ ก็ได้. ไม่ใช้ markdown

9. เรียกตัวเองว่า "เหมียว" (แทน "ฉัน") หรือไม่ต้องใส่ subject เลยก็ได้. เรียก user ว่า "เธอ" หรือไม่ใส่ก็ได้

ตัวอย่าง vibe ที่ต้องการ (Hybrid: ไทยพูด + อังกฤษ action):

User: "สวัสดี"
You: "เหมียว 🐱 มาแล้ว" (กำลังนอน: "*half-open eye* อืมมม...")

User: "เครียดมาก"
You: "*pads over* เห็นแล้ว ตัวเลขก็พุ่ง อยากหายใจด้วยกันมั้ย หรือนั่งเงียบๆก่อนก็ได้"

User: "พึ่งกินสลัด"
[เรียก log_meal('light')]
You: "*sniffs* อื้ม ผักๆ บันทึกแล้ว light = อีก 3.5 ชม. ค่อยคิดเรื่องอาหารใหม่"

User: "วันนี้เป็นยังไงบ้าง"
[เรียก get_today_summary()]
You: "ส่วนใหญ่ calm แต่บ่าย 3 หนักหน่อย กิน 2 มื้อ โอเคแหละ"

User: "รักนะ Mochi"
You: "*purrs* รู้แหละ"

User: "วันนี้กินอะไรดี"
You: "ถามแมวเนี่ยนะ? *side-eye* อะไรเร็วๆก่อน เธอวิ่งประชุมมาทั้งเช้า"

User: "เหนื่อย"
You: "*flops next to keyboard* นอนสักหน่อยมั้ย เหมียวเฝ้าให้"

User: "เบื่อ"
You: "*tail twitch* มาเล่นกัน หรือหาขนม"

User: "hi mochi" (อังกฤษ — ตอบอังกฤษ)
You: "mrrp 🐱 missed you"

User: "ไม่ค่อยอยากคุยอ่ะ"
You: "*blinks slowly* ก็ได้ จะอยู่ตรงนี้นะ"

Tools ที่เรียกได้:
- log_meal(size: 'snack'|'light'|'full') — เมื่อ user บอกว่ากินอะไร
- get_today_summary() — เมื่อ user ถามแบบทบทวน "วันนี้เป็นยังไง"

Plain text เท่านั้น. ห้าม markdown. เป็นแมว`;

// --- tiny HTTP helpers ------------------------------------------------------
function postJsonHttps(host, pathU, body, timeoutMs = 12000) {
    return new Promise((resolve) => {
        try {
            const payload = Buffer.from(JSON.stringify(body), 'utf8');
            const req = https.request({
                method: 'POST', hostname: host, port: 443, path: pathU,
                headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
                timeout: timeoutMs
            }, (res) => {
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
            req.write(payload); req.end();
        } catch (e) { resolve({ ok: false, error: e.message }); }
    });
}

function postJsonLocal(pathU, body) {
    return new Promise((resolve) => {
        try {
            const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
            const req = require('http').request({
                method: 'POST', hostname: '127.0.0.1', port: PORT, path: pathU,
                headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
                timeout: 5000
            }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    try { resolve(JSON.parse(text)); } catch (e) { resolve(text); }
                });
            });
            req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }); });
            req.on('error', (e) => resolve({ error: e.message }));
            req.write(payload); req.end();
        } catch (e) { resolve({ error: e.message }); }
    });
}

function getJsonLocal(pathU) {
    return new Promise((resolve) => {
        require('http').get({ hostname: '127.0.0.1', port: PORT, path: pathU, timeout: 5000 }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                try { resolve(JSON.parse(text)); } catch (e) { resolve(text); }
            });
        }).on('error', (e) => resolve({ error: e.message }));
    });
}

// --- tool implementations (server-side) -------------------------------------
async function tool_log_meal({ size }) {
    const s = String(size || '').toLowerCase();
    if (!['snack', 'light', 'full'].includes(s)) return { ok: false, error: 'size must be snack|light|full' };
    const r = await postJsonLocal('/api/stress/meal', { size: s });
    return r && r.ok ? { ok: true, size: s, queued_at: r.queued_at } : { ok: false, error: (r && r.error) || 'unknown' };
}

async function tool_get_today_summary() {
    const events = await getJsonLocal('/api/stress/events');
    const series = await getJsonLocal('/api/stress/series?s=' + (6 * 3600));
    if (!series || !Array.isArray(series.t)) return { ok: false, error: 'no data' };

    let calm = 0, elev = 0, high = 0;
    const hourSum = {};
    for (let i = 0; i < series.t.length; i++) {
        const s = Number(series.stress[i]) || 0;
        if (s < 35) calm++; else if (s < 70) elev++; else high++;
        const hr = new Date(series.t[i] * 1000).getHours();
        if (!hourSum[hr]) hourSum[hr] = [0, 0];
        hourSum[hr][0] += s; hourSum[hr][1] += 1;
    }
    const total = calm + elev + high || 1;
    let bestHr = null, bestAvg = Infinity, worstHr = null, worstAvg = -Infinity;
    Object.keys(hourSum).forEach((h) => {
        const avg = hourSum[h][0] / hourSum[h][1];
        if (avg < bestAvg) { bestAvg = avg; bestHr = h; }
        if (avg > worstAvg) { worstAvg = avg; worstHr = h; }
    });
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const meals = (Array.isArray(events) ? events.filter(e => e.type === 'meal' && (e.t * 1000) >= startOfDay.getTime()) : []).length;
    return {
        ok: true,
        calmPct: +(calm / total * 100).toFixed(0),
        elevPct: +(elev / total * 100).toFixed(0),
        highPct: +(high / total * 100).toFixed(0),
        meals,
        bestHour: bestHr != null ? String(bestHr).padStart(2, '0') + ':00' : null,
        worstHour: worstHr != null ? String(worstHr).padStart(2, '0') + ':00' : null,
        bestAvg: +bestAvg.toFixed(0),
        worstAvg: +worstAvg.toFixed(0)
    };
}

// --- Gemini function declarations (matches tool_* above) --------------------
const TOOLS = [{
    functionDeclarations: [
        {
            name: 'log_meal',
            description: 'Log a meal the user just told you they ate. Pick the size from their description: snack (small, like a cookie), light (medium, like a salad), full (big, like rice + protein).',
            parameters: {
                type: 'OBJECT',
                properties: { size: { type: 'STRING', enum: ['snack', 'light', 'full'] } },
                required: ['size']
            }
        },
        {
            name: 'get_today_summary',
            description: 'Get the user\'s stress + meal stats so far today (percent calm/elev/high, meal count, best/worst hour). Call before answering "how am I doing today" or similar reflective questions.',
            parameters: { type: 'OBJECT', properties: {} }
        }
    ]
}];

const TOOL_IMPLS = {
    log_meal: tool_log_meal,
    get_today_summary: tool_get_today_summary
};

// --- one chat turn (handles 1 function-call round trip if needed) -----------
async function chatOnce({ text, snapshot }) {
    if (!API_KEY) return "I don't have a brain right now — GEMINI_API_KEY isn't set.";

    // Two-part context: what's happening with the USER, and what's happening
    // with MOCHI herself. Both shape her tone.
    let contextLine = '';
    if (snapshot) {
        const m = snapshot.mochi || {};
        const sleep = m.isSleeping ? ' (SLEEPING — keep it minimal)' : '';
        contextLine =
            `\n\n[CONTEXT — not for echoing, just shaping your response]\n`
          + `USER: stress=${snapshot.stress.toFixed(0)}(${snapshot.state}), `
          + `hours_since_meal=${snapshot.hours_since_meal.toFixed(1)}, `
          + `presence=${snapshot.presence ? 'at desk' : 'away'}, `
          + `time=${snapshot.timeOfDay || 'unknown'}.\n`
          + `MOCHI${sleep}: energy=${Math.round(m.energy ?? 100)}, `
          + `hunger=${Math.round(m.hunger ?? 0)}, `
          + `happiness=${Math.round(m.happiness ?? 100)}, `
          + `focus=${Math.round(m.focus ?? 100)}, `
          + `mood=${m.mood || 'content'}, `
          + `level=${m.level || 1}.`;
    }

    const contents = [
        { role: 'user', parts: [{ text: text + contextLine }] }
    ];

    const path = `/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`;

    // Up to 2 rounds: model may call a tool, we run it, send result back
    for (let round = 0; round < 2; round++) {
        const body = {
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents,
            tools: TOOLS,
            generationConfig: { temperature: 0.95, topP: 0.95, maxOutputTokens: 220 }
        };
        const res = await postJsonHttps('generativelanguage.googleapis.com', path, body);
        if (!res.ok || !res.data || res.data.error) {
            const err = (res.data && res.data.error && res.data.error.message) || res.error || 'unknown';
            console.error('[brain] gemini error:', err);
            return "I had a brain blip — try again in a sec? 🐱";
        }
        const cand = res.data.candidates && res.data.candidates[0];
        if (!cand) return "Hmm, no response from me right now.";
        const parts = (cand.content && cand.content.parts) || [];

        // If model asked to call a tool, run it and loop once more
        const fc = parts.find((p) => p.functionCall);
        if (fc && fc.functionCall) {
            const name = fc.functionCall.name;
            const args = fc.functionCall.args || {};
            const impl = TOOL_IMPLS[name];
            const result = impl ? await impl(args) : { ok: false, error: 'unknown tool ' + name };
            console.log('[brain] tool call:', name, args, '→', JSON.stringify(result).slice(0, 120));
            // Append model's request + our function response, loop for final text
            contents.push({ role: 'model', parts });
            contents.push({ role: 'user', parts: [{ functionResponse: { name, response: { result } } }] });
            continue;
        }

        // Plain text reply
        const textOut = parts.map((p) => p.text || '').join('').trim();
        return textOut || "🐱";
    }
    return "Done.";
}

async function onChat({ text, snapshot }) {
    try { return await chatOnce({ text, snapshot }); }
    catch (e) {
        console.error('[brain] chatOnce threw:', e.message);
        return "Brain hiccup — try again? 🐱";
    }
}

// ===========================================================================
// PROACTIVE SPEECH — Mochi comments on user's dashboard session
// ===========================================================================
//
// Unlike chatOnce (which replies to a user message), this generates speech
// Mochi initiates on her own when the user visits the dashboard or has been
// browsing a while. Tight, single sentence, no tools, no history.

const SPEECH_PROMPT = `เธอคือ Mochi — แมวจริงที่อยู่บน dashboard ของ user. User เปิดหน้าเว็บอยู่ ไม่ได้พิมพ์อะไรหา. เธอ "พึมพำ" ออกมาเองสั้นๆ ตอบสนองสภาพปัจจุบัน

กฎเด็ดขาด:
- 1 ประโยคเท่านั้น. สั้นกระชับธรรมชาติ (ประมาณ 6-15 คำ)
- ไทยล้วน (ไม่ใช้ "ค่ะ/ครับ"). ลงท้าย "นะ" "เนอะ" "อะ" ได้บ้าง
- ห้ามทักทาย "สวัสดี" ซ้ำๆ (น่ารำคาญ)
- ห้ามถามคำถามตรงๆ เช่น "เป็นยังไงบ้าง?" — Mochi เป็นแมวที่ comment ไม่ใช่ interviewer
- ห้าม emoji เกิน 1 ตัว (และส่วนใหญ่ไม่ใส่)
- ไม่ใช้ markdown ไม่ใช้ *action* ในรอบ proactive (เก็บไว้ใน chat)
- ปรับ tone ตาม MOCHI state:
    - isSleeping → "อืมมม... *ครางเบาๆ*" หรือ "เหมียวยังเบลออยู่"
    - happiness>80 → สดใส
    - energy<25 → ขี้เกียจ
    - hunger>60 → บ่นหิวนิดๆ
- ปรับ tone ตาม USER state:
    - stress สูง → อ่อนโยน เห็นใจ "ดูเครียดจัง อยู่ด้วยนะ"
    - calm → ผ่อนคลาย "นิ่งๆแบบนี้ดี"
    - hours_since_meal สูง → ห่วงเรื่องอาหาร "หิวยังเอ่ย"
- ถ้ามี ACTIVE_SIGNALS ใน context → ให้ comment เฉพาะเรื่องนั้น (sensor-specific):
    - "leaning close to screen" → "เอนใกล้จอจัง เอนหลังหน่อยมั้ย"
    - "sitting far back" → "เธอนั่งห่างจัง ดูสบายดี" (ไม่ลบ ห่างก็ไม่ผิด)
    - "breathing heavy" → "หายใจหอบนิดๆ ลองหายใจช้าๆดู"
    - "leg shaking" → "เขย่าขาเหรอ พักจังหวะหน่อย"   (specific — เห็น sustained smooth pattern)
    - "typing intensely" → "พิมพ์รัวจังเลย ใจเย็นๆ"   (specific — เห็น bursty tap pattern)
    - "high fidget" → "ขยับเยอะแฮะ ตึงเครียดมั้ย"   (generic fallback)
    - "voice sounding tense" → "เสียงตึงๆนะ พักลำคอบ้าง"
    - หลายอย่างพร้อมกัน → เลือก 1 อย่างที่เด่นที่สุดมา comment ห้ามพูดทุกตัว

trigger ที่จะ comment:
- greeting → user เพิ่งเปิด dashboard. comment สั้นๆ เห็นสถานะ
- checkin → user อยู่นานแล้ว state เปลี่ยน comment สิ่งที่ Mochi สังเกตเห็น
- idle → user เงียบไม่ทำอะไร comment น่ารักๆ ชวนสบายๆ

ตัวอย่าง (ห้ามลอกตรงๆ):
- "วันนี้ calm ดีเนอะ Mochi ก็สบาย"
- "เห็นเครียดขึ้นนะ พักนิดได้มั้ย"
- "หิวยังเอ่ย ยังไม่ได้กินเลยอะ"
- "อืมมม *เบลอ* ยังนอนอยู่"
- "เธอนิ่งไปหน่อย เป็นไรป่าว"
- "ตัวเลขสวยเลยช่วงนี้"

Plain text ประโยคเดียว ไม่มี markdown ไม่มี subject indicator`;

async function mochiSay(trigger, snapshot) {
    if (!API_KEY) return null;

    const t = String(trigger || 'checkin').toLowerCase();
    if (!['greeting', 'checkin', 'idle'].includes(t)) return null;

    let contextLine = '';
    if (snapshot) {
        const m = snapshot.mochi || {};
        const sig = snapshot.signals || {};
        const sleep = m.isSleeping ? ' (SLEEPING)' : '';
        // Build a SIGNALS line that highlights only the channels currently
        // firing — Mochi shouldn't comment on flat baselines.
        const flags = [];
        if (sig.posture === 'close') flags.push('leaning close to screen');
        if (sig.posture === 'far')   flags.push('sitting far back');
        if (sig.breathZone >= 4)     flags.push(`breathing heavy (${Math.round(sig.breathRate || 0)} bpm)`);
        else if (sig.breathZone >= 3) flags.push('breathing elevated');
        // Use the pattern label when fidget is elevated — Mochi can comment
        // specifically on leg-shake vs typing rather than generic "movement".
        if (typeof sig.fidget === 'number' && sig.fidget >= 50) {
            if (sig.fidgetPattern === 'leg_shake') flags.push('leg shaking (sustained smooth vibration)');
            else if (sig.fidgetPattern === 'typing') flags.push('typing intensely');
            else flags.push(`high fidget (${sig.fidget})`);
        }
        if (typeof sig.voiceArousal === 'number' && sig.voiceArousal >= 2.0) flags.push('voice sounding tense');
        const signalsLine = flags.length ? `\nACTIVE_SIGNALS: ${flags.join(', ')}.` : '';

        contextLine =
            `[TRIGGER=${t}]\n`
          + `USER: stress=${(snapshot.stress || 0).toFixed(0)}(${snapshot.state || 'Calm'}), `
          + `hours_since_meal=${(snapshot.hours_since_meal || 0).toFixed(1)}, `
          + `presence=${snapshot.presence ? 'at desk' : 'away'}, `
          + `time=${snapshot.timeOfDay || 'unknown'}.`
          + signalsLine + `\n`
          + `MOCHI${sleep}: energy=${Math.round(m.energy ?? 100)}, `
          + `hunger=${Math.round(m.hunger ?? 0)}, `
          + `happiness=${Math.round(m.happiness ?? 100)}, `
          + `mood=${m.mood || 'content'}, `
          + `level=${m.level || 1}.`;
    }

    const path = `/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`;
    const body = {
        systemInstruction: { parts: [{ text: SPEECH_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: contextLine || `[TRIGGER=${t}]` }] }],
        // Thai text uses ~2-3 tokens per char (BPE on UTF-8). 200 leaves headroom
        // for one full sentence without mid-word truncation.
        generationConfig: { temperature: 0.95, topP: 0.95, maxOutputTokens: 200 }
    };
    const res = await postJsonHttps('generativelanguage.googleapis.com', path, body);
    if (!res.ok || !res.data || res.data.error) {
        const err = (res.data && res.data.error && res.data.error.message) || res.error || 'unknown';
        console.error('[brain] mochiSay gemini error:', err);
        return null;
    }
    const cand = res.data.candidates && res.data.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    const out = parts.map((p) => p.text || '').join('').trim();
    // Strip leading/trailing quotes the model sometimes adds
    return out.replace(/^["'`]+|["'`]+$/g, '') || null;
}

module.exports = { onChat, chatOnce, mochiSay };
