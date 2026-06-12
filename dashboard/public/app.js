// Tamagotchi Cozy Cabin — UI control deck (single companion: Red Panda).
// Owns audio, REST sync with the Express daemon, and the HUD. The animated pet
// lives in the Phaser scene (game.js); we talk to it via window.PandaGame.

let petState = {
    companion: 'RED_PANDA',
    energy: 100,
    hunger: 0,
    happiness: 100,
    focus: 100,
    level: 1,
    experience: 0,
    isSleeping: false,
    lastUpdateTime: Date.now()
};

// --- Web Audio 8-bit synth ---------------------------------------------------

class WebAudioSynth {
    constructor() {
        this.ctx = null;
    }

    init() {
        if (!this.ctx) {
            this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (this.ctx.state === 'suspended') {
            this.ctx.resume();
        }
    }

    playChirp(startFreq, endFreq, duration, type, volume = 0.3) {
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();

        osc.type = type;
        osc.frequency.setValueAtTime(startFreq, this.ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(endFreq, this.ctx.currentTime + duration);

        gain.gain.setValueAtTime(volume, this.ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, this.ctx.currentTime + duration);

        osc.connect(gain);
        gain.connect(this.ctx.destination);

        osc.start();
        osc.stop(this.ctx.currentTime + duration);
    }

    playFeedChime() {
        this.init();
        this.playChirp(300, 80, 0.06, 'triangle', 0.35);
        setTimeout(() => { this.init(); this.playChirp(250, 70, 0.06, 'triangle', 0.35); }, 120);
        setTimeout(() => { this.init(); this.playChirp(523.25, 783.99, 0.2, 'sine', 0.25); }, 240);
    }

    playPlayChime() {
        this.init();
        const scale = [261.63, 329.63, 392.00, 523.25, 659.25, 783.99];
        scale.forEach((freq, idx) => {
            setTimeout(() => {
                this.init();
                const osc = this.ctx.createOscillator();
                const gain = this.ctx.createGain();
                osc.type = 'triangle';
                osc.frequency.setValueAtTime(freq, this.ctx.currentTime);
                osc.frequency.exponentialRampToValueAtTime(freq * 1.25, this.ctx.currentTime + 0.08);
                gain.gain.setValueAtTime(0.2, this.ctx.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.01, this.ctx.currentTime + 0.08);
                osc.connect(gain);
                gain.connect(this.ctx.destination);
                osc.start();
                osc.stop(this.ctx.currentTime + 0.08);
            }, idx * 60);
        });
    }

    playSootheChime() {
        this.init();
        const now = this.ctx.currentTime;
        const droneOsc = this.ctx.createOscillator();
        const droneGain = this.ctx.createGain();
        droneOsc.type = 'sine';
        droneOsc.frequency.setValueAtTime(110, now);
        droneGain.gain.setValueAtTime(0.01, now);
        droneGain.gain.linearRampToValueAtTime(0.18, now + 2.5);
        droneGain.gain.linearRampToValueAtTime(0.01, now + 5.0);
        droneOsc.connect(droneGain);
        droneGain.connect(this.ctx.destination);
        droneOsc.start();
        droneOsc.stop(now + 5.0);

        const chimes = [440, 554.37, 659.25, 880];
        chimes.forEach((freq, idx) => {
            setTimeout(() => {
                this.init();
                const osc = this.ctx.createOscillator();
                const gain = this.ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(freq, this.ctx.currentTime);
                gain.gain.setValueAtTime(0.1, this.ctx.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + 1.2);
                osc.connect(gain);
                gain.connect(this.ctx.destination);
                osc.start();
                osc.stop(this.ctx.currentTime + 1.2);
            }, idx * 800);
        });
    }

    playSleepChime() {
        this.init();
        const lullaby = [587.33, 523.25, 440.00, 349.23];
        lullaby.forEach((freq, idx) => {
            setTimeout(() => {
                this.init();
                const osc = this.ctx.createOscillator();
                const gain = this.ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(freq, this.ctx.currentTime);
                gain.gain.setValueAtTime(0.12, this.ctx.currentTime);
                gain.gain.linearRampToValueAtTime(0.01, this.ctx.currentTime + 0.8);
                osc.connect(gain);
                gain.connect(this.ctx.destination);
                osc.start();
                osc.stop(this.ctx.currentTime + 0.8);
            }, idx * 400);
        });
    }
}

const synth = new WebAudioSynth();

// --- Logging -----------------------------------------------------------------

function logConsole(type, message) {
    const viewport = document.getElementById('logViewport');
    if (!viewport) return;

    const time = new Date().toLocaleTimeString('en-US', { hour12: false });
    const line = document.createElement('div');
    line.className = 'log-line';

    if (type === 'success') {
        line.classList.add('text-green');
        line.textContent = `[${time}] SUCCESS: ${message}`;
    } else if (type === 'error') {
        line.classList.add('text-red');
        line.textContent = `[${time}] ERROR: ${message}`;
    } else if (type === 'telemetry') {
        line.classList.add('text-orange');
        line.textContent = `[${time}] TELEMETRY: ${message}`;
    } else {
        line.classList.add('text-cyan');
        line.textContent = `[${time}] SYSTEM: ${message}`;
    }

    viewport.appendChild(line);
    viewport.scrollTop = viewport.scrollHeight;
}

// --- REST client -------------------------------------------------------------

async function fetchState() {
    try {
        const response = await fetch('/api/state');
        if (!response.ok) throw new Error('Daemon status failed');
        const data = await response.json();
        updateUIState(data);
    } catch (err) {
        logConsole('error', `Daemon sync failed: ${err.message}`);
    }
}

async function triggerAction(action) {
    try {
        synth.init();
        logConsole('sys', `Sending command ${action} to daemon...`);
        const response = await fetch('/api/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action })
        });

        if (!response.ok) throw new Error(`Action ${action} rejected by daemon`);
        const data = await response.json();
        updateUIState(data);
        logConsole('success', `Command ${action} accepted by state daemon.`);

        // Drive the Phaser pet + play the matching jingle.
        window.PandaGame.triggerAnim(action);
        if (action === 'FEED') synth.playFeedChime();
        else if (action === 'PLAY') synth.playPlayChime();
        else if (action === 'SOOTHE') synth.playSootheChime();
        else if (action === 'SLEEP') synth.playSleepChime();

        // Mochi speech — static reaction line for the action
        const speechMap = { FEED: 'action_feed', PLAY: 'action_play', SLEEP: 'action_sleep' };
        if (speechMap[action] && window.MochiSpeech) {
            window.MochiSpeech.say(speechMap[action]);
        }
    } catch (err) {
        logConsole('error', `Action trigger failed: ${err.message}`);
    }
}

// Tell the backend we're using the Red Panda config (default state is otter).
async function ensureCompanion() {
    try {
        const response = await fetch('/api/pet', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ companion: 'RED_PANDA' })
        });
        if (response.ok) updateUIState(await response.json());
    } catch (err) {
        logConsole('error', `Companion init failed: ${err.message}`);
    }
}

