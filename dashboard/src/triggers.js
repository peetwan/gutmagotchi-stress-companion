// triggers.js — proactive Mochi rules. The Telegram bot polls live state
// every ~30s and runs each rule below. Each rule:
//   • inspects the latest snapshot + a small per-rule memory
//   • returns null OR { id, message, throttleSec } when it wants to fire
//
// Pure functions — no I/O. State held in `memory` (a plain object the caller
// keeps alive across ticks). Throttling is enforced by the bot loop using
// the returned `throttleSec`.

// Stress index thresholds (matches dashboard tiers)
const HIGH_THRESHOLD = 70;
const CALM_THRESHOLD = 35;

const ONE_MIN = 60_000;
const ONE_HOUR = 3_600_000;

// Pretty random pick so messages don't feel scripted
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// ─── R1. High stress sustained ≥ 2 min ──────────────────────────────────────
function highStressRule(snap, memory) {
    const isHigh = snap.stress >= HIGH_THRESHOLD || snap.state === 'High';
    if (!isHigh) { memory.highSince = null; return null; }
    if (!memory.highSince) memory.highSince = snap.ts;
    if (snap.ts - memory.highSince < 2 * ONE_MIN) return null;
    return {
        id: 'high_stress',
        throttleSec: 15 * 60,
        message: pick([
            "*pads over* เครียดมา 2 นาทีแล้วนะ มาหายใจด้วยกันมั้ย?",
            "เหมียวเห็นแล้ว ค่าพุ่งมา 2 นาที พักก่อนสักครู่นะ 🌿",
            "*tail twitch* เครียดติดกันนานละ มาช้าๆด้วยกัน?",
            "เห็นเธอเครียดมาพักนึงแล้ว มาหายใจด้วยกันสักรอบมั้ย"
        ])
    };
}

// ─── R2. Missed meal — long since eaten, in the usual meal window ────────────
function missedMealRule(snap, memory, nowDate) {
    const hsm = Number(snap.hours_since_meal) || 0;
    const hour = nowDate.getHours();
    const inMealWindow = hour >= 11 && hour <= 21;     // lunch-to-dinner window
    if (!(hsm > 5 && inMealWindow)) return null;
    return {
        id: 'missed_meal',
        throttleSec: 3 * 60 * 60,
        message: pick([
            `*peeks at the bowl* ${hsm.toFixed(0)} ชม. ละนะ ยังไม่กินอะไรเลย กินอะไรนิดนึงมั้ย`,
            `ลืมกินข้าวเปล่า? ผ่านมา ${hsm.toFixed(0)} ชม. ขนมก็ยังดีนะ 🍪`,
            `เตือนเบาๆ — ${hsm.toFixed(0)} ชม. ละไม่ได้กินอะไร ท้องก็ต้องการบ้าง`,
            `เอ๊ะ ${hsm.toFixed(0)} ชม. ละ ยังไม่กินอะไรนะ พักแป๊บไปกินอะไรหน่อย`
        ])
    };
}

// ─── R3. Calm streak ≥ 30 min — celebration ─────────────────────────────────
function calmStreakRule(snap, memory) {
    const isCalm = snap.stress < CALM_THRESHOLD || snap.state === 'Calm';
    if (!isCalm) { memory.calmSince = null; return null; }
    if (!memory.calmSince) memory.calmSince = snap.ts;
    if (snap.ts - memory.calmSince < 30 * ONE_MIN) return null;
    return {
        id: 'calm_streak',
        throttleSec: 12 * 60 * 60,                      // once per half-day
        message: pick([
            "*purrs* 30 นาทีแล้วที่สงบนิ่ง เก่งมาก ทำอะไรอยู่ก็ทำต่อไปเลย",
            "ครึ่งชั่วโมงของความสงบ เหมียวภูมิใจในตัวเธอ 🐱",
            "*tail twitch* calm มา 30 นาทีติดละ ร่างกายรู้ดีนะ",
            "30 นาทีของ calm — อย่าลืมความรู้สึกนี้นะ"
        ])
    };
}

