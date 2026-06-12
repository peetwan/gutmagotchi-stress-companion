// twemoji-init.js — replace every system emoji in the DOM with a premium
// Microsoft Fluent UI Emoji SVG. Twemoji is still the parser (it walks the DOM
// and recognises emoji codepoints), but we override its URL callback to route
// every recognised codepoint to Iconify's Fluent UI set.
//
// Hybrid style:
//   • Inline / small emojis  → fluent-emoji-flat   (crisp at 14-20px text size)
//   • Big icon containers    → fluent-emoji        (3D, premium toy-like)
// Big containers are listed in BIG_SELECTORS below. After every parse we walk
// those subtrees and swap the `flat` URLs to `3D` so the heavyweight buttons
// (Mochi controls, meal log, tab bar, headers) feel like little physical
// objects, while in-flow text emojis stay readable.
//
// Strategy:
//   1. Twemoji parser detects emojis and gives us each codepoint.
//   2. FLUENT_MAP routes the codepoint to a Fluent UI icon name.
//   3. upgrade3D() finds img.emoji inside the big containers and swaps to 3D.
//   4. Anything we haven't mapped falls back to Twemoji's bundled SVG so the
//      page never renders a broken image.
//
// SVGs come from Iconify's HTTPS API. To go fully offline, mirror just the
// icons you use into public/assets/emoji/ and swap FLUENT_FLAT / FLUENT_3D.
//
// Note: emojis rendered INSIDE the Phaser canvas (Mochi's mood thought bubbles
// in game.js) are not affected — twemoji can only touch the DOM. Replacing
// those needs Phaser texture preloads; tracked as a follow-up.