// --- HUD sync ----------------------------------------------------------------

function setNeed(barId, valId, rowId, value, isLow) {
    document.getElementById(barId).style.width = `${value}%`;
    document.getElementById(valId).textContent = `${Math.round(value)}%`;
    document.getElementById(rowId).classList.toggle('alert', isLow);
}

// MyoDesk wellness mirror panel: mood chip colour + live tension/blink/posture.
const MOOD_CHIP = {
    content:     { e: '😌', t: 'Calm',       c: '#59d09a' },
    happy:       { e: '🥰', t: 'Happy',      c: '#ff6b8a' },
    tense:       { e: '😬', t: 'Tense',      c: '#ff9f43' },
    overwhelmed: { e: '😣', t: 'Tense',      c: '#ff4d5e' },
    eye_tired:   { e: '😴', t: 'Eye strain', c: '#54c9f2' },
    slouch:      { e: '📏', t: 'Posture',    c: '#9b5cff' }
};

function updateWellnessPanel(state) {
    const m = MOOD_CHIP[state.mood] || MOOD_CHIP.content;
    const chip = document.getElementById('moodChip');
    chip.textContent = `${m.e} ${m.t}`;
    chip.style.background = m.c;

    const w = state.wellness;
    const linked = !!(w && w.updatedAt && (Date.now() - w.updatedAt < 6000));
    const linkDot = document.getElementById('linkDot');
    linkDot.classList.toggle('linked', linked);
    linkDot.textContent = linked ? 'UNO Q' : 'waiting';

    const tEl = document.getElementById('wTension');
    const sEl = document.getElementById('wBlinkRate'); // re-purposed: shows mapped stress level (Calm/Elev./High)
    const pEl = document.getElementById('wPostureVal');
    const bEl = document.getElementById('wBreath');
    // Fidget is intentionally NOT rendered on the dashboard — fidgetScore is
    // still computed and feeds mood derivation in the backend.
    const STRESS_LABEL = { 0: 'Calm', 1: 'Elev.', 2: 'High' };
    const STRESS_COLOR = { 0: '#59d09a', 1: '#ff9f43', 2: '#ff4d5e' };
    const BREATH_LABEL = { 0: 'Hold', 1: 'Calm', 2: 'Active', 3: 'Elev.', 4: 'Heavy' };
    const BREATH_COLOR = { 0: '#9b5cff', 1: '#59d09a', 2: '#54c9f2', 3: '#ff9f43', 4: '#ff4d5e' };
    const POSTURE_COLOR = { close: '#9b5cff', ok: '#59d09a', far: '#54c9f2', unknown: 'var(--ink)' };
    if (w) {
        tEl.textContent = (w.tensionScore != null ? w.tensionScore : '–');
        tEl.style.color = STRESS_COLOR[w.stressLevel] || 'var(--ink)';
        const lvl = (w.stressLevel != null) ? w.stressLevel : null;
        sEl.textContent = (lvl != null) ? STRESS_LABEL[lvl] : '–';
        sEl.style.color = STRESS_COLOR[lvl] || 'var(--ink)';

        // Posture — show distance + 3-state label (Close / OK / Far)
        const pst = w.postureState || (w.postureClose ? 'close' : 'ok');
        const pstLabel = pst === 'close' ? 'Close' : pst === 'far' ? 'Far' : pst === 'unknown' ? '–' : 'OK';
        const pstSuffix = (typeof w.postureDist === 'number') ? ` ${w.postureDist}` : '';
        pEl.textContent = pstLabel + pstSuffix;
        pEl.style.color = POSTURE_COLOR[pst] || 'var(--ink)';
        pEl.title = (typeof w.postureDist === 'number') ? `Distance: ${w.postureDist}mm` : '';

        // Breath — zone label + BPM (e.g. "Calm 18")
        if (bEl) {
            const zone = (typeof w.breathZone === 'number') ? w.breathZone : null;
            const rate = (typeof w.breathRate === 'number') ? w.breathRate : null;
            const irreg = (typeof w.breathIrreg === 'number') ? w.breathIrreg : null;
            if (zone == null && rate == null) {
                bEl.textContent = '–'; bEl.style.color = 'var(--ink)';
            } else {
                const zl = (zone != null) ? BREATH_LABEL[zone] || `Z${zone}` : '';
                const rl = (rate != null) ? Math.round(rate) : '';
                bEl.textContent = (zl && rl) ? `${zl} ${rl}` : (zl || `${rl} bpm`);
                bEl.style.color = (zone != null) ? (BREATH_COLOR[zone] || 'var(--ink)') : 'var(--ink)';
            }
            bEl.title = `Rate ${rate ?? '–'} bpm · Irregularity ${irreg ?? '–'}`;
        }

    } else {
        tEl.textContent = '–'; tEl.style.color = 'var(--ink)';
        sEl.textContent = '–'; sEl.style.color = 'var(--ink)';
        pEl.textContent = '–'; pEl.style.color = 'var(--ink)';
        if (bEl) { bEl.textContent = '–'; bEl.style.color = 'var(--ink)'; }
    }
}