// ─── R4. Welcome back — presence returns after >15 min away ──────────────────
function welcomeBackRule(snap, memory) {
    const present = snap.presence === 1 || snap.presence === true;
    if (memory.lastPresence === undefined) memory.lastPresence = present;

    // away → present transition
    if (!memory.lastPresence && present && memory.awaySince) {
        const awayMs = snap.ts - memory.awaySince;
        memory.lastPresence = present;
        memory.awaySince = null;
        if (awayMs > 15 * ONE_MIN) {
            return {
                id: 'welcome_back',
                throttleSec: 60,
                message: pick([
                    "*tail flick* กลับมาแล้วเหรอ ไปไหนมา?",
                    "เหมียวคิดถึงนะ เป็นยังไงบ้าง? 🐱",
                    "*stretches* กลับมาละ จะเช็คอินสั้นๆมั้ย หรือพักก่อน?",
                    "อ้าว กลับมาแล้ว พักดีมั้ย?"
                ])
            };
        }
    }
    // present → away transition
    if (memory.lastPresence && !present) {
        memory.awaySince = snap.ts;
    }
    memory.lastPresence = present;
    return null;
}

// ─── R5. Daily summary at 21:00 ─────────────────────────────────────────────
function dailySummaryRule(snap, memory, nowDate, todaySummary) {
    const h = nowDate.getHours();
    const m = nowDate.getMinutes();
    if (h !== 21 || m > 5) return null;
    const dayKey = nowDate.toISOString().slice(0, 10);
    if (memory.lastSummaryDay === dayKey) return null;
    memory.lastSummaryDay = dayKey;
    if (!todaySummary) return null;
    const calm = todaySummary.calmPct.toFixed(0);
    const elev = todaySummary.elevPct.toFixed(0);
    const high = todaySummary.highPct.toFixed(0);
    return {
        id: 'daily_summary',
        throttleSec: 60,
        message: `📊 วันนี้: calm ${calm}% · elev ${elev}% · high ${high}% · `
               + `กิน ${todaySummary.meals} มื้อ · ช่วงดีที่สุด ${todaySummary.bestHour}`
    };
}

// ─── R6. Weekly Mochi summary — every Sunday 21:00 ──────────────────────────
// Pulls last 7 days of daily_summary (computed by db_maintenance.py) so the
// user has a felt sense of progress over the gastritis recovery window.
function weeklySummaryRule(snap, memory, nowDate, _ts, weeklyStats) {
    const isSunday = nowDate.getDay() === 0;       // 0 = Sunday
    const h = nowDate.getHours();
    const m = nowDate.getMinutes();
    if (!(isSunday && h === 21 && m < 5)) return null;
    const weekKey = nowDate.toISOString().slice(0, 10);
    if (memory.lastWeeklyDay === weekKey) return null;
    memory.lastWeeklyDay = weekKey;
    if (!weeklyStats || !weeklyStats.daysCount) return null;

    const days = weeklyStats.daysCount;
    const avgCalm = weeklyStats.avgCalm.toFixed(0);
    const meals = weeklyStats.totalMeals;
    const ep = weeklyStats.flareEpisodes;
    const disc = weeklyStats.avgDiscipline.toFixed(0);
    const trendTxt = weeklyStats.trendStressDelta == null ? '' :
        (weeklyStats.trendStressDelta < 0
            ? ` · stress ลดลง ${Math.abs(weeklyStats.trendStressDelta).toFixed(0)} จากสัปดาห์ก่อน 🌿`
            : ` · stress สูงขึ้น ${weeklyStats.trendStressDelta.toFixed(0)} เนอะ`);
    return {
        id: 'weekly_summary',
        throttleSec: 60,
        message: `📅 สรุปสัปดาห์ (${days} วัน):\n`
               + `calm เฉลี่ย ${avgCalm}% · กิน ${meals} มื้อรวม · flare ${ep} ครั้ง\n`
               + `discipline = ${disc}/100${trendTxt}`
    };
}

// ─── Public: run all rules, return first match (or null) ─────────────────────
const ALL_RULES = [
    highStressRule,
    missedMealRule,
    calmStreakRule,
    welcomeBackRule,
    dailySummaryRule,
    weeklySummaryRule
];

function runRules(snap, memory, todaySummary, weeklyStats) {
    const now = new Date(snap.ts);
    for (const rule of ALL_RULES) {
        const out = rule(snap, memory, now, todaySummary, weeklyStats);
        if (out) return out;
    }
    return null;
}

module.exports = {
    runRules,
    HIGH_THRESHOLD,
    CALM_THRESHOLD,
    // exported for tests
    ALL_RULES
};
