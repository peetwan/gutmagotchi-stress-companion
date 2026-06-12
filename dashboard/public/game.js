// Tamagotchi Cozy Cabin — Phaser 3 render layer (single companion: Red Panda).
// The Express daemon owns all stats; this scene only visualises them and reacts
// to actions. app.js bridges UI <-> scene through window.PandaGame.

// Square canvas matches the isometric room image (512x512 x2).
const GAME_W = 1024;
const GAME_H = 1024;

// Where the cat roams on the open front floor of the iso room.
const FLOOR_Y = 752;
const WALK_MIN_X = 330;
const WALK_MAX_X = 700;
const PET_SCALE = 2.6;
const RUN_SPEED = 0.22;          // px/ms run speed across the floor

// === Cat sprite sheet =======================================================
// ToffeeCraft "Retro Cats" (paid) — 64x64 sprites with a real Running cycle. Each
// behaviour is its own horizontal strip PNG, loaded as one spritesheet per anim.
// Art credit: ToffeeCraft (itch.io).
const CAT_DIR = 'assets/catiso';
const ANIM_FILES = {
    idle:      { file: 'Idle.png',      frameRate: 6,  repeat: -1 },
    running:   { file: 'Running.png',   frameRate: 10, repeat: -1 },
    sleeping:  { file: 'Sleeping.png',  frameRate: 3,  repeat: -1 },
    happy:     { file: 'Happy.png',     frameRate: 8,  repeat: -1 },
    dance:     { file: 'Dance.png',     frameRate: 8,  repeat: -1 },
    crying:    { file: 'Crying.png',    frameRate: 6,  repeat: -1 },
    surprised: { file: 'Surprised.png', frameRate: 8,  repeat: -1 },
    excited:   { file: 'Excited.png',   frameRate: 8,  repeat: -1 },
    hurt:      { file: 'Hurt.png',      frameRate: 10, repeat: 0 },
    jump:      { file: 'Jump.png',      frameRate: 10, repeat: -1 }
};
// Logical keys the rest of the code uses, mapped onto a real animation above.
const ANIM_ALIASES = {
    walk: 'running', run: 'running', dash: 'running',
    sleep: 'sleeping', laydown: 'sleeping', sit: 'idle', cry: 'crying', eat: 'happy'
};

// === Mood -> presentation ====================================================
// One row per emotion the MyoDesk wellness mirror can put the pet in. `idle` is
// the body pose used while in that mood; emojis feed the thought bubble; tint +
// alpha colour the room; fx is a one-shot reaction tween (see applyMoodFx).
const MOOD_PRESENTATION = {
    happy:       { idle: 'dance',     emojis: ['🥰', '✨', '🎵', '💕', '😺'], tint: 0xfff2c2, alpha: 0.05, fx: 'hop' },
    content:     { idle: 'idle',      emojis: ['🙂', '🍵', '🐾', '😌', '✨'], tint: 0x000000, alpha: 0.0,  fx: 'relief' },
    tense:       { idle: 'surprised', emojis: ['😟', '😬', '💢', '😨'],       tint: 0xffae42, alpha: 0.10, fx: 'jitter' },
    overwhelmed: { idle: 'crying',    emojis: ['😣', '😰', '💢', '😖', '😭'], tint: 0xff5a52, alpha: 0.16, fx: 'shake' },
    eye_tired:   { idle: 'sleeping',  emojis: ['😴', '👀', '💤', '🥱'],       tint: 0x3b4a86, alpha: 0.14, fx: 'rubeyes' },
    slouch:      { idle: 'surprised', emojis: ['⚠️', '🙅', '📏', '😅'],       tint: 0x9b5cff, alpha: 0.10, fx: 'leanback' }
};

// Which moods we consider "stressed" — used to detect calm-recovery transitions.
const STRESSED_MOODS = new Set(['tense', 'overwhelmed', 'slouch', 'eye_tired']);

class CabinScene extends Phaser.Scene {
    constructor() {
        super('cabin');
        this.busy = false;      // locked while an action animation plays
        this.sleeping = false;
        this.wanderEvent = null;
        this.walkTween = null;  // horizontal run across the floor
        this.stats = {};        // latest pet stats from the daemon (drives mood)
        this.mood = 'content';  // current emotion (mirrors MyoDesk wellness)
    }