function updateUIState(state) {
    // Detect level-up vs previous state — fires Mochi static line once per level.
    if (petState && state && Number(state.level) > Number(petState.level || 0)) {
        if (window.MochiSpeech) window.MochiSpeech.say('level_up');
    }
    // Detect mood transitions — Mochi pings gently when entering stressed
    // states, and celebrates when recovering from ANY stressed mood
    // (tense/overwhelmed/slouch/eye_tired) to calm (content/happy).
    if (petState && state && state.mood && state.mood !== petState.mood) {
        if (window.MochiSpeech) {
            const STRESSED = ['overwhelmed', 'tense', 'slouch', 'eye_tired'];
            const CALM     = ['content', 'happy'];
            if (state.mood === 'overwhelmed' || state.mood === 'tense') {
                window.MochiSpeech.say('mood_overwhelmed');
            } else if (CALM.includes(state.mood) && STRESSED.includes(petState.mood)) {
                window.MochiSpeech.say('mood_calm');
            }
        }
    }
    petState = state;

    // 🍗 is shown as "fullness" (100 - hunger) so feeding RAISES the bar — intuitive.
    const fullness = Math.round(100 - state.hunger);
    setNeed('barEnergy', 'valEnergy', 'needEnergy', state.energy, state.energy < 20);
    setNeed('barHunger', 'valHunger', 'needHunger', fullness, fullness < 30);
    setNeed('barHappiness', 'valHappiness', 'needHappiness', state.happiness, state.happiness < 30);
    setNeed('barFocus', 'valFocus', 'needFocus', state.focus, state.focus < 20);

    document.getElementById('xpFill').style.width = `${state.experience}%`;
    document.getElementById('hudLevel').textContent = `Lv.${state.level}`;

    // MyoDesk wellness mood leads the bubble (only the meaningful stress states
    // override the care-loop messages; 'content' falls through to normal needs).
    const moodText = {
        happy: 'Feeling great! 🥰',
        tense: 'A little tense… 😬',
        overwhelmed: 'You seem tense 😣',
        eye_tired: 'Rest your eyes 👀',
        slouch: 'Sit back a bit 📏'
    };
    // Mochi's proactive speech takes over the same pill briefly — skip the
    // mood-text refresh while she's mid-sentence to avoid stepping on her line.
    const bubble = document.getElementById('petStateBubble');
    if (!window.MochiSpeech || !window.MochiSpeech.isSpeaking()) {
        if (state.isSleeping) bubble.textContent = 'Sleeping… 💤';
        else if (state.mood && moodText[state.mood]) bubble.textContent = moodText[state.mood];
        else if (state.hunger > 70) bubble.textContent = 'So hungry! 🍗';
        else if (state.energy < 20) bubble.textContent = 'So sleepy… 🥱';
        else if (state.happiness < 30) bubble.textContent = 'Feeling lonely 🥺';
        else bubble.textContent = 'Cozy & calm 🍵';
    }

    updateWellnessPanel(state);

    // Keep the Phaser scene's sleep + mood state in sync.
    window.PandaGame.updateState(state);
}

// Clean up the pet's mess (handled visually in the Phaser scene).
function triggerClean() {
    synth.init();
    window.PandaGame.clean();
}

// --- Tap Mochi to pet ----------------------------------------------------
// Click/tap on the screen → small heart particle, happy animation in the Phaser
// scene, and a server-side PET action that adds +3 happiness and +1 XP.
// Client-side debounce 600ms so mashing doesn't farm XP and a heart spawns
// only once per real tap.

let lastPetAt = 0;
function petMochi(evt) {
    const now = Date.now();
    if (now - lastPetAt < 600) return;
    lastPetAt = now;

    const screen = document.querySelector('.screen');
    if (!screen) return;

    // Heart particle at the tap point (or screen centre if no event)
    const rect = screen.getBoundingClientRect();
    const heart = document.createElement('div');
    heart.className = 'pet-heart';
    heart.textContent = ['❤️','💖','💗','💕'][Math.floor(Math.random()*4)];
    const x = evt ? (evt.clientX - rect.left) : (rect.width / 2);
    const y = evt ? (evt.clientY - rect.top)  : (rect.height / 2);
    heart.style.left = x + 'px';
    heart.style.top  = y + 'px';
    screen.appendChild(heart);
    setTimeout(() => heart.remove(), 1200);

    // Visual reaction in the Phaser scene
    if (window.PandaGame && window.PandaGame.triggerAnim) {
        window.PandaGame.triggerAnim('PLAY');   // reuses the happy hop pose
    }

    // Server-side bump (so it persists, level can rise from petting)
    fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'PET' })
    })
    .then(function (r) { return r.json(); })
    .then(function (data) {
        if (data && !data.error) updateUIState(data);
    })
    .catch(function () { /* offline — heart still flew */ });
}

// --- Visit-a-friend ----------------------------------------------------------
// Demo-only "social" feature — click a friend card to swap the Phaser cat tint
// + mood + preset stats so judges can see how different personalities look.
// Pure client-side: no backend pets, no persistence. Going "back to Mochi"
// resumes the real /api/state poll.

