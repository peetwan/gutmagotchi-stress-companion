// breathe.js — paced-breathing intervention for Mochi.
//
// Box breathing 4-4-4-4 (in / hold / out / hold) × 4 cycles = 64s.
// Soft Web Audio chimes per phase, gentle orb scale, Mochi at the centre.
// On completion calls /api/action SOOTHE so Mochi rewards you for taking the
// minute (happiness +15, focus +20, +5 XP — already wired in state.js).

(function () {
    'use strict';

    const PHASES = [
        { key: 'in',      label: 'Breathe in',  ms: 4000, freq: 440, swell: 'in'  },
        { key: 'holdIn',  label: 'Hold',        ms: 4000, freq: 520, swell: 'hold' },
        { key: 'out',     label: 'Breathe out', ms: 4000, freq: 330, swell: 'out' },
        { key: 'holdOut', label: 'Rest',        ms: 4000, freq: 260, swell: 'hold' }
    ];
    const TOTAL_CYCLES = 4;
    const CYCLE_MS     = PHASES.reduce(function (s, p) { return s + p.ms; }, 0);
    const TOTAL_MS     = CYCLE_MS * TOTAL_CYCLES;

    // ----- DOM ---------------------------------------------------------------
    const overlay = document.getElementById('breatheOverlay');
    const cta     = document.getElementById('breatheCta');
    const ctaSub  = document.getElementById('breatheCtaSub');
    const closeBtn= document.getElementById('breatheClose');
    const skipBtn = document.getElementById('breatheSkip');
    const orb     = document.getElementById('breatheOrb');
    const orbWrap = orb && orb.parentElement;
    const stage   = overlay && overlay.querySelector('.breathe-stage');
    const phaseEl = document.getElementById('breathePhaseLabel');
    const cycleEl = document.getElementById('breatheCycle');
    const timeEl  = document.getElementById('breatheTime');
    const progEl  = document.getElementById('breatheProgressFill');

    if (!overlay || !cta || !orb) return;       // markup missing — bail silently

    // ----- Audio (lazy-init shared synth) -----------------------------------
    let audioCtx = null;
    function ensureAudio() {
        if (!audioCtx) {
            try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
            catch (e) { return null; }
        }
        if (audioCtx.state === 'suspended') {
            audioCtx.resume().catch(function () {});
        }
        return audioCtx;
    }

    function softTone(freq, durationMs, swell) {
        const ctx = ensureAudio();
        if (!ctx) return;
        const now = ctx.currentTime;
        const dur = durationMs / 1000;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);

        // Envelope: gentle swell, no clicks, quiet
        const peak = 0.075;
        if (swell === 'in') {
            gain.gain.setValueAtTime(0.0001, now);
            gain.gain.exponentialRampToValueAtTime(peak, now + dur * 0.65);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
        } else if (swell === 'out') {
            gain.gain.setValueAtTime(0.0001, now);
            gain.gain.exponentialRampToValueAtTime(peak, now + dur * 0.30);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
        } else {
            gain.gain.setValueAtTime(0.0001, now);
            gain.gain.exponentialRampToValueAtTime(peak * 0.45, now + dur * 0.4);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
        }

        // Soft lowpass = warmer texture
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 1400;

        osc.connect(gain); gain.connect(lp); lp.connect(ctx.destination);
        osc.start(now); osc.stop(now + dur + 0.05);
    }

    function doneChime() {
        const ctx = ensureAudio();
        if (!ctx) return;
        // Major 3rd arpeggio (C5 E5 G5) — warm, never sharp
        [523.25, 659.25, 783.99].forEach(function (f, i) {
            setTimeout(function () { softTone(f, 700, 'in'); }, i * 140);
        });
    }

    // ----- Session state -----------------------------------------------------
    let session = null;     // { startedAt, raf, phaseIdx, cycleIdx, phaseTimeout, done }

    function fmtMMSS(ms) {
        const s = Math.max(0, Math.round(ms / 1000));
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    function setPhase(idx, cycle) {
        const phase = PHASES[idx];
        if (phaseEl) phaseEl.textContent = phase.label;
        if (orb) {
            // Sync CSS transition duration to phase duration so the orb glides for
            // the full inhale/exhale rather than snapping.
            orb.style.setProperty('--phase-ms', phase.ms + 'ms');
            orb.classList.remove('phase-in', 'phase-holdIn', 'phase-out', 'phase-holdOut');
            // requestAnimationFrame so the transition picks up the new duration
            requestAnimationFrame(function () { orb.classList.add('phase-' + phase.key); });
        }
        if (cycleEl) cycleEl.textContent = 'Cycle ' + (cycle + 1) + ' of ' + TOTAL_CYCLES;
        softTone(phase.freq, phase.ms, phase.swell);
    }

    function scheduleNext() {
        if (!session) return;
        const phase = PHASES[session.phaseIdx];
        session.phaseTimeout = setTimeout(function () {
            if (!session) return;
            session.phaseIdx += 1;
            if (session.phaseIdx >= PHASES.length) {
                session.phaseIdx = 0;
                session.cycleIdx += 1;
                if (session.cycleIdx >= TOTAL_CYCLES) {
                    finish(true);
                    return;
                }
            }
            setPhase(session.phaseIdx, session.cycleIdx);
            scheduleNext();
        }, phase.ms);
    }

    function progressTick() {
        if (!session) return;
        const elapsed = Date.now() - session.startedAt;
        const pct = Math.min(100, (elapsed / TOTAL_MS) * 100);
        if (progEl) progEl.style.width = pct.toFixed(1) + '%';
        if (timeEl) timeEl.textContent = fmtMMSS(Math.max(0, TOTAL_MS - elapsed));
        session.raf = requestAnimationFrame(progressTick);
    }

    function open() {
        if (session) return;     // already running
        ensureAudio();
        overlay.hidden = false;
        // Force reflow so the .is-open transition runs
        void overlay.offsetWidth;
        overlay.classList.add('is-open');
        if (orbWrap) orbWrap.classList.add('is-active');
        if (stage) stage.classList.remove('is-done');
        // Snapshot stress at session start for the doctor metric
        _sessionStartAt = Date.now();
        captureStressNow().then(function (v) { _sessionStartStress = v; });

        session = {
            startedAt: Date.now(),
            raf: null,
            phaseIdx: 0,
            cycleIdx: 0,
            phaseTimeout: null,
            done: false
        };
        setPhase(0, 0);
        scheduleNext();
        progressTick();

        document.body.style.overflow = 'hidden';
        document.addEventListener('keydown', onKey);
    }

    function close() {
        overlay.classList.remove('is-open');
        if (orbWrap) orbWrap.classList.remove('is-active');
        if (stage) stage.classList.remove('is-done');
        setTimeout(function () { overlay.hidden = true; }, 360);
        document.body.style.overflow = '';
        document.removeEventListener('keydown', onKey);
    }

    function teardownSession() {
        if (!session) return;
        if (session.raf) cancelAnimationFrame(session.raf);
        if (session.phaseTimeout) clearTimeout(session.phaseTimeout);
        session = null;
        if (orb) orb.classList.remove('phase-in', 'phase-holdIn', 'phase-out', 'phase-holdOut');
    }

    function finish(completed) {
        const wasComplete = !!completed;
        teardownSession();

        // Always log the session (even if skipped — useful for compliance)
        if (_sessionStartAt) logBreathingSession(wasComplete);

        if (wasComplete) {
            // Final celebration before closing
            if (stage) stage.classList.add('is-done');
            if (phaseEl) phaseEl.textContent = 'Well done 🥰';
            if (cycleEl) cycleEl.textContent = '';
            if (timeEl) timeEl.textContent = '0:00';
            if (progEl) progEl.style.width = '100%';
            doneChime();
            rewardMochi();
            if (window.MochiSpeech) window.MochiSpeech.say('breathe_done');
            setTimeout(close, 1900);
        } else {
            close();
        }
    }

    function onKey(e) {
        if (e.key === 'Escape') finish(false);
    }

    // ----- Reward Mochi via the existing care-loop action --------------------
    function rewardMochi() {
        // SOOTHE: happiness +15, focus +20, energy -5, XP +5 (state.js)
        fetch('/api/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'SOOTHE' })
        }).then(function (r) { return r.json(); }).then(function (newState) {
            // Keep the Mochi HUD in sync without waiting for the next 1s poll
            if (window.PandaGame && window.PandaGame.updateState) {
                window.PandaGame.updateState(newState);
            }
        }).catch(function () { /* offline is fine */ });
    }

    // Record the session for the doctor view. We snapshot stress at session
    // start (via /api/stress/latest) and at completion, so the delta is
    // captured server-side regardless of when the user opens the report.
    let _sessionStartStress = null;
    let _sessionStartAt = null;
    async function captureStressNow() {
        try {
            const r = await fetch('/api/stress/latest');
            if (!r.ok) return null;
            const d = await r.json();
            return (d && typeof d.stress === 'number') ? d.stress : null;
        } catch (e) { return null; }
    }
    async function logBreathingSession(completed) {
        const stressAfter = await captureStressNow();
        try {
            await fetch('/api/stress/breathing-session', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    started_at: _sessionStartAt / 1000,
                    ended_at: Date.now() / 1000,
                    completed: !!completed,
                    stress_before: _sessionStartStress,
                    stress_after: stressAfter,
                    source: 'realdashboard'
                })
            });
        } catch (e) { /* offline = fine, just no record */ }
    }

    // ----- CTA wiring + urgency hint based on stress level -------------------
    cta.addEventListener('click', open);
    closeBtn.addEventListener('click', function () { finish(false); });
    skipBtn.addEventListener('click', function () { finish(false); });
    overlay.addEventListener('click', function (e) {
        if (e.target === overlay) finish(false);
    });

    // Watch /api/state for stress level — surface a soft pulsing hint when
    // stressed. We poll lightly (3s) so the CTA reacts even if app.js is busy.
    let lastUrge = null;
    async function refreshUrgency() {
        try {
            const r = await fetch('/api/state');
            if (!r.ok) return;
            const s = await r.json();
            const lvl = s && s.wellness && typeof s.wellness.stressLevel === 'number' ? s.wellness.stressLevel : null;
            const urge = lvl != null && lvl >= 1;
            if (urge !== lastUrge) {
                lastUrge = urge;
                cta.classList.toggle('urge', urge);
                if (ctaSub) {
                    ctaSub.textContent = urge
                        ? 'looks like a good moment — tap me'
                        : 'a calm minute together';
                }
            }
        } catch (e) { /* network blip — leave hint as-is */ }
    }
    refreshUrgency();
    setInterval(refreshUrgency, 3000);

    // expose for debugging / manual trigger from console
    window.MochiBreathe = { open: open, close: function () { finish(false); } };
})();