    preload() {
        // One 64x64 spritesheet per RetroCat animation strip, plus the iso room
        // (furniture is baked into the room image).
        Object.entries(ANIM_FILES).forEach(([key, cfg]) => {
            this.load.spritesheet('cat_' + key, `${CAT_DIR}/${cfg.file}`, { frameWidth: 64, frameHeight: 64 });
        });
        // Default room + alternate themes (Nano Banana-generated festive variants).
        // Theme switch is purely a texture swap — same dimensions, same furniture
        // layout, so the cat's walk path doesn't change.
        this.load.image('room',      'assets/isoroom.png');
        this.load.image('room_xmas', 'assets/isoroom_xmas.png');

        // Phase 3 (reactive overlays) + Phase 5 (unlockable decorations) assets.
        // All from the ToffeeCraft Retro Cats / Pet Mobile asset packs — same
        // pixel-art style as Mochi so they fit the room.
        const ITEM = 'assets/RetroCatsPaid/CatItems';
        this.load.image('item_catfood',    ITEM + '/CatToys/catfood.png');
        this.load.image('item_bowls',      ITEM + '/CatToys/CatBowls.png');
        this.load.image('item_bed_brown',  ITEM + '/Beds/CatBedBrown.png');
        this.load.image('item_bed_green',  ITEM + '/Beds/CatBedGreen.png');
        this.load.image('item_bed_purple', ITEM + '/Beds/CatBedPurple.png');
        this.load.image('item_bed_pink',   ITEM + '/Beds/CatBedPink.png');
        this.load.image('item_blueball',   ITEM + '/CatToys/BlueBall-Sheet.png');
        this.load.image('item_mouse',      ITEM + '/CatToys/Mouse-Sheet.png');

        // Friend cats — each AllCats*.png atlas is a 16-col grid of 64×64
        // sprites in a different fur colour. Row 0 (frames 0-5) is the Idle
        // pose for that colour; we use those for the "Visit a friend" feature
        // so the visiting cat is the real different asset, not a tinted Mochi.
        const friendColors = ['Black', 'White', 'Grey', 'GreyWhite', 'Orange'];
        friendColors.forEach((c) => {
            this.load.spritesheet('catatlas_' + c,
                'assets/RetroCatsPaid/Cats/AllCats' + c + '.png',
                { frameWidth: 64, frameHeight: 64 });
        });
    }

    create() {
        this.buildScene();

        // Build one animation per loaded strip (uses every frame in the file).
        Object.entries(ANIM_FILES).forEach(([key, cfg]) => {
            this.anims.create({
                key,
                frameRate: cfg.frameRate,
                repeat: cfg.repeat,
                frames: this.anims.generateFrameNumbers('cat_' + key)
            });
        });

        // Friend-cat idle animations — same row-0 frames in each colour atlas.
        // Used by the "Visit a friend" feature; the live Phaser sprite swaps
        // texture + anim when a friend is being visited.
        ['Black', 'White', 'Grey', 'GreyWhite', 'Orange'].forEach((c) => {
            this.anims.create({
                key: 'friend_' + c + '_idle',
                frameRate: 6,
                repeat: -1,
                frames: this.anims.generateFrameNumbers('catatlas_' + c, { start: 0, end: 5 })
            });
        });

        this.pet = this.add.sprite(GAME_W / 2, FLOOR_Y, 'cat_idle')
            .setOrigin(0.5, 1)
            .setScale(PET_SCALE)
            .setDepth(5);
        this.playAnim('idle');

        // Mood tint overlay (sits above the pet but below the window/sky) — coloured
        // by the current emotion so the whole room reflects how the user is doing.
        this.moodOverlay = this.add.rectangle(GAME_W / 2, GAME_H / 2, GAME_W, GAME_H, 0x000000, 0.001).setDepth(8.5);

        // Day/night ambiance: a tint overlay updated by real time of day.
        // (Canvas renderer tints images unreliably, so we use an overlay Shape.)
        this.timeOverlay = this.add.rectangle(GAME_W / 2, GAME_H / 2, GAME_W, GAME_H, 0x0a1430, 0.001).setDepth(9);
        this.applyTimeOfDay();
        this.time.delayedCall(60, () => this.applyTimeOfDay()); // commit the fill after first paint
        this.time.addEvent({ delay: 60000, loop: true, callback: () => this.applyTimeOfDay() });

        this.poop = null; // current mess on the floor (care loop)

        // Night dimming + Zzz used while sleeping.
        this.sleepOverlay = this.add.rectangle(GAME_W / 2, GAME_H / 2, GAME_W, GAME_H, 0x0a1430, 0.5)
            .setVisible(false)
            .setDepth(10);
        this.zzz = this.add.text(0, 0, 'z Z z', {
            fontFamily: '"Press Start 2P", monospace',
            fontSize: '40px',
            color: '#cfe0ff'
        }).setOrigin(0.5, 1).setDepth(11).setVisible(false);

        // Thought-bubble frame (balloon + trailing dots) showing how the pet feels.
        this.thought = this.createThoughtBubble();

        window.PandaGame.scene = this;
        this.scheduleWander(900);
        this.scheduleThought();
        this.schedulePoop(Phaser.Math.Between(25000, 55000));
    }

