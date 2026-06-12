// journey.js — cozy self-reflection view, same data as the (replaced) doctor view.

(function () {
    'use strict';

    let RANGE = 60;
    const charts = {};

    const $ = (id) => document.getElementById(id);
    const fmt = (v, d) => v == null || isNaN(v) ? '—' : (d != null ? Number(v).toFixed(d) : String(Math.round(v)));
    const fmtTs = (t) => {
        const d = new Date(t * 1000);
        return d.toLocaleDateString('th-TH') + ' ' + d.toTimeString().slice(0, 5);
    };

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    async function getJson(url) {
        try { const r = await fetch(url); return r.ok ? r.json() : null; }
        catch (e) { return null; }
    }

    function makeChart(id, type, datasets, opts = {}) {
        const el = $(id); if (!el) return null;
        return new Chart(el, {
            type,
            data: { datasets },
            options: Object.assign({
                animation: false, responsive: true, maintainAspectRatio: false,
                parsing: false, normalized: true,
                plugins: {
                    legend: {
                        display: opts.legend !== false,
                        labels: { color: '#9c8472', font: { size: 11, family: 'Quicksand' }, boxWidth: 10 }
                    },
                    tooltip: { enabled: true }
                },
                elements: { point: { radius: opts.pointRadius || 3 }, line: { borderWidth: 2, tension: 0.3 } },
                scales: {
                    x: {
                        type: 'time', time: { unit: 'day' },
                        ticks: { color: '#b9a18a', font: { size: 10, family: 'Quicksand' } },
                        grid: { color: 'rgba(155,124,95,.10)' }
                    },
                    y: {
                        ticks: { color: '#b9a18a', font: { size: 10, family: 'Quicksand' } },
                        grid: { color: 'rgba(155,124,95,.10)' },
                        suggestedMin: opts.min, suggestedMax: opts.max
                    }
                }
            }, opts.chartOpts || {})
        });
    }

    function stressColor(avg) {
        if (avg == null) return '#b9a18a';
        if (avg < 35)    return '#59d09a';
        if (avg < 70)    return '#ff9f43';
        return '#ff4d5e';
    }

    // ─── Mochi's reflection (rule-based, picks one based on data) ───────────
    function mochiReflection(daily, episodes, breath) {
        if (!daily || !daily.length) {
            return "ยังเริ่มเก็บข้อมูลนะ มาทำความรู้จักกันก่อน 🐱";
        }
        const inRange = daily.slice(0, RANGE);
        const avgCalm = inRange.reduce((s,d)=>s+(d.calm_pct||0),0) / inRange.length;
        const avgDisc = inRange.reduce((s,d)=>s+(d.discipline_score||0),0) / inRange.length;
        const totalRough = inRange.reduce((s,d)=>s+(d.flare_minutes_total||0),0);
        const totalBreath = inRange.reduce((s,d)=>s+(d.breathing_sessions||0),0);
        const last7 = inRange.slice(0,7), prev7 = inRange.slice(7,14);
        let trend = null;
        if (last7.length >= 3 && prev7.length >= 3) {
            const a = last7.reduce((s,d)=>s+(d.avg_stress||0),0)/last7.length;
            const b = prev7.reduce((s,d)=>s+(d.avg_stress||0),0)/prev7.length;
            trend = a - b;
        }

        // Priority: improvement > regression > high care > low care > breathing habit > default
        if (trend != null && trend < -5) {
            return `*purrs* stress ลดจากสัปดาห์ก่อน ${Math.abs(trend).toFixed(0)} จุด — เธอใจดีกับตัวเองมากขึ้นนะ 🌿`;
        }
        if (trend != null && trend > 5) {
            return `*pads over* สัปดาห์นี้ stress สูงขึ้นนิดนึง อย่าลืมพักหายใจบ้างนะ`;
        }
        if (avgDisc >= 70) {
            return `เก่งมากเลย — ดูแลตัวเองสม่ำเสมอ ${avgDisc.toFixed(0)}/100 *purrs*`;
        }
        if (avgCalm >= 70) {
            return `ส่วนใหญ่ calm ${avgCalm.toFixed(0)}% เลยนะ — ทำอะไรอยู่ก็ทำต่อไป`;
        }
        if (totalBreath === 0) {
            return `ลองชวน Mochi หายใจสักครั้งสิ — บางทีตัวเลขก็ไม่ใช่ทุกอย่าง 🫧`;
        }
        if (totalRough > 60) {
            return `*tail flick* ช่วงเครียดหนักรวม ${totalRough.toFixed(0)} นาที — ลองดูว่าช่วงไหนชอบเกิด แล้วเลี่ยงให้ได้`;
        }
        return `กำลังเก็บข้อมูลเรื่อยๆ ค่อยๆไปด้วยกัน 🐱`;
    }

    // ─── KPIs ────────────────────────────────────────────────────────────────
    function renderKPIs(daily) {
        if (!daily || !daily.length) {
            ['kDays','kCalm','kMeals','kBreath','kRough','kCare','kTrend'].forEach(id => $(id).textContent = '—');
            return;
        }
        const inRange = daily.slice(0, RANGE);
        $('kDays').textContent   = inRange.length;
        $('kCalm').textContent   = fmt(inRange.reduce((s,d)=>s+(d.calm_pct||0),0) / inRange.length, 0) + '%';
        $('kMeals').textContent  = fmt(inRange.reduce((s,d)=>s+(d.meals_count||0),0) / inRange.length, 1);
        $('kBreath').textContent = inRange.reduce((s,d)=>s+(d.breathing_sessions||0),0);
        $('kRough').textContent  = inRange.reduce((s,d)=>s+(d.flare_episodes||0),0);
        $('kCare').textContent   = fmt(inRange.reduce((s,d)=>s+(d.discipline_score||0),0) / inRange.length, 0);

        const last7 = inRange.slice(0, 7), prev7 = inRange.slice(7, 14);
        if (last7.length >= 3 && prev7.length >= 3) {
            const a = last7.reduce((s,d)=>s+(d.avg_stress||0),0)/last7.length;
            const b = prev7.reduce((s,d)=>s+(d.avg_stress||0),0)/prev7.length;
            const delta = a - b;
            $('kTrend').textContent = (delta < 0 ? '↓' : '↑') + ' ' + Math.abs(delta).toFixed(1);
            $('kTrend').style.color = delta < 0 ? '#2a8f5e' : '#c33744';
        } else { $('kTrend').textContent = '—'; }
    }

    // ─── Charts ──────────────────────────────────────────────────────────────
    function renderCharts(daily) {
        const inRange = daily.slice(0, RANGE).reverse();
        const stressPts = inRange.map(d => ({ x: new Date(d.date + 'T12:00').getTime(), y: d.avg_stress }));
        const flarePts  = inRange.map(d => ({ x: new Date(d.date + 'T12:00').getTime(), y: d.avg_flare }));
        const discPts   = inRange.map(d => ({ x: new Date(d.date + 'T12:00').getTime(), y: d.discipline_score }));
        const regPts    = inRange.map(d => ({ x: new Date(d.date + 'T12:00').getTime(), y: (d.meal_regularity || 0) * 100 }));
        const peakPts   = inRange.map(d => ({
            x: new Date(d.date + 'T12:00').getTime(),
            y: d.peak_hour != null ? d.peak_hour : null,
            backgroundColor: stressColor(d.avg_stress)
        }));

        if (charts.daily) charts.daily.destroy();
        charts.daily = makeChart('chDaily', 'line', [
            { label: 'stress เฉลี่ย', data: stressPts, borderColor: '#f08a3c', backgroundColor: 'rgba(240,138,60,.15)', fill: 'origin' },
            { label: 'flare เฉลี่ย',  data: flarePts,  borderColor: '#9b5cff', backgroundColor: 'rgba(155,92,255,.10)', fill: 'origin' }
        ], { min: 0, max: 100, pointRadius: 3 });

        if (charts.peak) charts.peak.destroy();
        charts.peak = makeChart('chPeakHour', 'scatter', [
            {
                label: 'ชั่วโมงที่พีค',
                data: peakPts.filter(p => p.y != null),
                pointBackgroundColor: peakPts.map(p => p.backgroundColor),
                pointBorderColor: peakPts.map(p => p.backgroundColor),
                pointRadius: 7,
                showLine: false
            }
        ], { min: 0, max: 23, legend: false, pointRadius: 7 });

        if (charts.care) charts.care.destroy();
        charts.care = makeChart('chCare', 'line', [
            { label: 'ดูแลตัวเอง',    data: discPts, borderColor: '#59d09a', backgroundColor: 'rgba(89,208,154,.15)', fill: 'origin' },
            { label: 'วินัยกินมื้อ %', data: regPts,  borderColor: '#ff6b8a' }
        ], { min: 0, max: 100, pointRadius: 3 });
    }

    // ─── Tables ──────────────────────────────────────────────────────────────
    function renderEpisodes(eps) {
        const body = $('epTable').querySelector('tbody');
        $('epDays').textContent = RANGE;
        if (!eps || !eps.length) {
            body.innerHTML = '<tr><td colspan="6" class="empty">ยังไม่มีบันทึกช่วงเครียดหนัก 🌿</td></tr>';
            return;
        }
        const trigTH = { missed_meal: 'ลืมกินข้าว', high_stress: 'เครียดสูง', late_night: 'ดึก' };
        body.innerHTML = eps.slice(0, 200).map(e => `
            <tr>
                <td>${fmtTs(e.started_at)}</td>
                <td>${fmt(e.peak_flare, 0)}</td>
                <td>${fmt(e.duration_min, 1)}</td>
                <td><span class="trigger-pill trigger-${e.trigger || 'unknown'}">${trigTH[e.trigger] || '—'}</span></td>
                <td>${fmt(e.hours_empty_stomach, 1)}</td>
                <td>${fmt(e.avg_stress_during, 0)}</td>
            </tr>
        `).join('');
    }

    function renderBreathing(br) {
        const body = $('brTable').querySelector('tbody');
        if (!br || !br.length) {
            body.innerHTML = '<tr><td colspan="5" class="empty">ยังไม่มีการหายใจที่บันทึกไว้ 🫧</td></tr>';
            return;
        }
        body.innerHTML = br.slice(0, 100).map(b => {
            const delta = b.stress_delta;
            const cls = delta == null ? '' : (delta < 0 ? 'delta-good' : 'delta-bad');
            const sign = delta != null && delta > 0 ? '+' : '';
            return `<tr>
                <td>${fmtTs(b.started_at)}</td>
                <td>${b.completed ? '✓' : '—'}</td>
                <td>${fmt(b.stress_before, 0)}</td>
                <td>${fmt(b.stress_after, 0)}</td>
                <td class="${cls}">${delta == null ? '—' : sign + delta.toFixed(1)}</td>
            </tr>`;
        }).join('');
    }

    function renderNotes(notes) {
        const body = $('ntTable').querySelector('tbody');
        if (!notes || !notes.length) {
            body.innerHTML = '<tr><td colspan="4" class="empty">ยังไม่มีบันทึก เริ่มเขียนได้เลย 📝</td></tr>';
            return;
        }
        const typeTH = { symptom: 'อาการ', food_detail: 'อาหาร', mood: 'อารมณ์', medication: 'ยา' };
        body.innerHTML = notes.slice(0, 200).map(n => `
            <tr>
                <td>${fmtTs(n.ts)}</td>
                <td>${typeTH[n.type] || n.type || '—'}</td>
                <td>${n.severity ? '⚠ '.repeat(n.severity).trim() : '—'}</td>
                <td>${escapeHtml(n.text || '')}</td>
            </tr>
        `).join('');
    }

    // ─── CSV export ──────────────────────────────────────────────────────────
    function buildCsvHref(daily) {
        const rows = [['date','avg_stress','peak_stress','peak_hour','calm_pct','elev_pct','high_pct',
                       'avg_flare','max_flare','meals_count','meal_regularity','breathing_sessions',
                       'flare_episodes','flare_minutes_total','discipline_score']];
        daily.forEach(d => rows.push([
            d.date, d.avg_stress, d.peak_stress, d.peak_hour, d.calm_pct, d.elev_pct, d.high_pct,
            d.avg_flare, d.max_flare, d.meals_count, d.meal_regularity, d.breathing_sessions,
            d.flare_episodes, d.flare_minutes_total, d.discipline_score
        ]));
        const csv = rows.map(r => r.map(v => v == null ? '' : (String(v).includes(',') ? `"${v}"` : v)).join(',')).join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        return URL.createObjectURL(blob);
    }

    // ─── Main load ───────────────────────────────────────────────────────────
    async function load() {
        const [daily, eps, br, notes] = await Promise.all([
            getJson(`/api/stress/daily?days=90`),
            getJson(`/api/stress/episodes?days=${RANGE}`),
            getJson(`/api/stress/breathing-sessions?days=${RANGE}`),
            getJson(`/api/stress/notes?days=90`)
        ]);
        $('genTs').textContent = new Date().toLocaleString('th-TH');
        const dailyArr = Array.isArray(daily) ? daily : [];
        $('mochiSay').textContent = mochiReflection(dailyArr, eps, br);
        renderKPIs(dailyArr);
        renderCharts(dailyArr);
        renderEpisodes(Array.isArray(eps) ? eps : []);
        renderBreathing(Array.isArray(br) ? br : []);
        renderNotes(Array.isArray(notes) ? notes : []);
        if (dailyArr.length) {
            const href = buildCsvHref(dailyArr);
            const a = $('csvBtn');
            a.href = href;
            a.download = `mochi-journey-${new Date().toISOString().slice(0,10)}.csv`;
        }
    }

    // ─── Add note form ──────────────────────────────────────────────────────
    document.addEventListener('DOMContentLoaded', () => {
        $('rangeSel').addEventListener('change', (e) => {
            RANGE = Number(e.target.value) || 60;
            load();
        });
        $('noteAddBtn').addEventListener('click', async () => {
            const text = $('noteText').value.trim();
            if (!text) return;
            const type = $('noteType').value;
            const sev = Number($('noteSeverity').value) || null;
            $('noteAddBtn').disabled = true;
            try {
                await fetch('/api/stress/notes', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text, type, severity: sev })
                });
                $('noteText').value = '';
                $('noteSeverity').value = '';
                load();
            } finally { $('noteAddBtn').disabled = false; }
        });
        load();
    });
})();
