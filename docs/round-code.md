# Round code

AS-TAC's own code instead of a QR code: rings of dots and lines around the logo. `src/core/roundcode` draws and reads it; `docs/relay.md` says how the app uses it (look `lines`, sizes L and XL colour, and the smallest that fits for still codes).

- **Layout:** one bit per cell on concentric rings. The look is only drawing: `lines` joins neighbours along a ring, `rays` joins them outwards, `dots` joins nothing. Four round marks give position, size and tilt; the innermost ring carries a fixed pattern that tells direction and size.
- **No wrong content:** Reed-Solomon repair (26 % of the bytes) and a CRC-32 per picture. A picture is read exactly or not at all. A transfer of several pictures goes through `fountain.ts`, which checks the whole again.
- **Sizes:** S 88, M 354, L 896, XL 1240 bytes (`rays` holds less). With colour: L 2681, XL 3726 bytes.
- **Colour:** three codes in one. A dot takes away red, green or blue light, so it has one of eight colours and carries three bits. The second ring shows all colours in a known order; from it the reader learns how this camera mixes them.
- **Sharpening:** the first reading is mostly right. From it the reader learns, for each picture anew, which weights of a dot's surroundings undo blur and shake (`sharpen`).
- **Only AS-TAC reads it.** A phone's own camera app does not, so an invite that must open the app from outside still needs a QR code or a link.

## Measured

Simulated camera only, no real phone. 30 pictures per condition; share read, good light / dim / glare / shaky and tilted / older camera. No picture was ever read wrongly. The QR codes were read with `zxing-wasm`.

| Code | Bytes | 1080p camera | 720p camera |
|---|---|---|---|
| QR 15-M (plans) | 412 | all 100 % | all 100 % |
| QR 25-M (heights) | 997 | all 100 % | 100 / 30 / 100 / 100 / 100 |
| QR 25-L | 1273 | all 100 % | 100 / 0 / 100 / 100 / 100 |
| Round S | 88 | all 100 % | all 100 % (16 pictures) |
| Round M | 354 | all 100 % | all 100 % |
| Round L | 896 | all 100 % | 100 / 100 / 100 / 100 / 97 |
| Round XL | 1240 | all 100 % | 100 / 100 / 100 / 67 / 0 |

The heights of Mahlwinkel (193 KB, 1,325,065 values) arrived identical in 225 pictures (L) and 162 pictures (XL), with the five conditions in turn at 1080p.

**The round shape reads no better than QR.** The round reader smooths the picture before it searches. With the same smoothing before `zxing-wasm`, QR 25-M and 25-L also read 100 % in all five conditions at 720p. The app's QR scanner does not do this.

Pictures needed: a 6 KB plan 7 (L), 7 (QR 25-M), 16 (QR 15-M, today); the heights 225 (L), 202 (QR 25-M). Not simulated: lost pictures and pictures caught between two codes. Not measured: speed on a phone.

## Colour codes

The tables above were measured before `sharpen` existed. Afterwards, same simulated camera, 12 pictures per condition (good light / dim / glare / shaky / older camera), camera colours handed over raw:

| Code | Bytes | Camera | Read |
|---|---|---|---|
| XL colour | 3726 | 1080p | all 100 % |
| XL colour | 3726 | 1080p, mixes colours badly | 100 / 0 / 75 / 100 / 100 |
| L colour | 2681 | 1080p, mixes colours badly | 100 / 0 / 100 / 100 / 100 |
| L colour | 2681 | 720p | all 100 % |

Limit, before the colour ring was added (1080p, 6 to 10 pictures): outer radius 78 (4981 bytes) 100 / 30 / 100 / 70 / 100, radius 100 with 30 % repair (7768 bytes) 100 / 0 / 67 / 0 / 67. Repair of 18 % instead of 26 % fails in glare (10 %).

**Heights of Mahlwinkel as a film** (193 KB, 10 codes per second, camera at 30 pictures per second, pictures caught between two codes are blended, conditions in turn; every run that finished was identical, 1,325,065 values):

| Code | Camera | Reader | Time |
|---|---|---|---|
| QR 25-M | 1080p | 1, four times slower than the Mac | 20.1 s |
| XL colour | 1080p | 1, as fast as the Mac | 5.4 s |
| XL colour | 1080p | 3 in parallel, four times slower | 5.9 s |
| XL colour | 1080p | 1, four times slower | 16.1 s |
| XL colour | 1080p, mixes colours badly | 3 in parallel, four times slower | 8.0 s |
| L colour | 720p | 3 in parallel, four times slower | 8.5 s |

So the app runs up to three readers in parallel and has a black and white fallback («Sicher») for poor cameras in dim light and for 720p cameras, where XL colour is too dense. L colour is not offered. The app puts four parts of 893 bytes into an XL picture (3573 of 3726 bytes), so that both kinds share the same parts.

The gain comes from the colour and the reader, not from the round shape. Not tested: any real phone or screen, warm-coloured screens (night modes), the app's red light mode.