    // --- Cozy room background (ToffeeCraft pack art) -----------------------

    buildScene() {
        // The furnished isometric room (base + furniture baked in) scaled to fill
        // the square canvas. Day/night + mood tints layer over it.
        // Pick the room texture according to the persisted theme choice.
        const themeKey = (typeof localStorage !== 'undefined' && localStorage.getItem('mochi.theme')) || 'default';
        const tex = themeKey === 'xmas' ? 'room_xmas' : 'room';
        const bg = this.add.image(GAME_W / 2, GAME_H / 2, tex).setOrigin(0.5).setDepth(0);
        bg.setScale(GAME_W / bg.width);   // 1024 / 512 = 2
        this.roomSprite = bg;             // expose for setTheme()
    }

    // --- Day / night ambiance ----------------------------------------------

    applyTimeOfDay() {
        const h = new Date().getHours(); // browser local time (Peet = UTC+7)
        let color = 0x0a1430, alpha = 0;
        if (h >= 5 && h < 8)        { color = 0xffd9a0; alpha = 0.10; } // dawn (warm)
        else if (h >= 8 && h < 17)  { color = 0xffffff; alpha = 0.0;  } // day (clear)
        else if (h >= 17 && h < 20) { color = 0xff7a2e; alpha = 0.14; } // sunset (orange)
        else if (h >= 20 && h < 22) { color = 0x24356a; alpha = 0.30; } // dusk (cool)
        else                        { color = 0x0a1430; alpha = 0.44; } // night (deep blue)
        this.timeOverlay.setFillStyle(color, Math.max(alpha, 0.001)); // keep fill committed
        this.isNight = (h >= 20 || h < 6);
    }

    // --- Care loop: poop & clean -------------------------------------------

    schedulePoop(delay) {
        this.time.delayedCall(delay, () => {
            if (this.poop) return;                         // already messy; cleanPoop reschedules
            if (this.sleeping) { this.schedulePoop(10000); return; }
            this.spawnPoop();
        });
    }

    spawnPoop() {
        const x = Phaser.Math.Between(WALK_MIN_X + 30, WALK_MAX_X - 30);
        this.poop = this.add.text(x, FLOOR_Y - 4, '💩', { fontSize: '40px' })
            .setOrigin(0.5, 1).setDepth(1).setScale(0);
        this.tweens.add({ targets: this.poop, scale: 1, duration: 260, ease: 'Back.easeOut' });
        this.setCleanBadge(true);
    }

    cleanPoop() {
        if (!this.poop) return;
        const px = this.poop.x;
        const p = this.poop;
        this.poop = null;
        this.tweens.add({ targets: p, scale: 0, alpha: 0, y: p.y - 20, duration: 240, onComplete: () => p.destroy() });
        for (let i = 0; i < 5; i++) {
            const s = this.add.text(px + Phaser.Math.Between(-26, 26), FLOOR_Y - Phaser.Math.Between(10, 50), '✨', { fontSize: '24px' }).setOrigin(0.5).setDepth(13);
            this.tweens.add({ targets: s, y: s.y - 40, alpha: 0, duration: 600, delay: i * 60, onComplete: () => s.destroy() });
        }
        this.setCleanBadge(false);
        this.showThought('✨', 1400);
        this.schedulePoop(Phaser.Math.Between(35000, 75000));
    }

    setCleanBadge(show) {
        const b = document.getElementById('cleanBadge');
        if (b) b.classList.toggle('show', show);
    }

    update() {
        if (this.zzz.visible) {
            this.zzz.x = this.pet.x + 40;
            this.zzz.y = this.pet.y - 175;
        }
        if (this.thought.alpha > 0) {
            this.thought.x = this.pet.x; // keep the bubble over the pet's head
        }
    }

    // --- Emoji feelings -----------------------------------------------------

    // A comic thought balloon: rounded white frame + two trailing dots toward
    // the pet, with the mood emoji centred inside. Returned as a Container so it
    // can pop / float / fade as one unit.
    createThoughtBubble() {
        const c = this.add.container(GAME_W / 2, FLOOR_Y - 235).setDepth(12).setAlpha(0);
        const W = 152, H = 112, r = 24;
        const g = this.add.graphics();
        const fill = 0xfbfbfd;
        const line = 0xb7c0d0;

        g.fillStyle(fill, 1);
        g.fillRoundedRect(-W / 2, -H / 2, W, H, r);
        g.lineStyle(5, line, 1);
        g.strokeRoundedRect(-W / 2, -H / 2, W, H, r);

        // trailing thought dots leading down toward the pet's head
        g.fillStyle(fill, 1); g.lineStyle(5, line, 1);
        g.fillCircle(-28, H / 2 + 24, 14); g.strokeCircle(-28, H / 2 + 24, 14);
        g.fillStyle(fill, 1); g.lineStyle(4, line, 1);
        g.fillCircle(-50, H / 2 + 54, 8); g.strokeCircle(-50, H / 2 + 54, 8);

        this.thoughtEmoji = this.add.text(0, -2, '', {
            fontFamily: '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif',
            fontSize: '54px'
        }).setOrigin(0.5);

        c.add([g, this.thoughtEmoji]);
        return c;
    }

