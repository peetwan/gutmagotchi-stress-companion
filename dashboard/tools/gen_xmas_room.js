// gen_xmas_room.js — generate Christmas-themed isoroom variants via
// Gemini 2.5 Flash Image ("Nano Banana"), using the current isoroom.png
// as a style + layout reference.
//
// Usage:
//   node tools/gen_xmas_room.js [variants=4]
//
// Output: public/assets/isoroom_xmas_1.png ... isoroom_xmas_N.png
// Pick the best one and rename to isoroom_xmas.png for the dashboard.

const fs = require('fs');
const https = require('https');
const path = require('path');

// --- tiny .env loader --------------------------------------------------------
(function () {
    const p = path.join(__dirname, '..', '.env');
    if (!fs.existsSync(p)) return;
    fs.readFileSync(p, 'utf8').split(/\r?\n/).forEach((line) => {
        const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!m) return;
        let val = m[2];
        if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
        if (val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
        if (process.env[m[1]] === undefined) process.env[m[1]] = val;
    });
})();

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) { console.error('Set GEMINI_API_KEY in .env'); process.exit(1); }

const ROOM_IN  = path.join(__dirname, '..', 'public', 'assets', 'isoroom.png');
const OUT_DIR  = path.join(__dirname, '..', 'public', 'assets');
const VARIANTS = Number(process.argv[2] || 4);
const MODEL    = 'gemini-2.5-flash-image';   // Nano Banana

if (!fs.existsSync(ROOM_IN)) { console.error('Missing reference:', ROOM_IN); process.exit(1); }
const refB64 = fs.readFileSync(ROOM_IN).toString('base64');

// Prompt is deliberately specific: lock the angle + style first, THEN
// list the additions. We've seen image models drift to flat-2D unless you
// hammer on "isometric pixel-art" + "same perspective" repeatedly.
const PROMPT = `Transform this isometric pixel-art cat room into a cozy
Christmas/winter festive variant.

CRITICAL constraints (do NOT violate):
- KEEP the exact same isometric perspective angle (~30° elevation, no flat 2D, no rotation).
- KEEP pixel-art aesthetic: chunky pixels, soft pastel + cream palette, no smooth gradients.
- KEEP the same room dimensions and furniture layout (cat bed center, plant + shelf left,
  cat tree right, window on back wall, scratching post). The cat is NOT in the image — do not add it.
- Output a single 512x512 transparent-edged room image, same framing as input.

Festive accents to ADD (subtle, not cluttered):
- A small decorated Christmas tree with star + tiny ornaments in the corner near the cat tree.
- Warm string lights draped along the upper edges of the walls (small yellow dots).
- Light snow dusting on the window sill.
- Recolor the cat bed to deep red with a green pillow.
- A tiny wrapped red present near the tree.
- A subtle warm fairy-light glow on the floor near the tree.

Style anchor: ToffeeCraft "Retro Cats" / pixel-art mobile pet game aesthetic.
Avoid: photoreal, 3D render, painterly, sketch, flat icon style.`;

function generateOne(idx) {
    return new Promise((resolve) => {
        const body = Buffer.from(JSON.stringify({
            contents: [{
                parts: [
                    { inlineData: { mimeType: 'image/png', data: refB64 } },
                    { text: PROMPT }
                ]
            }],
            generationConfig: {
                temperature: 0.9,
                // Each call returns 1 image; we run N parallel for variety.
                responseModalities: ['IMAGE']
            }
        }), 'utf8');

        const req = https.request({
            hostname: 'generativelanguage.googleapis.com',
            port: 443,
            path: `/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
            timeout: 120000
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                let resp;
                try { resp = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
                catch (e) { console.error(`[${idx}] parse fail:`, e.message); return resolve(null); }
                if (resp.error) { console.error(`[${idx}] API error:`, resp.error.message); return resolve(null); }
                const parts = resp.candidates?.[0]?.content?.parts || [];
                const imgPart = parts.find((p) => p.inlineData?.data);
                if (!imgPart) {
                    const txt = parts.find((p) => p.text)?.text || '';
                    console.error(`[${idx}] no image. Text fallback:`, txt.slice(0, 200));
                    return resolve(null);
                }
                const out = path.join(OUT_DIR, `isoroom_xmas_${idx}.png`);
                fs.writeFileSync(out, Buffer.from(imgPart.inlineData.data, 'base64'));
                const kb = (fs.statSync(out).size / 1024).toFixed(1);
                console.log(`[${idx}] ✓ ${out}  (${kb} KB)`);
                resolve(out);
            });
        });
        req.on('error', (e) => { console.error(`[${idx}] req error:`, e.message); resolve(null); });
        req.on('timeout', () => { req.destroy(); console.error(`[${idx}] timeout`); resolve(null); });
        req.write(body);
        req.end();
    });
}

(async () => {
    console.log(`Generating ${VARIANTS} variants with ${MODEL}...`);
    const results = await Promise.all(Array.from({ length: VARIANTS }, (_, i) => generateOne(i + 1)));
    const ok = results.filter(Boolean);
    console.log(`\nDone. ${ok.length}/${VARIANTS} generated.`);
    if (ok.length > 0) {
        console.log('Pick the best:');
        console.log('  open ' + ok.map((p) => `'${p}'`).join(' '));
        console.log('Then rename it:');
        console.log(`  cp ${ok[0]} ${path.join(OUT_DIR, 'isoroom_xmas.png')}`);
    }
})();