// Each friend uses a real different-colour cat asset (the ToffeeCraft Retro
// Cats AllCats* atlases). `color` maps to the AllCats<Color>.png file loaded
// by game.js preload. `avatarBg` is the soft pastel behind the modal avatar.
const FRIENDS = [
    {
        id: 'bento',
        name: 'Bento',
        color: 'White',                     // AllCatsWhite.png
        blurb: 'Sleepy & cozy · naps all day',
        avatarBg: '#fff0d6',
        mood: 'content',
        sleeping: true,
        bubble: 'Snoozing in the sun 💤',
        stats: { energy: 95, hunger: 18, happiness: 78, focus: 100, level: 8, experience: 42,
                 wellness: { tensionScore: 12, stressLevel: 0, postureClose: false } }
    },
    {
        id: 'pixel',
        name: 'Pixel',
        color: 'GreyWhite',                 // AllCatsGreyWhite.png — tabby
        blurb: 'Hyperactive ball of joy',
        avatarBg: '#ffe6cf',
        mood: 'happy',
        sleeping: false,
        bubble: 'Feeling amazing! 🥰',
        stats: { energy: 88, hunger: 35, happiness: 100, focus: 92, level: 12, experience: 78,
                 wellness: { tensionScore: 8, stressLevel: 0, postureClose: false } }
    },
    {
        id: 'shadow',
        name: 'Shadow',
        color: 'Black',                     // AllCatsBlack.png
        blurb: 'Anxious · needs some care',
        avatarBg: '#dcd5e8',
        mood: 'overwhelmed',
        sleeping: false,
        bubble: 'Everything feels too much 😣',
        stats: { energy: 38, hunger: 78, happiness: 22, focus: 18, level: 3, experience: 12,
                 wellness: { tensionScore: 84, stressLevel: 2, postureClose: true } }
    }
];

let visitingFriend = null;     // when non-null, fetchState skips updateUIState

function setNeedBar(barId, valId, rowId, value, isLow) {
    const bar = document.getElementById(barId);
    const val = document.getElementById(valId);
    const row = document.getElementById(rowId);
    if (bar) bar.style.width = value + '%';
    if (val) val.textContent = Math.round(value) + '%';
    if (row) row.classList.toggle('alert', !!isLow);
}

function renderFriendInUI(friend) {
    const s = friend.stats;
    document.getElementById('hudTitle').textContent = friend.name + ' (visiting)';
    document.getElementById('hudLevel').textContent = 'Lv.' + s.level;
    document.getElementById('petStateBubble').textContent = friend.bubble;
    document.getElementById('xpFill').style.width = s.experience + '%';

    const fullness = Math.round(100 - s.hunger);
    setNeedBar('barEnergy',    'valEnergy',    'needEnergy',    s.energy,    s.energy < 20);
    setNeedBar('barHunger',    'valHunger',    'needHunger',    fullness,    fullness < 30);
    setNeedBar('barHappiness', 'valHappiness', 'needHappiness', s.happiness, s.happiness < 30);
    setNeedBar('barFocus',     'valFocus',     'needFocus',     s.focus,     s.focus < 20);

    // Wellness mirror — show friend's stress as if we were mirroring it
    updateWellnessPanel({ wellness: { ...s.wellness, updatedAt: Date.now() }, mood: friend.mood });

    // Phaser scene — set room tint first (via setMood), THEN swap the cat to
    // the friend's atlas as the last call. setMood + setSleeping both play
    // Mochi-textured animations which would otherwise overwrite our texture
    // swap, so the friend cat MUST be applied last.
    if (window.PandaGame && window.PandaGame.scene) {
        const sc = window.PandaGame.scene;
        if (sc.setMood)     sc.setMood(friend.mood);
        if (sc.setSleeping) sc.setSleeping(false);   // we paint the pose ourselves
        // Stop any wander tween that might fight the texture swap
        if (sc.walkTween) { sc.walkTween.stop(); sc.walkTween = null; }
        if (sc.wanderEvent) { sc.wanderEvent.remove(false); sc.wanderEvent = null; }
        window.PandaGame.setFriendCat(friend.color);
    }

    // Banner + disable Mochi action buttons (visiting is read-only)
    const banner = document.getElementById('visitBanner');
    if (banner) { banner.hidden = false; document.getElementById('vbName').textContent = friend.name; }
    document.querySelectorAll('.controls .btn').forEach(b => { b.disabled = true; b.style.opacity = '0.55'; });
}

function visitFriend(id) {
    const friend = FRIENDS.find(f => f.id === id);
    if (!friend) return;
    visitingFriend = friend;
    closeVisitModal();
    renderFriendInUI(friend);
    logConsole('sys', 'Visiting ' + friend.name + "'s home (preview only)");
}

function goHome() {
    visitingFriend = null;
    const banner = document.getElementById('visitBanner');
    if (banner) banner.hidden = true;
    document.querySelectorAll('.controls .btn').forEach(b => { b.disabled = false; b.style.opacity = ''; });
    if (window.PandaGame) window.PandaGame.setFriendCat(null);  // back to Mochi
    document.getElementById('hudTitle').textContent = 'Mochi';
    fetchState();   // immediately re-pull Mochi's real state
}

function openVisitModal() {
    const modal = document.getElementById('visitModal');
    const grid  = document.getElementById('friendsGrid');
    if (!modal || !grid) return;
    grid.innerHTML = FRIENDS.map(f =>
        '<button class="friend-card" data-id="' + f.id + '">'
        + '<div class="friend-avatar" style="background:' + f.avatarBg + '">'
        +   '<div class="friend-sprite" style="background-image:url(\'assets/RetroCatsPaid/Cats/AllCats' + f.color + '.png\')"></div>'
        + '</div>'
        + '<div class="friend-name">' + f.name + '</div>'
        + '<div class="friend-blurb">' + f.blurb + '</div>'
        + '</button>'
    ).join('');
    grid.querySelectorAll('.friend-card').forEach(card => {
        card.addEventListener('click', () => visitFriend(card.dataset.id));
    });
    modal.hidden = false;
    void modal.offsetWidth;     // force reflow so the transition runs
    modal.classList.add('is-open');
    document.body.style.overflow = 'hidden';
}