    moodEmoji() {
        const s = this.stats || {};
        if (this.poop) return Phaser.Utils.Array.GetRandom(['💩', '😖', '🤢']);
        // MyoDesk-driven emotion leads; fall back to the pet's own stats below.
        const p = MOOD_PRESENTATION[this.mood];
        if (p && this.mood !== 'content' && Math.random() < 0.75) {
            return Phaser.Utils.Array.GetRandom(p.emojis);
        }
        if (s.hunger > 70) return '🍗';
        if (s.energy < 20) return '🥱';
        if (s.happiness < 30) return '😢';
        if (this.isNight) return Phaser.Utils.Array.GetRandom(['🌙', '😴', '💤', '⭐']);
        if (s.happiness > 80 && s.hunger < 30) {
            return Phaser.Utils.Array.GetRandom(['😺', '✨', '🥰', '🎵', '💕']);
        }
        return Phaser.Utils.Array.GetRandom(['💭', '🙂', '🍵', '🐾', '🤔']);
    }

    showThought(emoji, holdMs = 1700) {
        this.tweens.killTweensOf(this.thought);
        this.thoughtEmoji.setText(emoji);
        this.thought.x = this.pet.x;
        this.thought.y = this.pet.y - 235;
        this.thought.setAlpha(0).setScale(0.4);
        this.tweens.add({
            targets: this.thought, alpha: 1, scale: 1, duration: 280, ease: 'Back.easeOut'
        });
        this.time.delayedCall(holdMs, () => {
            this.tweens.add({
                targets: this.thought, alpha: 0, y: this.thought.y - 45, duration: 420
            });
        });
    }

    scheduleThought() {
        this.time.delayedCall(Phaser.Math.Between(3500, 7000), () => {
            if (!this.sleeping && !this.busy && this.thought.alpha < 0.1) {
                this.showThought(this.moodEmoji());
            }
            this.scheduleThought();
        });
    }

    // A food item appears at the pet's mouth and gets nibbled away in bites.
    spawnFood() {
        const dir = this.pet.flipX ? -1 : 1;
        const food = this.add.text(
            this.pet.x + dir * 52, this.pet.y - 72,
            Phaser.Utils.Array.GetRandom(['🍎', '🍓', '🐟', '🍙', '🥕', '🎋', '🍪']),
            { fontSize: '42px' }
        ).setOrigin(0.5).setDepth(13).setScale(0);

        this.tweens.add({ targets: food, scale: 1, duration: 220, ease: 'Back.easeOut' });
        // three shrinking "bites"
        [850, 1250, 1650].forEach((t, i) => {
            this.time.delayedCall(t, () => {
                if (!food.active) return;
                this.tweens.add({
                    targets: food, scale: Math.max(0, 1 - (i + 1) * 0.3),
                    angle: i % 2 ? -14 : 14, duration: 130, ease: 'Quad.easeIn'
                });
            });
        });
        this.time.delayedCall(1950, () => {
            if (food.active) this.tweens.add({ targets: food, scale: 0, alpha: 0, duration: 180, onComplete: () => food.destroy() });
        });
    }

    // Floating emojis that pop and drift upward (hearts, confetti, etc.).
    spawnFloaters(emojis, count, spreadX, opts = {}) {
        for (let i = 0; i < count; i++) {
            const e = this.add.text(
                this.pet.x + Phaser.Math.Between(-spreadX, spreadX), this.pet.y - 70,
                Phaser.Utils.Array.GetRandom(emojis),
                { fontSize: opts.size || '34px' }
            ).setOrigin(0.5).setDepth(13).setScale(0).setAlpha(0);

            const rise = Phaser.Math.Between(opts.slow ? 100 : 130, opts.slow ? 170 : 210);
            const dur = Phaser.Math.Between(opts.slow ? 1300 : 900, opts.slow ? 1900 : 1500);
            this.tweens.add({ targets: e, scale: 1, alpha: 1, duration: 260, delay: i * 110, ease: 'Back.easeOut' });
            this.tweens.add({
                targets: e, y: e.y - rise, duration: dur, delay: i * 110, ease: 'Sine.easeOut',
                onComplete: () => this.tweens.add({ targets: e, alpha: 0, duration: 260, onComplete: () => e.destroy() })
            });
        }
    }

