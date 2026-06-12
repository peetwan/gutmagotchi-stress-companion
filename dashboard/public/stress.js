// stress.js — front-end half of the LEFT panels (Stress Insights + Food Log)
// and the mobile bottom-tab navigation.
//
// All HTTP calls go to /api/stress/* on this Express server, which proxies the
// real UNO Q Stress_Detector dashboard on port 8080. That keeps the browser
// fully same-origin and works whether the stress box is local or remote.

(function () {
    'use strict';

    const STATE_TINT = {
        Calm:     '#59d09a',
        Elevated: '#ff9f43',
        High:     '#ff4d5e'
    };
    const STATE_BG = {
        Calm:     'rgba(89, 208, 154, 0.16)',
        Elevated: 'rgba(255, 159, 67, 0.18)',
        High:     'rgba(255, 77, 94, 0.18)'
    };
    const MEAL_EMOJI = { snack: '🍪', light: '🥗', full: '🍱' };

    let rangeSec = 300;
    let charts = {};

    // ----- chart helpers ----------------------------------------------------
    function mkChart(canvasId, datasets, opts) {
        opts = opts || {};
        if (typeof Chart === 'undefined') {
            return { data: { datasets }, update: function () {}, resize: function () {}, options: { scales: { x: { time: {} } } } };
        }
        const el = document.getElementById(canvasId);
        if (!el) return { data: { datasets }, update: function () {}, resize: function () {} };
        return new Chart(el, {
            type: 'line',
            data: { datasets },
            options: {
                animation: false,
                responsive: true,
                maintainAspectRatio: false,
                parsing: false,
                normalized: true,
                plugins: {
                    legend: {
                        display: opts.legend !== false,
                        labels: { color: '#9c8472', boxWidth: 10, font: { size: 10, family: 'Quicksand' } }
                    },
                    tooltip: { enabled: false }
                },
                elements: { point: { radius: 0 }, line: { borderWidth: 2, tension: 0.28 } },
                scales: {
                    x: {
                        type: 'time',
                        time: { unit: rangeSec <= 900 ? 'minute' : 'hour' },
                        ticks: { color: '#b9a18a', font: { size: 10, family: 'Quicksand' } },
                        grid: { color: 'rgba(155, 124, 95, 0.12)' }
                    },
                    y: {
                        ticks: { color: '#b9a18a', font: { size: 10, family: 'Quicksand' } },
                        grid: { color: 'rgba(155, 124, 95, 0.12)' },
                        suggestedMin: opts.min,
                        suggestedMax: opts.max
                    }
                }
            }
        });
    }

    function pairs(t, v, scale) {
        scale = scale || 1;
        const out = [];
        if (!t || !v) return out;
        for (let i = 0; i < t.length; i++) {
            out.push({ x: t[i] * 1000, y: (v[i] || 0) * scale });
        }
        return out;
    }

    function setSeries(chart, datasets) {
        datasets.forEach(function (d, i) {
            if (chart.data && chart.data.datasets[i]) chart.data.datasets[i].data = d;
        });
        if (chart.options && chart.options.scales && chart.options.scales.x && chart.options.scales.x.time) {
            chart.options.scales.x.time.unit = rangeSec <= 900 ? 'minute' : 'hour';
        }
        if (chart.update) chart.update('none');
    }

    function resizeChartsSoon() {
        // Chart.js doesn't always re-measure correctly when a parent goes from
        // display:none → flex (canvas backing store dimensions go stale). Wait a
        // frame for layout, then poke every chart.
        requestAnimationFrame(function () {
            Object.keys(charts).forEach(function (k) {
                if (charts[k] && typeof charts[k].resize === 'function') {
                    try { charts[k].resize(); } catch (e) { /* ignore */ }
                }
            });
        });
    }

    // ----- DOM helpers ------------------------------------------------------
    function $(id) { return document.getElementById(id); }
    function setText(id, t) { const e = $(id); if (e) e.textContent = t; }

    function fmt(v, digits) {
        if (v === null || v === undefined || isNaN(v)) return '—';
        const n = Number(v);
        return digits != null ? n.toFixed(digits) : String(Math.round(n));
    }

    function hhmm(d) {
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function humanAgo(seconds) {
        if (!isFinite(seconds) || seconds < 0) return '—';
        if (seconds < 60)    return 'just now';
        if (seconds < 3600)  return Math.round(seconds / 60) + ' min ago';
        const h = Math.floor(seconds / 3600);
        const m = Math.round((seconds % 3600) / 60);
        return (m && h < 6) ? (h + 'h ' + m + 'm ago') : (h + 'h ago');
    }

    function parseMealMeta(meta) {
        // events.meta looks like "snack (via dashboard)" or just "snack"
        const m = String(meta || '').match(/^\s*([a-z]+)\s*(?:\(via\s+([^)]+)\))?/i);
        if (!m) return { size: '', source: '' };
        return { size: (m[1] || '').toLowerCase(), source: (m[2] || '').toLowerCase() };
    }

    // ----- link status ------------------------------------------------------
    function updateLink(linked, label) {
        const dot = $('stressLinkDot');
        const lbl = $('stressLinkLabel');
        if (dot) dot.classList.toggle('on', !!linked);
        if (lbl) lbl.textContent = label;
    }

    // Thai-friendly "X ที่ผ่านมา" for the wellness hero card.
    function thaiAgo(seconds) {
        if (!isFinite(seconds) || seconds < 0) return 'เมื่อสักครู่';
        if (seconds < 60)    return 'เมื่อสักครู่';
        if (seconds < 3600)  return Math.round(seconds / 60) + ' นาทีที่แล้ว';
        const h = Math.floor(seconds / 3600);
        const m = Math.round((seconds % 3600) / 60);
        if (h < 6 && m) return h + ' ชม. ' + m + ' นาทีที่แล้ว';
        return h + ' ชั่วโมงที่แล้ว';
    }

    // ----- Food Log: wellness hero + dot-timeline history -------------------
    function renderFoodLog(latest, events) {
        const meals = (events || []).filter(function (e) { return e && e.type === 'meal'; });

        const lastEvent = meals.length ? meals[0] : null;  // newest-first
        let sinceSec = null;
        let lastSize = '';
        let lastEventTime = null;
        if (lastEvent) {
            sinceSec = Date.now() / 1000 - Number(lastEvent.t || 0);
            lastSize = parseMealMeta(lastEvent.meta).size;
            lastEventTime = new Date(lastEvent.t * 1000);
        } else if (latest && typeof latest.hours_since_meal === 'number') {
            sinceSec = latest.hours_since_meal * 3600;
        }

        // Hero — friendly Thai
        const heroIco = $('lmhIco');
        if (sinceSec == null) {
            setText('lmSince', 'ยังไม่ได้กินวันนี้');
            setText('lmKind',  'แตะปุ่มข้างล่างเพื่อบันทึกมื้อแรกได้เลย');
            if (heroIco) heroIco.textContent = '🍽️';
        } else {
            setText('lmSince', 'Mochi กินครั้งสุดท้าย ' + thaiAgo(sinceSec));
            if (lastSize && lastEventTime) {
                setText('lmKind', hhmm(lastEventTime) + ' · ' + lastSize + ' meal');
                if (heroIco) heroIco.textContent = MEAL_EMOJI[lastSize] || '🍽️';
            } else {
                setText('lmKind', 'จากเวลาปกติที่คุณกิน');
                if (heroIco) heroIco.textContent = '🍽️';
            }
        }

        // Next-meal nudge — Mochi suggests when to eat next based on digest_h.
        // Digest table fallback if brain hasn't supplied it: snack 2h, light 3.5h, full 5h.
        const DIGEST_FALLBACK = { snack: 2, light: 3.5, full: 5 };
        const digestH = (latest && typeof latest.digest_h === 'number' && latest.digest_h > 0)
            ? latest.digest_h
            : (DIGEST_FALLBACK[lastSize] || 3.5);
        let nextStamp = null;
        if (lastEventTime) {
            nextStamp = new Date(lastEventTime.getTime() + digestH * 3600 * 1000);
        } else if (sinceSec == null) {
            // No meal yet — suggest something in the next ~1h
            nextStamp = new Date(Date.now() + 60 * 60 * 1000);
        }
        if (nextStamp) {
            const nowMs = Date.now();
            const diffMin = (nextStamp.getTime() - nowMs) / 60000;
            let msg;
            if (diffMin <= -90) {
                msg = '⏰ เลยเวลามาแล้ว ลองกินอะไรเบาๆ ก่อนได้นะ';
            } else if (diffMin <= 0) {
                msg = '🍽️ ถึงเวลามื้อต่อไปแล้ว Mochi เป็นห่วง~';
            } else {
                msg = '💭 Mochi อยากให้คุณกินมื้อต่อไปประมาณ ' + hhmm(nextStamp) + ' นะ';
            }
            setText('lmhNext', msg);
        } else {
            setText('lmhNext', '');
        }

        // Today's meals — dot-timeline, no source labels
        const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
        const todayMeals = meals.filter(function (e) { return e.t * 1000 >= startOfDay.getTime(); });
        setText('todayCount', todayMeals.length + ' มื้อ');
        const histEl = $('mealHistory');
        if (histEl) {
            if (!todayMeals.length) {
                histEl.innerHTML = '<div class="ev-empty">ยังไม่มีมื้ออาหารวันนี้</div>';
            } else {
                histEl.innerHTML = todayMeals.slice(0, 20).map(function (e) {
                    const parsed = parseMealMeta(e.meta);
                    const size = parsed.size || 'meal';
                    const ico  = MEAL_EMOJI[size] || '🍽️';
                    const time = hhmm(new Date(e.t * 1000));
                    return '<div class="mh mh-' + size + '">'
                         +   '<span class="mh-dot"></span>'
                         +   '<span class="mh-time">' + time + '</span>'
                         +   '<span class="mh-ico">'  + ico  + '</span>'
                         +   '<span class="mh-size">' + size + '</span>'
                         + '</div>';
                }).join('');
            }
        }
    }

    // ----- "What Mochi sees" friendly cue cards -----------------------------
    function setCue(id, title, sub, alert) {
        const root = document.getElementById('cue' + id);
        const t = document.getElementById('cue' + id + 'Title');
        const s = document.getElementById('cue' + id + 'Sub');
        if (t) t.textContent = title;
        if (s) s.textContent = sub;
        if (root) root.classList.toggle('alert', !!alert);
    }

    function renderCues(frame, nano) {
        // distance → posture: close <300mm, ok 300-650, away >650/0
        const d = Number(frame && frame.dist_mean) || 0;
        if (d === 0) {
            setCue('Posture', 'Away from desk', 'no target seen', false);
        } else if (d < 300) {
            setCue('Posture', 'Leaning in close', d.toFixed(0) + ' mm', true);
        } else if (d <= 650) {
            setCue('Posture', 'Good posture', d.toFixed(0) + ' mm', false);
        } else {
            setCue('Posture', 'Sitting back', d.toFixed(0) + ' mm', false);
        }

        // IMU vib → movement
        const v = Number(frame && frame.vib) || 0;
        if (v < 0.005)       setCue('Motion', 'Sitting still', v.toFixed(3) + ' g', false);
        else if (v < 0.05)   setCue('Motion', 'Light fidget', v.toFixed(3) + ' g', false);
        else                  setCue('Motion', 'Restless', v.toFixed(3) + ' g', true);

        // Respiration rate → breathing
        const r = Number(frame && frame.resp_rate) || 0;
        if (r === 0)         setCue('Breath', 'Not measured', '— bpm', false);
        else if (r < 10)     setCue('Breath', 'Slow & deep', r.toFixed(0) + ' bpm', false);
        else if (r <= 20)    setCue('Breath', 'Calm rhythm', r.toFixed(0) + ' bpm', false);
        else if (r <= 28)    setCue('Breath', 'Faster than usual', r.toFixed(0) + ' bpm', false);
        else                  setCue('Breath', 'Very fast', r.toFixed(0) + ' bpm', true);

        // Nano voice rms → voice activity
        const rms = Number(nano && nano.rms) || 0;
        if (rms === 0)       setCue('Voice', 'Not measured', '—', false);
        else if (rms < 50)   setCue('Voice', 'Quiet', 'background hum', false);
        else if (rms < 200)  setCue('Voice', 'Soft speech', 'gentle voices', false);
        else if (rms < 500)  setCue('Voice', 'Normal speech', 'normal voice', false);
        else                  setCue('Voice', 'Loud / animated', 'louder than usual', false);

        // Temp + Humidity → room comfort
        const t = Number(frame && frame.temp) || 0;
        const h = Number(frame && frame.hum)  || 0;
        if (t === 0)         setCue('Room', 'Not measured', '—', false);
        else if (t > 30)     setCue('Room', 'Warm room', t.toFixed(1) + '°C · ' + h.toFixed(0) + '% hum', true);
        else if (t < 20)     setCue('Room', 'Cool room',  t.toFixed(1) + '°C · ' + h.toFixed(0) + '% hum', false);
        else                  setCue('Room', 'Cozy room',  t.toFixed(1) + '°C · ' + h.toFixed(0) + '% hum', false);

        // Presence (boolean from brain)
        const p = (frame && frame.presence) === 1;
        setCue('Presence', p ? "You're here" : 'No one detected', p ? 'sensors see you' : 'idle', !p);
    }

    // ----- Today's summary (Calm/Elev/High %, best+worst hour, meals) -------
    function renderTodaySummary(series, events) {
        if (!series || !Array.isArray(series.t) || series.t.length === 0) {
            ['Calm','Elev','High'].forEach(function (k) {
                const el = document.getElementById('tbar' + k); if (el) el.style.width = '0%';
                const lg = document.getElementById('tleg' + k); if (lg) lg.textContent = k + ' 0%';
            });
            setText('tBest', '—'); setText('tWorst', '—'); setText('tMeals', '0');
            setText('todaySub', 'no data yet');
            return;
        }

        // Bucket every sample by stress threshold + by hour
        const buckets = [0, 0, 0];          // calm / elev / high
        const hourSum = {};                  // hour → [sum, count]
        for (let i = 0; i < series.t.length; i++) {
            const s = Number(series.stress[i]);
            if (!isFinite(s)) continue;
            if (s < 35)      buckets[0]++;
            else if (s < 70) buckets[1]++;
            else              buckets[2]++;
            const hr = new Date(series.t[i] * 1000).getHours();
            if (!hourSum[hr]) hourSum[hr] = [0, 0];
            hourSum[hr][0] += s; hourSum[hr][1] += 1;
        }
        const total = buckets[0] + buckets[1] + buckets[2];
        const pct = total ? buckets.map(function (b) { return (b / total) * 100; }) : [0, 0, 0];

        ['Calm','Elev','High'].forEach(function (k, i) {
            const el = document.getElementById('tbar' + k); if (el) el.style.width = pct[i].toFixed(1) + '%';
            const lg = document.getElementById('tleg' + k); if (lg) lg.textContent = k + ' ' + pct[i].toFixed(0) + '%';
        });

        // Best / worst hour
        let bestHr = null, worstHr = null, bestAvg = Infinity, worstAvg = -Infinity;
        Object.keys(hourSum).forEach(function (h) {
            const avg = hourSum[h][0] / hourSum[h][1];
            if (avg < bestAvg) { bestAvg = avg; bestHr = h; }
            if (avg > worstAvg) { worstAvg = avg; worstHr = h; }
        });
        setText('tBest',  bestHr  != null ? String(bestHr).padStart(2,'0') + ':00 (' + bestAvg.toFixed(0)  + ')' : '—');
        setText('tWorst', worstHr != null ? String(worstHr).padStart(2,'0') + ':00 (' + worstAvg.toFixed(0) + ')' : '—');

        // Meal count today
        const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
        const meals = (events || []).filter(function (e) {
            return e && e.type === 'meal' && (e.t * 1000) >= startOfDay.getTime();
        });
        setText('tMeals', String(meals.length));

        // Subline — short narrative summary
        const winLabel = rangeSec >= 3600 ? (Math.round(rangeSec/3600) + 'h') : (Math.round(rangeSec/60) + 'm');
        setText('todaySub', 'last ' + winLabel + ' · ' + total + ' samples');
    }

    // ----- live tick --------------------------------------------------------
    async function tick() {
        let latest = {}, series = {}, raws = {}, events = [], link = {};
        try {
            const [a, b, c, d, e] = await Promise.all([
                fetch('/api/stress/latest').then(function (r) { return r.json(); }).catch(function () { return {}; }),
                fetch('/api/stress/series?s=' + rangeSec).then(function (r) { return r.json(); }).catch(function () { return {}; }),
                fetch('/api/stress/raw?s=' + rangeSec).then(function (r) { return r.json(); }).catch(function () { return {}; }),
                fetch('/api/stress/events').then(function (r) { return r.json(); }).catch(function () { return []; }),
                fetch('/api/stress/link').then(function (r) { return r.json(); }).catch(function () { return {}; })
            ]);
            latest = a || {};
            series = b || {};
            raws   = c || {};
            events = Array.isArray(d) ? d : [];
            link   = e || {};
        } catch (err) {
            // keep the dashboard usable even on a network blip
        }

        // Link status
        if (latest && latest._offline) {
            updateLink(false, 'offline');
        } else {
            updateLink(!!link.linked, link.linked ? 'live · UNO Q' : 'waiting');
        }

        // Hero
        const stress = (latest && latest.stress != null) ? Number(latest.stress) : null;
        const state  = (latest && latest.state) || '—';
        const cons   = (latest && latest.consensus != null) ? Number(latest.consensus) : null;
        const flare  = (latest && latest.flare != null) ? Number(latest.flare) : null;
        const anom   = (latest && latest.anomaly_score != null) ? Number(latest.anomaly_score) : null;

        setText('stressIndex', stress == null ? '—' : Math.round(stress));
        const stateEl = $('stressState');
        if (stateEl) {
            stateEl.textContent = state || '—';
            const tint = STATE_TINT[state] || '#b9a18a';
            stateEl.style.background = STATE_BG[state] || 'rgba(155, 124, 95, 0.18)';
            stateEl.style.color = tint;
        }
        const heroVal = $('stressIndex');
        if (heroVal) heroVal.style.color = STATE_TINT[state] || '#5b4636';

        setText('anomalyVal',  anom  == null ? '—' : anom.toFixed(2));
        setText('consensusVal', cons == null ? '—' : cons.toFixed(2));
        setText('flareVal',    flare == null ? '—' : Math.round(flare));

        // "What Mochi sees" — friendly labels with raw value as secondary text
        const rich  = (latest && latest._rich) || {};
        const frame = rich.frame || {};
        const nano  = rich.nano  || {};
        renderCues(frame, nano);

        // Today's summary
        renderTodaySummary(series, events);

        // SNR bars
        const snr = rich.snr || {};
        const snrEl = $('snrBars');
        if (snrEl) {
            // behavior channel disabled in brain (v1.20) — features still compute
            // but weight=0, so we hide it here too to avoid misleading viewers.
            const channels = ['voice', 'respiration', 'motion', 'posture'];
            snrEl.innerHTML = channels.map(function (ch) {
                const v   = (typeof snr[ch] === 'number') ? snr[ch] : 1.0;
                const pct = Math.max(2, Math.min(100, (v / 1.5) * 100));
                const low = v < 0.7;
                return '<div class="snr-bar">'
                     +   '<div class="snr-name">' + ch + '</div>'
                     +   '<div class="snr-track"><div class="snr-fill' + (low ? ' low' : '') + '" style="width:' + pct.toFixed(0) + '%"></div></div>'
                     +   '<div class="snr-val">' + v.toFixed(2) + '</div>'
                     + '</div>';
            }).join('');
        }

        // Time-series
        if (charts.stress)  setSeries(charts.stress,   [pairs(series.t, series.stress)]);
        if (charts.channels && series.channels) {
            // behavior intentionally not plotted — weight=0 in brain (v1.20)
            setSeries(charts.channels, [
                pairs(series.t, series.channels.voice),
                pairs(series.t, series.channels.respiration),
                pairs(series.t, series.channels.motion),
                pairs(series.t, series.channels.posture)
            ]);
        }

        // Activity feed — modern card style with icon, title, relative time
        const evEl = $('eventsList');
        if (evEl) {
            if (!events || events.length === 0) {
                evEl.innerHTML = '<div class="ev-empty">ยังไม่มี activity วันนี้</div>';
            } else {
                evEl.innerHTML = events.slice(0, 20).map(function (e) {
                    const date = new Date(e.t * 1000);
                    const clockTime = hhmm(date);
                    const relTime = humanAgo((Date.now() - e.t * 1000) / 1000);
                    const cls = { meal: 'meal', high_entered: 'episode', flare_nudge: 'nudge' }[e.type] || 'evt';

                    // Per-type icon + friendly title (instead of ABC pill).
                    // Meal title also surfaces size + source so users don't
                    // have to parse "snack (via dashboard)" themselves.
                    let icon = '✨', title = (e.type || 'event').replace(/_/g, ' '), meta = e.meta || '';
                    if (e.type === 'meal') {
                        const parsed = parseMealMeta(e.meta);
                        icon = MEAL_EMOJI[parsed.size] || '🍱';
                        title = parsed.size
                            ? (parsed.size.charAt(0).toUpperCase() + parsed.size.slice(1)) + ' meal logged'
                            : 'Meal logged';
                        meta = relTime + (parsed.source ? ' · via ' + parsed.source : '');
                    } else if (e.type === 'high_entered') {
                        icon = '🚨';
                        title = 'Tension peaked — High zone';
                        meta = relTime;
                    } else if (e.type === 'flare_nudge') {
                        icon = '💭';
                        title = 'Suggested a breathing break';
                        meta = relTime;
                    } else {
                        meta = relTime + (e.meta ? ' · ' + e.meta : '');
                    }

                    return '<div class="ev ' + cls + '" title="' + clockTime + '">'
                         +   '<span class="ev-icon">' + icon + '</span>'
                         +   '<div class="ev-body">'
                         +     '<div class="ev-title">' + title + '</div>'
                         +     '<div class="ev-meta">' + meta + '</div>'
                         +   '</div>'
                         +   '<span class="ev-clock">' + clockTime + '</span>'
                         + '</div>';
                }).join('');
            }
        }

        // Food Log tab content (last meal + history)
        renderFoodLog(latest, events);
    }

    // ----- bottom tabs (mobile-only UX, no-op on desktop) -------------------
    const TAB_STORAGE_KEY = 'realdashboard.tab';
    function setTab(name) {
        const valid = ['mochi', 'dash', 'log'];
        if (!valid.includes(name)) name = 'mochi';
        const stage = document.querySelector('.stage');
        if (stage) stage.dataset.tab = name;

        document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('is-active'); });
        const activeMap = { mochi: '.panel-mochi', dash: '.panel-dash', log: '.panel-log' };
        const active = document.querySelector(activeMap[name]);
        if (active) active.classList.add('is-active');

        document.querySelectorAll('.tabbar .tab').forEach(function (t) {
            t.classList.toggle('active', t.dataset.tab === name);
            t.setAttribute('aria-current', t.dataset.tab === name ? 'page' : 'false');
        });

        try { localStorage.setItem(TAB_STORAGE_KEY, name); } catch (e) { /* private mode */ }

        // Chart.js needs a kick after coming back from display:none
        resizeChartsSoon();
        // Keep page scrolled at the top of the new panel — Mochi is the only
        // sticky one anyway; tabs feel snappier this way.
        window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
    }

    // ----- boot -------------------------------------------------------------
    window.addEventListener('DOMContentLoaded', function () {
        charts.stress = mkChart('chStress', [
            { label: 'tension', data: [], borderColor: '#f08a3c', backgroundColor: 'rgba(240, 138, 60, 0.18)', fill: 'origin' }
        ], { min: 0, max: 100, legend: false });

        charts.channels = mkChart('chChannels', [
            { label: 'voice',       data: [], borderColor: '#ff6b8a' },
            { label: 'respiration', data: [], borderColor: '#59d09a' },
            { label: 'motion',      data: [], borderColor: '#ff9f43' },
            { label: 'posture',     data: [], borderColor: '#54c9f2' }
        ], { min: -3, max: 3 });

        // Range toggle (window picker)
        const picker = document.getElementById('rangePicker');
        if (picker) {
            picker.addEventListener('click', function (e) {
                if (e.target.tagName !== 'BUTTON') return;
                picker.querySelectorAll('button').forEach(function (b) { b.classList.remove('active'); });
                e.target.classList.add('active');
                rangeSec = parseInt(e.target.dataset.s, 10);
                tick();
            });
        }

        // Meal log buttons → POST /api/stress/meal → dashboard.py inserts into
        // meal_log → brain drains next tick and recalculates flare risk.
        const mealStatus = document.getElementById('mealStatus');
        let mealStatusTimer = null;
        function showMealStatus(text, cls) {
            if (!mealStatus) return;
            mealStatus.textContent = text;
            mealStatus.className = 'meal-status' + (cls ? ' ' + cls : '');
            if (mealStatusTimer) clearTimeout(mealStatusTimer);
            if (cls === 'ok' || cls === 'err') {
                mealStatusTimer = setTimeout(function () {
                    mealStatus.textContent = '';
                    mealStatus.className = 'meal-status';
                }, 4000);
            }
        }
        document.querySelectorAll('.meal-btn').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                const size = btn.dataset.size;
                if (!size) return;
                btn.disabled = true;
                showMealStatus('Logging ' + size + '…', 'send');
                try {
                    const res = await fetch('/api/stress/meal', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ size: size })
                    });
                    const data = await res.json().catch(function () { return {}; });
                    if (res.ok && data && data.ok) {
                        btn.classList.add('sent');
                        setTimeout(function () { btn.classList.remove('sent'); }, 1500);
                        showMealStatus('บันทึกแล้ว · brain จะคำนวณใหม่ในไม่กี่วินาที', 'ok');
                        if (window.MochiSpeech) window.MochiSpeech.say('meal_logged');
                        // Trigger an immediate refresh so Food Log shows the new meal
                        // without waiting for the 3s tick.
                        setTimeout(tick, 600);
                    } else {
                        const err = (data && data.error) || ('HTTP ' + res.status);
                        showMealStatus('Could not log: ' + err, 'err');
                    }
                } catch (err) {
                    showMealStatus('Network error: ' + (err.message || err), 'err');
                } finally {
                    btn.disabled = false;
                }
            });
        });

        // Bottom tabs
        document.querySelectorAll('.tabbar .tab').forEach(function (t) {
            t.addEventListener('click', function () { setTab(t.dataset.tab); });
        });
        // URL hash wins over localStorage so cross-page deep-links work
        // (e.g. /journey.html → "← Dashboard" sends you back to /#dash).
        let initialTab = 'mochi';
        const hashTab = (location.hash || '').replace('#', '').trim();
        if (['mochi', 'dash', 'log'].includes(hashTab)) {
            initialTab = hashTab;
        } else {
            try {
                const stored = localStorage.getItem(TAB_STORAGE_KEY);
                if (stored && ['mochi', 'dash', 'log'].includes(stored)) initialTab = stored;
            } catch (e) { /* ignore */ }
        }
        setTab(initialTab);

        // Respond to in-page hashchange (back button after deep-link)
        window.addEventListener('hashchange', function () {
            const h = (location.hash || '').replace('#', '').trim();
            if (['mochi', 'dash', 'log'].includes(h)) setTab(h);
        });

        // When the viewport crosses the desktop breakpoint, Chart.js's container
        // dimensions change — give it a poke so the canvas matches.
        let resizeRaf = null;
        window.addEventListener('resize', function () {
            if (resizeRaf) cancelAnimationFrame(resizeRaf);
            resizeRaf = requestAnimationFrame(resizeChartsSoon);
        });

        tick();
        // 1.5s polling — server proxy refreshes at 1Hz, this keeps the UI
        // within ~1-2s of live data while not overwhelming the board.
        setInterval(tick, 1500);
    });
})();
