// mochi_speech.js — Hybrid Mochi proactive speech, surfaced as a takeover
// of the existing bottom status pill (#petStateBubble).
//
// Why piggyback on the status pill instead of a floating bubble?
//   - The pill already lives at a calm, expected spot under Mochi.
//   - No new layout space, doesn't follow / cover the cat sprite.
//   - User can read Mochi's voice in the same place they read her mood.
//
// Lifecycle:
//   show(text) → swap pill text + .speaking class for BUBBLE_VISIBLE_MS,
//   then fade and dispatch 'mochi:speech-end' so app.js can repaint the
//   default mood text. While speaking, MochiSpeech.isSpeaking() === true
//   so app.js's own status updates don't fight us.

(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const pill = $('petStateBubble');
    if (!pill) return;

    // --- Caps (session-scoped) ----------------------------------------------
    const SESSION_CAP_LLM   = 12;        // max LLM calls per page load
    const MIN_GAP_LLM_MS    = 60_000;    // never call LLM more than once per 60s
    const BUBBLE_VISIBLE_MS = 9_000;     // pill stays in speaking mode this long
    const IDLE_CHECK_MS     = 90_000;    // poll for idle check-in this often
    const IDLE_THRESHOLD    = 75_000;    // user must be inactive ~75s before check-in
    const STATE_BASE        = '/api/stress/latest';

    let lastLLMTs = 0;
    let llmCallsThisSession = 0;
    let lastShownAt = 0;
    let lastShownText = '';
    let bubbleTimer = null;
    let lastUserActivityTs = Date.now();
    let lastSnapshotKey = '';
    let speakingActive = false;

    // --- Static line pools — fired by client events, no LLM cost ------------
    const STATIC_LINES = {
        meal_logged: [
            'อร่อยม้าย? *purr*',
            'จดให้แล้ว ขอบใจที่บอกนะ 🍱',
            'ดีๆ กินแล้วค่อยทำงานต่อ',
            'อืม กินครบมื้อก็ดีต่อใจ',
            'รับทราบ~ เดี๋ยวจะคอยเตือนมื้อต่อไป'
        ],
        breathe_done: [
            'เก่งมาก ฟิน~ 🫧',
            'หายใจเข้าออกแล้วโลกเบาลงเนอะ',
            'แบบนี้สิ Mochi ก็สบายตามไปด้วย',
            'งานดีมาก พักได้แล้ว'
        ],
        level_up: [
            'เย้ Lv ขึ้นแล้ว! 🎉',
            'Mochi โตขึ้นอีกขั้น มาเล่นด้วยกันสิ',
            'ฟ้าใส ใจฟู ขึ้นเลเวลแล้ว!'
        ],
        action_feed: [
            '*munch munch* ขอบใจน้า',
            'อืม อร่อย *กระดิกหาง*'
        ],
        action_play: [
            'มาเล่นด้วยกัน! *flicks tail*',
            'ของโปรดเหมียวเลย'
        ],
        action_sleep: [
            '*yawns* ขอบใจที่ดูแล',
            'งีบสักหน่อยน่าจะดี อืมมม...'
        ],
        action_clean: [
            'สะอาดเอี่ยม ขอบใจนะ 🧹',
            '*sniffs* หอมขึ้นเยอะ'
        ],
        mood_overwhelmed: [
            'ตัวเลขพุ่งนะ อยู่ด้วยตรงนี้',
            'หายใจช้าๆ ไม่ต้องรีบ',
            'พักสายตาสักนาทีดูมั้ย'
        ],
        mood_calm: [
            'นิ่งๆแบบนี้ดีจัง',
            'ช่วงนี้สวยเลย รักษาไว้นะ',
            '*purrs softly*'
        ]
    };

    function randomLine(category) {
        const pool = STATIC_LINES[category];
        if (!pool || !pool.length) return null;
        return pool[Math.floor(Math.random() * pool.length)];
    }

    // --- Show / hide --------------------------------------------------------
    function show(text) {
        if (!text || typeof text !== 'string') return;
        const clean = text.trim();
        if (!clean) return;
        // Avoid repeating the same line within 30s (feels broken / robotic)
        if (clean === lastShownText && Date.now() - lastShownAt < 30_000) return;
        lastShownText = clean;
        lastShownAt = Date.now();

        // Re-trigger the pop animation on a fresh line even if we were already
        // speaking — kill class first, force reflow, then re-add.
        pill.classList.remove('speaking', 'fading');
        // eslint-disable-next-line no-unused-expressions
        void pill.offsetWidth;
        pill.textContent = clean;
        pill.classList.add('speaking');
        speakingActive = true;

        if (bubbleTimer) clearTimeout(bubbleTimer);
        bubbleTimer = setTimeout(endSpeech, BUBBLE_VISIBLE_MS);
    }

    function endSpeech() {
        if (!speakingActive) return;
        pill.classList.add('fading');
        setTimeout(() => {
            speakingActive = false;
            pill.classList.remove('speaking', 'fading');
            // Let app.js / state pollers repaint the default mood text now
            document.dispatchEvent(new CustomEvent('mochi:speech-end'));
        }, 320);
    }

    // --- LLM trigger w/ caps ------------------------------------------------
    async function fetchLLM(trigger) {
        const now = Date.now();
        if (llmCallsThisSession >= SESSION_CAP_LLM) return null;
        if (now - lastLLMTs < MIN_GAP_LLM_MS) return null;
        lastLLMTs = now;
        llmCallsThisSession++;
        try {
            const r = await fetch('/api/mochi/say?trigger=' + encodeURIComponent(trigger));
            if (!r.ok) return null;
            const data = await r.json();
            return (data && data.text) ? String(data.text) : null;
        } catch (e) {
            return null;
        }
    }

    async function tryLLMOrFallback(trigger, fallbackCategory) {
        const text = await fetchLLM(trigger);
        if (text) { show(text); return; }
        const fallback = randomLine(fallbackCategory);
        if (fallback) show(fallback);
    }

    // --- Idle check-in: every IDLE_CHECK_MS, if user is idle AND state
    //     changed since last bubble, ask Mochi to comment.
    async function maybeIdleCheckIn() {
        const idleFor = Date.now() - lastUserActivityTs;
        if (idleFor < IDLE_THRESHOLD) return;
        if (speakingActive) return;     // don't stack lines

        let snapKey = '';
        try {
            const r = await fetch(STATE_BASE);
            if (r.ok) {
                const j = await r.json();
                // Coarse fingerprint — state bucket + meal hour-bin is enough
                snapKey = String(j.state || '') + '|' + String(Math.round((j.hours_since_meal || 0) * 2));
            }
        } catch (e) { /* offline = quiet */ }
        if (!snapKey || snapKey === lastSnapshotKey) return;
        lastSnapshotKey = snapKey;
        await tryLLMOrFallback('idle', 'mood_calm');
    }

    // --- Public API for app.js / stress.js / breathe.js ---------------------
    window.MochiSpeech = {
        show: show,
        say: function (category) {
            const line = randomLine(category);
            if (line) show(line);
        },
        ask: function (trigger) { return tryLLMOrFallback(trigger, 'mood_calm'); },
        isSpeaking: function () { return speakingActive; }
    };

    // CustomEvent bridge — easier for legacy code to fire without coupling:
    //   document.dispatchEvent(new CustomEvent('mochi:speak', {detail: {category: 'meal_logged'}}))
    //   document.dispatchEvent(new CustomEvent('mochi:speak', {detail: {text: 'ฮัลโหล'}}))
    document.addEventListener('mochi:speak', (ev) => {
        const d = (ev && ev.detail) || {};
        if (d.text) show(d.text);
        else if (d.category) {
            const line = randomLine(d.category);
            if (line) show(line);
        }
    });

    // --- Track user activity for idle detection -----------------------------
    ['mousemove', 'click', 'keydown', 'touchstart', 'scroll'].forEach((evt) => {
        document.addEventListener(evt, () => { lastUserActivityTs = Date.now(); }, { passive: true });
    });

    // --- Boot: page-load greeting + start idle ticker -----------------------
    function start() {
        // Defer ~1.2s so the layout settles + first stress fetch lands
        setTimeout(() => { tryLLMOrFallback('greeting', 'mood_calm'); }, 1200);
        setInterval(maybeIdleCheckIn, IDLE_CHECK_MS);
    }
    if (document.readyState === 'complete' || document.readyState === 'interactive') start();
    else window.addEventListener('DOMContentLoaded', start);
})();