    // --- Idle behaviour -----------------------------------------------------
    // The Classical cat is a sit-in-place Tamagotchi (no walk cycle): it stays
    // centred and shifts idle poses, holding its current mood's pose when stressed.

    scheduleWander(delay) {
        if (this.wanderEvent) this.wanderEvent.remove(false);
        this.wanderEvent = this.time.delayedCall(delay, () => this.decideWander());
    }

    decideWander() {
        if (this.busy || this.sleeping) return;
        // Roam only in the calm moods; stressed/tired/slouch stay put in the mood pose.
        const calm = (this.mood === 'content' || this.mood === 'happy');
        if (!calm) {
            this.playAnim((MOOD_PRESENTATION[this.mood] || MOOD_PRESENTATION.content).idle, true);
            this.scheduleWander(Phaser.Math.Between(1800, 3400));
            return;
        }
        if (Math.random() < 0.6) {
            this.runTo();                            // calm + curious: run to a new spot
        } else {
            const poses = this.mood === 'happy'
                ? ['dance', 'jump', 'idle']
                : ['idle', 'idle', 'happy'];
            this.playAnim(Phaser.Utils.Array.GetRandom(poses), true);
            this.scheduleWander(Phaser.Math.Between(1500, 3000));
        }
    }

    // The RetroCat has a real running cycle, so it roams by running across the floor.
    runTo() {
        const target = Phaser.Math.Between(WALK_MIN_X, WALK_MAX_X);
        this.pet.setFlipX(target < this.pet.x);     // running sprite faces right
        this.playAnim('running', true);
        const dist = Math.abs(target - this.pet.x);
        const dur = Math.max(550, dist / RUN_SPEED);
        this.walkTween = this.tweens.add({
            targets: this.pet, x: target, duration: dur, ease: 'Sine.easeInOut',
            onComplete: () => {
                if (!this.busy && !this.sleeping) {
                    this.pet.setFlipX(false);
                    this.playAnim('idle', true);
                    this.scheduleWander(Phaser.Math.Between(900, 2200));
                }
            }
        });
    }

    stopMotion() {
        if (this.walkTween) { this.walkTween.stop(); this.walkTween = null; }
        if (this.wanderEvent) { this.wanderEvent.remove(false); this.wanderEvent = null; }
        this.pet.y = FLOOR_Y;
    }

    // --- Animation + mood ---------------------------------------------------

    // Resolve a logical animation key to one that exists in the cat's animation
    // set (ANIM_ALIASES maps a few logical names onto real animations).
    resolveAnim(key) {
        if (ANIM_FILES[key]) return key;
        const alias = ANIM_ALIASES[key];
        return (alias && ANIM_FILES[alias]) ? alias : 'idle';
    }

    playAnim(key, ignoreIfPlaying = false) {
        this.pet.play(this.resolveAnim(key), ignoreIfPlaying);
    }

    // Set the pet's emotion. Driven every poll by the daemon's state.mood, which
    // itself comes from MyoDesk's stress / eye-strain / posture signals.
    setMood(mood) {
        if (!MOOD_PRESENTATION[mood]) mood = 'content';
        const p = MOOD_PRESENTATION[mood];
        // Keep the room tint in sync with the current emotion every call.
        // alpha=0 truly clears the overlay so calm states feel calm.
        this.moodOverlay.setFillStyle(p.tint, p.alpha);

        if (mood === this.mood) return;   // only stage a reaction on a real change

        // If we just came back from any stressed state into a calm one,
        // celebrate with a happy hop FX + ✨ thought bubble — even if the
        // final mood is just 'content'. Makes recovery visibly satisfying.
        const wasStressed = STRESSED_MOODS.has(this.mood);
        const isCalmNow   = (mood === 'content' || mood === 'happy');
        const recovered   = wasStressed && isCalmNow;

        this.mood = mood;

        // React with a pose + emoji + a one-shot effect, unless mid-action/asleep.
        if (!this.busy && !this.sleeping) {
            this.stopMotion();
            const bubbleEmoji = recovered ? '✨' : Phaser.Utils.Array.GetRandom(p.emojis);
            this.showThought(bubbleEmoji, mood === 'overwhelmed' ? 2400 : 1800);
            // Recovery moments use a joyful hop even if mood is 'content',
            // so users can SEE Mochi recover. Normal calm idle uses 'relief'.
            this.applyMoodFx(recovered ? 'recovered' : mood);
            this.playAnim(p.idle, true);
            this.scheduleWander(Phaser.Math.Between(1600, 3000));
        }
    }