function closeVisitModal() {
    const modal = document.getElementById('visitModal');
    if (!modal) return;
    modal.classList.remove('is-open');
    setTimeout(() => { modal.hidden = true; }, 280);
    document.body.style.overflow = '';
}

// --- Unlocks (Phase 5) -------------------------------------------------------
// Hardcoded catalog mapping streak/level milestones → reward items. Each item:
//   • slug          stable id (used for "last seen" diffing)
//   • name (Thai)
//   • requires      { meals?, breathing?, calm?, level? } — any field must be met
//   • asset         Phaser texture key (preloaded in game.js) — null = badge only
//   • place         {x, y, scale} for where to render in the scene (if asset)
//
// When a reward becomes earned, we (a) show toast + confetti, (b) ask game.js
// to render the asset in Mochi's room. "Earned" is computed client-side from
// /api/stress/streaks + /api/state.level — no extra server endpoint needed.

const UNLOCKS_CATALOG = [
    { slug: 'bowl_starter',  name: 'ชามเริ่มต้น',     emoji: '🥣',                requires: {},                       reqText: 'มีตั้งแต่เริ่มต้น',         asset: null },
    { slug: 'toy_blueball',  name: 'ลูกบอลฟ้า',       emoji: '🧶', img: 'assets/RetroCatsPaid/CatItems/CatToys/BlueBall-Sheet.png',      requires: { breathing: 3 },   reqText: 'ฝึกหายใจ 3 วันติด',    asset: 'item_blueball',   place: { x: 670, y: 740, scale: 1.7 } },
    { slug: 'bed_brown',     name: 'เตียงสีน้ำตาล',   emoji: '🛏️', img: 'assets/RetroCatsPaid/CatItems/Beds/CatBedBrown.png',           requires: { meals: 7 },       reqText: 'กินครบ 3 มื้อ 7 วัน',  asset: 'item_bed_brown',  place: { x: 360, y: 740, scale: 1.6 } },
    { slug: 'bed_green',     name: 'เตียงสีเขียว',    emoji: '🌿', img: 'assets/RetroCatsPaid/CatItems/Beds/CatBedGreen.png',           requires: { calm: 7 },        reqText: 'Calm ส่วนใหญ่ 7 วัน',  asset: 'item_bed_green',  place: { x: 260, y: 780, scale: 1.4 } },
    { slug: 'toy_mouse',     name: 'หนูเล่น',         emoji: '🐭', img: 'assets/RetroCatsPaid/CatItems/CatToys/Mouse-Sheet.png',        requires: { breathing: 7 },   reqText: 'ฝึกหายใจ 7 วันติด',    asset: 'item_mouse',      place: { x: 720, y: 765, scale: 1.5 } },
    { slug: 'bed_pink',      name: 'เตียงสีชมพู',     emoji: '💗', img: 'assets/RetroCatsPaid/CatItems/Beds/CatBedPink.png',            requires: { level: 5 },       reqText: 'Mochi Lv.5',          asset: 'item_bed_pink',   place: { x: 200, y: 820, scale: 1.4 } },
    { slug: 'bed_purple',    name: 'เตียงสีม่วง',     emoji: '💜', img: 'assets/RetroCatsPaid/CatItems/Beds/CatBedPurple.png',          requires: { calm: 30 },       reqText: 'Calm ส่วนใหญ่ 30 วัน', asset: 'item_bed_purple', place: { x: 800, y: 820, scale: 1.5 } },
    { slug: 'badge_30_days', name: 'ครบ 30 วัน',      emoji: '🏆',                                                                      requires: { meals: 30 },      reqText: 'กินครบ 3 มื้อ 30 วัน', asset: null },
    { slug: 'badge_lv10',    name: 'ระดับขั้นสูง',    emoji: '👑',                                                                      requires: { level: 10 },      reqText: 'Mochi Lv.10',         asset: null }
];

const UNLOCK_SEEN_KEY    = 'realdashboard.unlocksSeen';
const PLACED_ITEMS_KEY   = 'realdashboard.placedItems';

// One-shot migration: if user has a placedItems blob from an earlier test
// run (when items auto-placed), wipe it on first load of this version so
// the room starts EMPTY for proper demo. Bump RESET_VERSION any time we
// want to force-clear every user's room on next refresh.
const RESET_VERSION = 3;
(function autoMigrate() {
    try {
        const v = parseInt(localStorage.getItem('realdashboard.resetVersion') || '0', 10);
        if (v < RESET_VERSION) {
            localStorage.removeItem(PLACED_ITEMS_KEY);
            localStorage.setItem('realdashboard.resetVersion', String(RESET_VERSION));
            console.log('[mochi] migrated to reset version', RESET_VERSION, '— room cleared');
        }
    } catch (e) {}
})();

function loadUnlockSeen()    { try { return JSON.parse(localStorage.getItem(UNLOCK_SEEN_KEY))    || {}; } catch (e) { return {}; } }
function saveUnlockSeen(o)   { try { localStorage.setItem(UNLOCK_SEEN_KEY,  JSON.stringify(o)); } catch (e) {} }
function loadPlacedItems()   { try { return JSON.parse(localStorage.getItem(PLACED_ITEMS_KEY))   || {}; } catch (e) { return {}; } }
function savePlacedItems(o)  { try { localStorage.setItem(PLACED_ITEMS_KEY, JSON.stringify(o)); } catch (e) {} }
function clearRoom() {
    savePlacedItems({});
    syncSceneWithPlacements();
    const m = document.getElementById('collModal');
    if (m && !m.hidden) renderCollectionModal();
    console.log('[mochi] room cleared');
}