(function () {
    'use strict';

    const FLUENT_FLAT = 'https://api.iconify.design/fluent-emoji-flat/';
    const FLUENT_3D   = 'https://api.iconify.design/fluent-emoji/';
    const TWEMOJI_FALLBACK = 'https://cdn.jsdelivr.net/gh/jdecked/twemoji@17.0.2/assets/svg/';

    // CSS selectors whose emoji descendants should render in the premium 3D
    // style. Any element matching one of these will get upgraded after parse.
    const BIG_SELECTORS = [
        '.board-emoji',       // header chip (Stress Insights, Food Log)
        '.pet-emoji',         // Mochi name
        '.btn-ico',           // Mochi action buttons (Feed / Play / Sleep / Clean)
        '.meal-ico',          // Food Log meal buttons
        '.mh-ico',            // meal history list rows
        '.tab-ico',           // bottom tabbar
        '.breathe-cta-ico',   // Breathe-with-me CTA pill
        '.breathe-orb-cat',   // cat inside the breathing orb
        '.need-ico',          // Energy/Hunger/Happiness/Focus meters
        '.lm-ring'            // last-meal digest ring (if it ever holds an emoji)
    ];
    const BIG_SELECTOR = BIG_SELECTORS.join(', ');

    // Codepoint (hex, lowercase, no fe0f) → Fluent UI icon name on Iconify.
    // Verified live against https://api.iconify.design/fluent-emoji-flat/
    const FLUENT_MAP = {
        // Brand / nav
        '1f431': 'cat-face',                          // 🐱 Mochi / tab / breathing orb
        '1fac1': 'lungs',                             // 🫁 Stress Insights
        '1f371': 'bento-box',                         // 🍱 Food Log / Full meal
        '1f4ca': 'bar-chart',                         // 📊 Dashboard tab
        '1fae7': 'bubbles',                           // 🫧 Breathe with me

        // Meal sizes
        '1f36a': 'cookie',                            // 🍪 Snack
        '1f957': 'green-salad',                       // 🥗 Light
        '1f37d': 'fork-and-knife-with-plate',         // 🍽️ default meal fallback

        // Need meters
        '26a1':  'high-voltage',                      // ⚡ Energy
        '1f357': 'poultry-leg',                       // 🍗 Hunger / hungry status
        '2764':  'red-heart',                         // ❤️ Happiness
        '1f3af': 'bullseye',                          // 🎯 Focus

        // Mochi action buttons
        '1f356': 'meat-on-bone',                      // 🍖 Feed
        '1f9f6': 'yarn',                              // 🧶 Play
        '1f319': 'crescent-moon',                     // 🌙 Sleep
        '1f9f9': 'broom',                             // 🧹 Clean

        // Mood chip + status pill faces
        '1f60c': 'relieved-face',                     // 😌 Calm
        '1f970': 'smiling-face-with-hearts',          // 🥰 Happy / Well done
        '1f62c': 'grimacing-face',                    // 😬 Tense
        '1f623': 'persevering-face',                  // 😣 Stressed / Overwhelmed
        '1f634': 'sleeping-face',                     // 😴 Eye tired
        '1f4cf': 'straight-ruler',                    // 📏 Posture
        '1f440': 'eyes',                              // 👀 Rest your eyes
        '1f4a4': 'zzz',                               // 💤 Sleeping pill
        '1f971': 'yawning-face',                      // 🥱 Sleepy
        '1f97a': 'pleading-face',                     // 🥺 Lonely
        '1f375': 'teacup-without-handle',             // 🍵 Cozy

        // Reactions sometimes shown in status
        '1f61f': 'worried-face',                      // 😟
        '1f61e': 'disappointed-face'                  // 😞
    };

    function urlFor(codepoint) {
        const name = FLUENT_MAP[codepoint];
        if (name) return FLUENT_FLAT + name + '.svg';
        // Unmapped — fall back to Twemoji's bundled SVG so we never miss
        return TWEMOJI_FALLBACK + codepoint + '.svg';
    }

    // After Twemoji has stamped <img class="emoji"> tags, walk the big-icon
    // containers and re-point their src at the 3D Fluent set. Idempotent — we
    // tag swapped images with data-fluent="3d" so subsequent passes skip them.
    function upgrade3D(root) {
        if (!root || !root.querySelectorAll) return;
        let nodes;
        try {
            // Also catch the case where root itself is a big container
            nodes = (root.matches && root.matches(BIG_SELECTOR)) ? [root] : [];
            const found = root.querySelectorAll(BIG_SELECTOR);
            for (let i = 0; i < found.length; i++) nodes.push(found[i]);
        } catch (e) { return; }
        for (let n = 0; n < nodes.length; n++) {
            const imgs = nodes[n].querySelectorAll('img.emoji');
            for (let i = 0; i < imgs.length; i++) {
                const img = imgs[i];
                if (img.dataset.fluent === '3d') continue;
                if (img.src.indexOf(FLUENT_FLAT) === 0) {
                    img.src = FLUENT_3D + img.src.slice(FLUENT_FLAT.length);
                    img.dataset.fluent = '3d';
                }
            }
        }
    }

    function parse(target) {
        if (!window.twemoji || !target) return;
        try {
            window.twemoji.parse(target, {
                className: 'emoji',
                callback: function (icon /*, options, variant */) {
                    return urlFor(icon);
                }
            });
            upgrade3D(target);
        } catch (e) {
            // Twemoji throws if the node was already detached; safe to ignore
        }
    }

    // Expose for callers that want a synchronous re-parse after a known update
    window.parseEmojis = parse;

    function ready(fn) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', fn);
        } else {
            fn();
        }
    }

    ready(function () {
        parse(document.body);

        // Watch the whole tree. Coalesce bursts of mutations into a single
        // requestAnimationFrame flush so the 3s data ticks don't re-parse 30
        // times per render.
        const dirty = new Set();
        let scheduled = false;

        function flush() {
            scheduled = false;
            dirty.forEach(function (node) { parse(node); });
            dirty.clear();
        }

        function markDirty(node) {
            if (!node) return;
            const el = node.nodeType === 1 ? node
                     : (node.parentElement || null);
            if (!el) return;
            dirty.add(el);
            if (!scheduled) {
                scheduled = true;
                requestAnimationFrame(flush);
            }
        }

        const observer = new MutationObserver(function (records) {
            for (let i = 0; i < records.length; i++) {
                const r = records[i];
                if (r.type === 'childList') {
                    for (let j = 0; j < r.addedNodes.length; j++) {
                        markDirty(r.addedNodes[j]);
                    }
                } else if (r.type === 'characterData') {
                    markDirty(r.target);
                }
            }
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true
        });
    });
})();