    // One-shot body-language reaction per mood, always returning the pet to rest.
    applyMoodFx(mood) {
        const baseX = this.pet.x;
        this.tweens.killTweensOf(this.pet);
        this.pet.y = FLOOR_Y; this.pet.angle = 0; this.pet.setScale(PET_SCALE);
        if (mood === 'overwhelmed') {        // frantic shake
            this.tweens.add({ targets: this.pet, x: baseX + 7, duration: 45, yoyo: true, repeat: 8, onComplete: () => { this.pet.x = baseX; } });
        } else if (mood === 'tense') {       // small nervous jitter
            this.tweens.add({ targets: this.pet, x: baseX + 3, duration: 70, yoyo: true, repeat: 5, onComplete: () => { this.pet.x = baseX; } });
        } else if (mood === 'happy') {       // joyful hop
            this.tweens.add({ targets: this.pet, y: FLOOR_Y - 42, duration: 200, yoyo: true, repeat: 1, ease: 'Quad.easeOut', onComplete: () => { this.pet.y = FLOOR_Y; } });
        } else if (mood === 'slouch') {      // lean back ("sit up!")
            this.tweens.add({ targets: this.pet, angle: -10, duration: 180, yoyo: true, ease: 'Sine.easeInOut', onComplete: () => { this.pet.angle = 0; } });
        } else if (mood === 'eye_tired') {   // sleepy squash
            this.tweens.add({ targets: this.pet, scaleY: PET_SCALE * 0.9, duration: 320, yoyo: true, repeat: 1, ease: 'Sine.easeInOut', onComplete: () => { this.pet.setScale(PET_SCALE); } });
        } else if (mood === 'content') {     // soft stretch/sigh — "I'm okay now"
            this.tweens.add({ targets: this.pet, scaleY: PET_SCALE * 1.06, scaleX: PET_SCALE * 0.97, duration: 260, yoyo: true, ease: 'Sine.easeInOut', onComplete: () => { this.pet.setScale(PET_SCALE); } });
        } else if (mood === 'recovered') {   // bigger celebratory hop — recovered from stress
            this.tweens.add({ targets: this.pet, y: FLOOR_Y - 56, duration: 240, yoyo: true, repeat: 1, ease: 'Quad.easeOut', onComplete: () => { this.pet.y = FLOOR_Y; } });
        }
    }

    // --- Phase 3: reactive Mochi behaviour driven by her own stats ----------
    // Only the droopy pose for low energy remains as a Mochi-only response.
    // The earlier food-bowl and blue-ball overlays were removed because they
    // looked like room furniture you couldn't remove. Hunger / happiness are
    // already conveyed by Mochi's mood + animation + the status pill, and the
    // hunger meter on the dashboard is the canonical readout.
    updateReactiveOverlays(state) {
        if (!state || !this.pet) return;
        const energy = Number(state.energy) || 100;

        // Clean up any leftover overlays from previous build (in case the
        // user's tab is mid-session and we just deleted the spawn logic).
        if (this._hungryBowl) { this._hungryBowl.destroy(); this._hungryBowl = null; }
        if (this._toyBall)    { this._toyBall.destroy();    this._toyBall    = null; }

        // Low-energy droopy pose — not full sleep, just visibly tired.
        // Skip while she's sleeping / mid-action / being visited.
        if (!this.sleeping && !this.busy && energy < 25 && !window.visitingFriend) {
            if (this._lastDroopy !== true) {
                this.playAnim('sleeping', true);
                this._lastDroopy = true;
            }
        } else if (this._lastDroopy) {
            this._lastDroopy = false;
        }
    }