function meetsRequirement(req, ctx) {
    if (!req) return true;
    if (req.meals     && (ctx.meals     || 0) < req.meals)     return false;
    if (req.breathing && (ctx.breathing || 0) < req.breathing) return false;
    if (req.calm      && (ctx.calm      || 0) < req.calm)      return false;
    if (req.level     && (ctx.level     || 1) < req.level)     return false;
    return true;
}

function computeUnlocks(streaks, level) {
    const ctx = {
        meals:     streaks.meals     || 0,
        breathing: streaks.breathing || 0,
        calm:      streaks.calm      || 0,
        level:     level || 1
    };
    return UNLOCKS_CATALOG.map(u => ({ ...u, earned: meetsRequirement(u.requires, ctx) }));
}

function showUnlockToast(name) {
    let host = document.getElementById('toastHost');
    if (!host) {
        host = document.createElement('div');
        host.id = 'toastHost';
        document.body.appendChild(host);
    }
    const t = document.createElement('div');
    t.className = 'unlock-toast';
    t.innerHTML = '<span class="ut-ico">🎁</span><span class="ut-text">ปลดล็อกใหม่!<br><b>' + name + '</b></span>';
    host.appendChild(t);
    setTimeout(() => { t.classList.add('out'); }, 3500);
    setTimeout(() => { t.remove(); }, 4200);
    if (window.confetti) {
        window.confetti({
            particleCount: 60, spread: 70,
            origin: { x: 0.5, y: 0.55 },
            colors: ['#f08a3c','#ff6b8a','#54c9f2','#59d09a','#ffd27a']
        });
    }
}

// Snapshot of latest unlocks list — referenced by modal renderer + place toggle
let _lastUnlocks = [];

function syncSceneWithPlacements() {
    if (!window.PandaGame || !window.PandaGame.setUnlockedItems) return;
    const placed = loadPlacedItems();
    window.PandaGame.setUnlockedItems(
        _lastUnlocks
            .filter(u => u.earned && u.asset && u.place && placed[u.slug])
            .map(u => ({ slug: u.slug, asset: u.asset, x: u.place.x, y: u.place.y, scale: u.place.scale, depth: 2 }))
    );
}

function renderCollectionModal() {
    const grid = document.getElementById('collGrid');
    if (!grid) return;
    const placed = loadPlacedItems();
    grid.innerHTML = _lastUnlocks.map(u => {
        const isPlaceable = u.earned && u.asset;
        const isPlaced = isPlaceable && placed[u.slug];
        const cls = ['coll-card'];
        if (!u.earned) cls.push('locked');
        if (isPlaced) cls.push('placed');
        let imgHtml;
        if (u.img) {
            imgHtml = '<img src="' + u.img + '" alt="' + u.name + '" />';
        } else {
            imgHtml = '<span class="coll-card-emoji">' + u.emoji + '</span>';
        }
        let btn;
        if (!u.earned) {
            btn = '<button class="coll-card-btn" disabled>🔒 ล็อก</button>';
        } else if (!u.asset) {
            btn = '<button class="coll-card-btn" disabled>🏅 badge</button>';
        } else if (isPlaced) {
            btn = '<button class="coll-card-btn remove" data-slug="' + u.slug + '">นำออก</button>';
        } else {
            btn = '<button class="coll-card-btn place" data-slug="' + u.slug + '">วางในห้อง</button>';
        }
        return '<div class="' + cls.join(' ') + '">'
             +   '<div class="coll-card-img">' + imgHtml + '</div>'
             +   '<div class="coll-card-name">' + u.emoji + ' ' + u.name + '</div>'
             +   '<div class="coll-card-req">' + (u.earned ? 'ปลดล็อกแล้ว ✓' : '🔒 ' + u.reqText) + '</div>'
             +   btn
             + '</div>';
    }).join('');

    grid.querySelectorAll('.coll-card-btn[data-slug]').forEach(btn => {
        btn.addEventListener('click', () => {
            const slug = btn.dataset.slug;
            const cur = loadPlacedItems();
            if (cur[slug]) delete cur[slug];
            else cur[slug] = Date.now();
            savePlacedItems(cur);
            syncSceneWithPlacements();
            renderCollectionModal();
        });
    });
}

function openCollectionModal() {
    const m = document.getElementById('collModal');
    if (!m) return;
    renderCollectionModal();
    m.hidden = false;
    void m.offsetWidth;
    m.classList.add('is-open');
    document.body.style.overflow = 'hidden';
}
function closeCollectionModal() {
    const m = document.getElementById('collModal');
    if (!m) return;
    m.classList.remove('is-open');
    setTimeout(() => { m.hidden = true; }, 280);
    document.body.style.overflow = '';
}

// Click-to-remove on a placed item in the Phaser scene. Triggered by the
// 'mochi:remove-item' CustomEvent dispatched from game.js. We pop a tiny
// toast first (no blocking confirm — feels heavy for a single click); the
// user can re-place via Collection modal in 2 taps if they didn't mean to.
window.addEventListener('mochi:remove-item', (e) => {
    const slug = e.detail && e.detail.slug;
    if (!slug) return;
    const cur = loadPlacedItems();
    if (!cur[slug]) return;
    delete cur[slug];
    savePlacedItems(cur);
    syncSceneWithPlacements();
    // Keep modal in sync if open
    const m = document.getElementById('collModal');
    if (m && !m.hidden) renderCollectionModal();
    // Soft confirmation toast
    const found = _lastUnlocks.find(u => u.slug === slug);
    if (found) showRemovedToast(found.emoji + ' ' + found.name);
});

