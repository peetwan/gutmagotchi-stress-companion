# Full-pack art drop-in (ToffeeCraft `Pet Mobile Pixel Asset Pack`)

> ✅ DONE — the paid full pack is installed. `Mochi` the Classical cat now runs on
> its real emotion animations (`public/assets/cat/*.png`) on the pack's room
> background (`public/assets/room.png`). This file is kept as a record + a guide
> for swapping to a different cat colour / room later. The raw pack still sits at
> `public/assets/PetMobileGameAsset/` — safe to delete once you're happy (only the
> copied files in `assets/cat/` + `assets/room.png` are used).

The notes below describe the original swap procedure.

## 1. Buy + download (≈$1.80, Spring sale may apply)

1. Open https://toffeecraft.itch.io/pet-virtual-mobile-pixel-asset
2. `Download Now` → enter `$1.80` (or more) → checkout → download `PetMobileGameAsset.zip`.
   (The `$0` tier only gives the limited free sample we already have.)
3. Unzip it anywhere.

License (from the pack page): free for commercial or personal use, editable, but
do not redistribute or resell the raw assets. Keep the credit in `README.md`.

## 2. Drop the two files in

From the unzipped pack:

- Cat sprite sheet → copy the cat's grid sheet PNG to:
  `TamagotDashboard/public/assets/cat.png`   (overwrite the free placeholder)
- Room background → copy the cozy room image to:
  `TamagotDashboard/public/assets/room.png`

The pack also ships Aseprite + individual frames; the plain PNG grid sheet is what
we want (32×32 frames).

## 3. Tell me the sheet layout (or let me read the files)

The animation rows differ between the free sample and the full sheet, so the last
wiring needs the real layout. Easiest: just drop the files in and say "done" — I'll
read `cat.png`, detect the rows, and finalise. Or tell me:

- the sheet's column count (frames per row), and
- which row is which behaviour (idle, walk, run, eat, sleep, lay-down, sitting,
  hurt, dance, surprised …).

I then update one isolated block in `public/game.js`:

- `SHEET_COLS` — columns in the new sheet.
- `ANIM_CONFIG` — real `{ start, end }` frame index per animation
  (index = row × SHEET_COLS + col).
- `MOOD_PRESENTATION` — point each mood at its now-real animation, e.g.
  `happy → dance`, `overwhelmed → hurt`, `eye_tired → laydown`, `content → idle`,
  and wandering uses the real `walk`.
- enable the room background (load `room.png` in `preload`, draw it at depth 0 in
  `buildScene`, and drop the hand-drawn room rectangles).

## 4. Verify

```
npm test     # 116 tests should stay green
npm start    # open http://localhost:3000 — cat on the real room background
```

Then the mood check: `curl -X POST localhost:3000/api/wellness -H 'Content-Type: application/json' -d '{"stressLevel":2}'`
→ the cat should switch to its stressed pose with a red room tint.
