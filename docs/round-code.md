# Round code (study)

AS-TAC's own code instead of a QR code: rings of dots and lines around the logo. `src/core/roundcode` draws and reads it. **It is not used by the app yet.**

- **Layout:** one bit per cell on concentric rings. The look is only drawing: `lines` joins neighbours along a ring, `rays` joins them outwards, `dots` joins nothing. Four round marks give position, size and tilt; the innermost ring carries a fixed pattern that tells direction and size.
- **No wrong content:** Reed-Solomon repair (26 % of the bytes) and a CRC-32 per picture. A picture is read exactly or not at all. A transfer of several pictures goes through `fountain.ts`, which checks the whole again.
- **Sizes:** S 88, M 354, L 896, XL 1240 bytes (`rays` holds less).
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

**The round shape reads no better than QR.** The round reader smooths the picture before it searches. With the same smoothing before `zxing-wasm`, QR 25-M and 25-L also read 100 % in all five conditions at 720p. The app's QR scanner does not do this yet; it would help it in dim light.

Pictures needed: a 6 KB plan 7 (L), 7 (QR 25-M), 16 (QR 15-M, today); the heights 225 (L), 202 (QR 25-M). Not simulated: lost pictures and pictures caught between two codes. Not measured: speed on a phone.