function showRemovedToast(name) {
    let host = document.getElementById('toastHost');
    if (!host) {
        host = document.createElement('div');
        host.id = 'toastHost';
        document.body.appendChild(host);
    }
    const t = document.createElement('div');
    t.className = 'unlock-toast removed';
    t.innerHTML = '<span class="ut-ico">🧹</span><span class="ut-text">นำออกแล้ว<br><b>' + name + '</b></span>';
    host.appendChild(t);
    setTimeout(() => { t.classList.add('out'); }, 2500);
    setTimeout(() => { t.remove(); }, 3200);
}

function applyUnlocks(streaks, state) {
    _lastUnlocks = computeUnlocks(streaks, state && state.level);
    const earned = _lastUnlocks.filter(u => u.earned);
    const seen = loadUnlockSeen();

    // Update collection chip
    const chip = document.getElementById('collectionChip');
    if (chip) {
        const total = UNLOCKS_CATALOG.length;
        chip.querySelector('.cc-count').textContent = earned.length + ' / ' + total;
        const newest = earned[earned.length - 1];
        const sub = chip.querySelector('.cc-sub');
        if (sub) sub.textContent = newest ? ('ปลดล็อกแล้ว ' + earned.length + ' รายการ') : 'ยังไม่ปลดล็อกอะไรเลย';
    }

    // Fire toasts for newly-earned items (still surprise the user when they unlock)
    earned.forEach(u => {
        if (!seen[u.slug]) {
            seen[u.slug] = Date.now();
            if (u.slug !== 'bowl_starter') showUnlockToast(u.name + ' ' + u.emoji);
        }
    });
    saveUnlockSeen(seen);

    // Only render items the user has explicitly placed (no auto-place)
    syncSceneWithPlacements();

    // Keep the modal up-to-date if it's open
    const m = document.getElementById('collModal');
    if (m && !m.hidden) renderCollectionModal();
}

// --- Streaks (Phase 2) -------------------------------------------------------
// Polls /api/stress/streaks and updates the chips. When a streak crosses a
// milestone (3/7/30 days) for the first time this session, fires confetti +
// a celebratory animation. lastStreakCounts persists in localStorage so we
// don't re-trigger on every page refresh.
const STREAK_MILESTONES = [3, 7, 30];
const STREAK_KEY = 'realdashboard.lastStreaks';
let _streakPollTimer = null;

function loadLastStreaks() {
    try { return JSON.parse(localStorage.getItem(STREAK_KEY)) || {}; }
    catch (e) { return {}; }
}
function saveLastStreaks(obj) {
    try { localStorage.setItem(STREAK_KEY, JSON.stringify(obj)); }
    catch (e) {}
}

function celebrateMilestone(kind, n) {
    const chip = document.querySelector('.streak-' + ({ meals: 'meals', breathing: 'breath', calm: 'calm' }[kind] || kind));
    if (chip) {
        chip.classList.add('milestone');
        setTimeout(() => chip.classList.remove('milestone'), 800);
    }
    if (window.confetti) {
        const rect = chip ? chip.getBoundingClientRect() : null;
        const origin = rect
            ? { x: (rect.left + rect.width / 2) / window.innerWidth,
                y: (rect.top  + rect.height / 2) / window.innerHeight }
            : { x: 0.5, y: 0.6 };
        const intensity = n >= 30 ? 1.0 : n >= 7 ? 0.7 : 0.5;
        window.confetti({
            particleCount: Math.round(80 * intensity),
            spread: 65,
            startVelocity: 28 + 12 * intensity,
            origin,
            colors: ['#f08a3c','#ff6b8a','#54c9f2','#59d09a','#ffd27a','#9b5cff']
        });
    }
    // Mochi reacts visibly too
    if (window.PandaGame && window.PandaGame.triggerAnim) {
        window.PandaGame.triggerAnim('PLAY');
    }
}

async function refreshStreaks() {
    try {
        const r = await fetch('/api/stress/streaks');
        if (!r.ok) return;
        const data = await r.json();
        if (!data || !data.streaks) return;
        const { meals = 0, breathing = 0, calm = 0 } = data.streaks;
        const last = loadLastStreaks();

        const apply = (kind, val, numEl, chipEl) => {
            const n = Number(val) || 0;
            const el = document.getElementById(numEl); if (el) el.textContent = n;
            const chip = document.getElementById(chipEl); if (chip) chip.classList.toggle('zero', n === 0);
            const prev = Number(last[kind] || 0);
            if (n > prev && STREAK_MILESTONES.includes(n)) {
                celebrateMilestone(kind, n);
            }
            last[kind] = n;
        };
        apply('meals',     meals,     'streakMealsNum',  'streakMeals');
        apply('breathing', breathing, 'streakBreathNum', 'streakBreath');
        apply('calm',      calm,      'streakCalmNum',   'streakCalm');
        saveLastStreaks(last);

        // Phase 5 — recompute unlocks every time streaks change
        applyUnlocks({ meals, breathing, calm }, petState);
    } catch (e) { /* offline = quiet */ }
}

// --- Boot --------------------------------------------------------------------