    // --- Phase 5: place unlocked decorations in the room --------------------
    // Called from app.js. items = array of { slug, asset, x, y, scale }.
    // Each sprite is interactive — click to remove (handled by app.js via
    // window.dispatchEvent('mochi:remove-item', {slug})). The hover tween
    // makes it obvious the item is interactive.
    setUnlockedItems(items) {
        if (this._unlockedSprites) this._unlockedSprites.forEach(s => s.destroy());
        this._unlockedSprites = [];
        if (!Array.isArray(items)) return;

        // Scene-level handler — fires for any interactive object pressed in
        // this scene. More reliable than per-sprite on Canvas renderer.
        if (!this._removeHandlerInstalled) {
            this.input.on('gameobjectdown', (pointer, obj) => {
                if (obj && obj._slug) {
                    // Tell .screen DOM listener to skip the petMochi action
                    window._mochiSuppressNextPet = Date.now();
                    window.dispatchEvent(new CustomEvent('mochi:remove-item', {
                        detail: { slug: obj._slug }
                    }));
                }
            });
            this._removeHandlerInstalled = true;
        }

        items.forEach(it => {
            if (!it || !it.asset || !this.textures.exists(it.asset)) return;

            const baseScale = it.scale || 1.5;
            const sprite = this.add.image(it.x, it.y, it.asset)
                .setOrigin(0.5, 1)
                .setScale(baseScale)
                .setDepth(it.depth || 2)
                .setInteractive({ useHandCursor: true });
            sprite._slug = it.slug;

            // Hover affordance — wobble + slight zoom
            sprite.on('pointerover', () => {
                this.tweens.killTweensOf(sprite);
                this.tweens.add({ targets: sprite, scale: baseScale * 1.12, angle: -3, duration: 140, ease: 'Sine.easeOut' });
            });
            sprite.on('pointerout', () => {
                this.tweens.killTweensOf(sprite);
                this.tweens.add({ targets: sprite, scale: baseScale, angle: 0, duration: 200, ease: 'Sine.easeOut' });
            });

            // Visible red "×" delete badge — top-right of the item. BIG so
            // it's visible after Phaser FIT-scales the 1024 canvas down to
            // ~360 px on mobile (each canvas pixel ≈ 0.35 screen px).
            const bw = 64 * baseScale;
            const bh = 64 * baseScale;
            const badgeX = it.x + bw * 0.45;
            const badgeY = it.y - bh + 18;
            const badge = this.add.circle(badgeX, badgeY, 32, 0xff4d5e)
                .setStrokeStyle(4, 0xffffff)
                .setDepth((it.depth || 2) + 1)
                .setInteractive({ useHandCursor: true });
            const x = this.add.text(badgeX, badgeY, '×', {
                fontFamily: 'Arial', fontSize: '44px', color: '#ffffff', fontStyle: 'bold'
            }).setOrigin(0.5, 0.58).setDepth((it.depth || 2) + 2);
            badge._slug = it.slug;
            // Tag the text too so DOM hit-test can route the right item if
            // the user happens to land on the glyph rather than the disc.
            x._slug = it.slug;

            // Pulsing — also makes the touch target visibly "alive"
            this.tweens.add({
                targets: badge, scale: { from: 1, to: 1.15 },
                duration: 900, yoyo: true, repeat: -1, ease: 'Sine.easeInOut'
            });

            this._unlockedSprites.push(sprite, badge, x);
        });
    }

    // --- External hooks (called from app.js) --------------------------------

    setSleeping(isSleeping) {
        if (isSleeping === this.sleeping) return;
        this.sleeping = isSleeping;
        if (isSleeping) {
            this.stopMotion();
            this.busy = false;
            this.pet.setFlipX(false);
            this.playAnim('sleep', true);
            this.sleepOverlay.setVisible(true);
            this.zzz.setVisible(true);
        } else {
            this.sleepOverlay.setVisible(false);
            this.zzz.setVisible(false);
            this.playAnim('idle', true);
            this.scheduleWander(600);
        }
    }

    triggerAction(action) {
        // SLEEP is reflected through state -> setSleeping; the rest are one-shots.
        const animByAction = { FEED: 'happy', PLAY: 'jump', SOOTHE: 'idle' };
        const anim = animByAction[action];
        if (!anim || this.sleeping) return;

        this.stopMotion();
        this.busy = true;
        this.playAnim(anim, true);

        const emojiByAction = { FEED: '😋', PLAY: '🎉', SOOTHE: '😌' };
        this.showThought(emojiByAction[action], action === 'SOOTHE' ? 2800 : 1900);

        // Juicy per-action feedback effects
        if (action === 'FEED') this.spawnFood();
        else if (action === 'PLAY') this.spawnFloaters(['⭐', '✨', '🎉', '💫', '🌟'], 6, 90);
        else if (action === 'SOOTHE') this.spawnFloaters(['❤️', '💗', '💕'], 4, 55, { size: '30px', slow: true });

        if (action === 'PLAY') {
            this.tweens.add({
                targets: this.pet,
                y: FLOOR_Y - 45,
                duration: 220,
                yoyo: true,
                repeat: 3,
                ease: 'Quad.easeOut'
            });
        }

        const holdMs = action === 'SOOTHE' ? 4000 : 2600;
        this.time.delayedCall(holdMs, () => {
            this.pet.y = FLOOR_Y;
            this.busy = false;
            if (!this.sleeping) {
                this.playAnim('idle', true);
                this.scheduleWander(500);
            }
        });
    }
}