window.addEventListener('DOMContentLoaded', async () => {
    logConsole('sys', 'Tamagotchi Cabin Client Interface initialized.');

    // Tap behaviour on the Mochi screen:
    //   1. If the click landed on a placed item (or its × badge) → REMOVE it
    //      (DOM-level hit test against Phaser sprite bounds — more reliable
    //      than Phaser's input pipeline on the Canvas renderer).
    //   2. Otherwise → pet Mochi (heart particle + SOOTHE action).
    const screen = document.querySelector('.screen');

    function hitItemAt(clientX, clientY) {
        const scene = window.PandaGame && window.PandaGame.scene;
        if (!scene || !scene.game || !scene.game.canvas || !Array.isArray(scene._unlockedSprites)) return null;
        const canvas = scene.game.canvas;
        const rect = canvas.getBoundingClientRect();
        if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
        // Map screen pixel → Phaser world coord. Scale.FIT keeps aspect ratio,
        // but the actual game world size is gameSize.width (Phaser 4 returns
        // both `width` and `gameSize.width`; gameSize is the design size).
        const designW = (scene.scale.gameSize && scene.scale.gameSize.width)  || scene.scale.width  || 1024;
        const designH = (scene.scale.gameSize && scene.scale.gameSize.height) || scene.scale.height || 1024;
        const px = (clientX - rect.left) / rect.width  * designW;
        const py = (clientY - rect.top)  / rect.height * designH;
        // Iterate top-down so the × badge (drawn at higher depth, pushed last)
        // takes priority over the item body underneath it.
        for (let i = scene._unlockedSprites.length - 1; i >= 0; i--) {
            const s = scene._unlockedSprites[i];
            if (!s || !s._slug) continue;
            let hit = false;
            // Arc/Circle: distance test (getBounds gives a square bbox that
            // can miss the visible circle by a few pixels at corners).
            if (s.type === 'Arc' && typeof s.radius === 'number') {
                const dx = px - s.x;
                const dy = py - s.y;
                const r  = s.radius * (s.scaleX || 1);
                hit = (dx * dx + dy * dy) <= (r * r * 1.4);   // 1.4 = generous touch slop
            } else if (s.getBounds) {
                const b = s.getBounds();
                hit = b && b.contains(px, py);
            }
            if (hit) return s._slug;
        }
        return null;
    }

    if (screen) {
        screen.addEventListener('click', (e) => {
            if (visitingFriend) return;
            const hitSlug = hitItemAt(e.clientX, e.clientY);
            // Diagnostic log — keep until we're confident removal is stable
            console.log('[mochi] screen click', { x: e.clientX, y: e.clientY, hitSlug,
                sprites: (window.PandaGame && window.PandaGame.scene && window.PandaGame.scene._unlockedSprites || []).filter(s => s && s._slug).map(s => s._slug + '@' + Math.round(s.x) + ',' + Math.round(s.y)) });
            if (hitSlug) {
                window.dispatchEvent(new CustomEvent('mochi:remove-item', { detail: { slug: hitSlug } }));
                return;                  // don't pet on top of removing
            }
            petMochi(e);
        });
        screen.setAttribute('title', 'แตะ Mochi เพื่อลูบ · แตะของเพื่อนำออก');
    }

    // Quick "clear room" button next to the Collection chip — empties the
    // room without opening the modal.
    const clearBtn = document.getElementById('clearRoomBtn');
    if (clearBtn) clearBtn.addEventListener('click', () => {
        clearRoom();
        showRemovedToast('ล้างห้องแล้ว');
    });

    // Theme switcher — toggles default ↔ xmas. Persisted in localStorage by
    // PandaGame.setTheme. The button emoji flips so the user sees current state.
    const themeBtn = document.getElementById('themeBtn');
    if (themeBtn && window.PandaGame) {
        const refresh = () => {
            const t = window.PandaGame.getTheme();
            themeBtn.textContent = (t === 'xmas') ? '🏠' : '🎄';
            themeBtn.title = (t === 'xmas')
                ? 'กลับธีมห้องปกติ (จาก Christmas)'
                : 'สลับเป็น Christmas Theme — generated by Nano Banana';
        };
        refresh();
        themeBtn.addEventListener('click', () => {
            const next = (window.PandaGame.getTheme() === 'xmas') ? 'default' : 'xmas';
            window.PandaGame.setTheme(next);
            refresh();
            showRemovedToast(next === 'xmas' ? 'ห้อง Christmas! 🎄' : 'กลับธีมเดิม 🏠');
        });
    }

    // Visit-a-friend wiring
    const visitBtn = document.getElementById('visitBtn');
    const visitClose = document.getElementById('visitClose');
    const visitModal = document.getElementById('visitModal');
    const vbBack = document.getElementById('vbBack');
    if (visitBtn) visitBtn.addEventListener('click', openVisitModal);
    if (visitClose) visitClose.addEventListener('click', closeVisitModal);
    if (visitModal) visitModal.addEventListener('click', e => { if (e.target === visitModal) closeVisitModal(); });
    if (vbBack) vbBack.addEventListener('click', goHome);

    await ensureCompanion();
    await fetchState();
    setInterval(() => { if (!visitingFriend) fetchState(); }, 1000);

    // When Mochi's proactive speech fades, re-fetch state so the pill snaps
    // back to the live mood text immediately (instead of waiting up to ~1s).
    document.addEventListener('mochi:speech-end', () => {
        if (!visitingFriend) fetchState();
    });

    // Streaks — poll every 15s (cheap; the underlying daily_summary only
    // changes once a day at 03:00 + when user does milestone actions).
    refreshStreaks();
    _streakPollTimer = setInterval(refreshStreaks, 15000);

    // Collection modal wiring
    const colChip = document.getElementById('collectionChip');
    if (colChip) colChip.addEventListener('click', (e) => { e.preventDefault(); openCollectionModal(); });
    const colClose = document.getElementById('collClose');
    if (colClose) colClose.addEventListener('click', closeCollectionModal);
    const colModal = document.getElementById('collModal');
    if (colModal) colModal.addEventListener('click', (e) => { if (e.target === colModal) closeCollectionModal(); });
    const colReset = document.getElementById('collReset');
    if (colReset) colReset.addEventListener('click', () => {
        if (!confirm('นำของออกจากห้องทั้งหมด?')) return;
        savePlacedItems({});
        syncSceneWithPlacements();
        renderCollectionModal();
    });
});