// Bridge object the UI layer (app.js) talks to.
window.PandaGame = {
    scene: null,
    // Return Mochi's current position in CSS pixels relative to the .screen
    // container, so the speech bubble can be anchored just above her head.
    // Returns null if the scene isn't ready yet.
    getPetScreenPos() {
        if (!this.scene || !this.scene.pet || !this.scene.game) return null;
        const cnv = this.scene.game.canvas;
        const screenEl = document.querySelector('.screen');
        if (!cnv || !screenEl) return null;
        const cnvRect = cnv.getBoundingClientRect();
        const scrRect = screenEl.getBoundingClientRect();
        const cam = this.scene.cameras && this.scene.cameras.main;
        if (!cam || !cnvRect.width || !cnvRect.height) return null;
        const scaleX = cnvRect.width  / cam.width;
        const scaleY = cnvRect.height / cam.height;
        const offX = cnvRect.left - scrRect.left;
        const offY = cnvRect.top  - scrRect.top;
        const spriteH = (this.scene.pet.displayHeight || 80) * scaleY;
        return {
            x: offX + this.scene.pet.x * scaleX,
            y: offY + this.scene.pet.y * scaleY,
            screenW: scrRect.width,
            screenH: scrRect.height,
            spriteH
        };
    },
    updateState(state) {
        if (!this.scene) return;
        this.scene.stats = state;
        this.scene.setSleeping(!!state.isSleeping);
        if (state.mood) this.scene.setMood(state.mood);
        // Phase 3 — reactive overlays react to hunger/energy/happiness levels
        this.scene.updateReactiveOverlays(state);
    },
    // Swap the room background between themes. The new texture must already
    // be preloaded (see preload()). Persists in localStorage so the choice
    // survives a reload.
    setTheme(name) {
        const themeKey = (name === 'xmas') ? 'xmas' : 'default';
        const tex = themeKey === 'xmas' ? 'room_xmas' : 'room';
        try { localStorage.setItem('mochi.theme', themeKey); } catch (e) {}
        if (this.scene && this.scene.roomSprite && this.scene.textures.exists(tex)) {
            this.scene.roomSprite.setTexture(tex);
            this.scene.roomSprite.setScale(1024 / this.scene.roomSprite.width);
        }
    },
    getTheme() {
        try { return localStorage.getItem('mochi.theme') || 'default'; }
        catch (e) { return 'default'; }
    },
    // Phase 5 — render unlocked decorations in the room
    setUnlockedItems(items) {
        if (this.scene) this.scene.setUnlockedItems(items);
    },
    setMood(mood) {
        if (this.scene) this.scene.setMood(mood);
    },
    triggerAnim(action) {
        if (this.scene) this.scene.triggerAction(action);
    },
    clean() {
        if (this.scene) this.scene.cleanPoop();
    },
    // Swap the live cat sprite to a different colour using the real AllCats
    // atlas (not a tint of Mochi). Call with one of:
    //   'Black' | 'White' | 'Grey' | 'GreyWhite' | 'Orange'
    // Pass null to revert to Mochi's animated set.
    setFriendCat(color) {
        if (!this.scene || !this.scene.pet) return;
        const s = this.scene;
        if (color == null) {
            // Back to Mochi — restore her texture + last-used animation
            s.pet.clearTint();
            s.pet.setTexture('cat_idle');
            s.playAnim('idle');
            return;
        }
        const tex = 'catatlas_' + color;
        const anim = 'friend_' + color + '_idle';
        // If asset failed to load we silently fall back to the tinted Mochi
        if (!s.textures.exists(tex) || !s.anims.exists(anim)) {
            s.pet.setTexture('cat_idle');
            s.playAnim('idle');
            return;
        }
        s.pet.clearTint();
        s.pet.setTexture(tex, 0);
        try { s.pet.play(anim); } catch (e) { /* ignore */ }
    },
    // Convenience aliases kept for backwards-compat with earlier app.js callers
    setCatTint() {},
    clearCatTint() {
        if (this.scene && this.scene.pet) {
            this.scene.pet.clearTint();
            this.scene.pet.setTexture('cat_idle');
            this.scene.playAnim('idle');
        }
    }
};

window.addEventListener('load', () => {
    window.pandaPhaser = new Phaser.Game({
        type: Phaser.CANVAS,
        width: GAME_W,
        height: GAME_H,
        parent: 'gameMount',
        backgroundColor: '#39546a',   // dark slate behind the iso room (matches the ToffeeCraft example-room backdrop)
        pixelArt: true,    // crisp pixel art (the flicker was empty anim frames, not scaling)
        roundPixels: true,
        scale: {
            mode: Phaser.Scale.FIT,
            autoCenter: Phaser.Scale.CENTER_BOTH
        },
        scene: [CabinScene]
    });
});
