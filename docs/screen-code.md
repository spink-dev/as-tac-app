# Code across the whole screen (experiment)

`src/core/screencode` draws and reads it, `src/features/relay/ScreenWall.tsx` shows it («Vollbild»). **No real phone has tested it.** All figures come from a simulated camera.

## How it works

- **A wall of tiles.** Each tile is 59 x 59 cells in eight colours and carries one part of 893 bytes, the same as the round code. Switching between «Schnell», «Sicher» and «Vollbild» keeps the progress.
- **Each tile stands alone,** with its own repair and checksum. A finger, a reflection or a change of picture costs single tiles. A tile is read exactly or thrown away; the whole content is checked again at the end.
- **Marks at the corners,** shared by neighbours. The reader goes from mark to mark and corrects each tile on its own, so bent lenses matter less. It does not need to know how many tiles there are.
- **Any screen.** `planWall` picks as many tiles as a 1920 x 1080 camera can tell apart when it is held the same way round as the screen: up to 5 x 3 on a laptop, 2 x 5 on an upright phone. «Grob» and «Fein» change that.
- **Receiver:** starts with the middle square of the camera. Once it sees tiles it uses the whole picture and shows it.

## Measured (simulated)

Share of tiles read, 1080p camera, laptop screen, including lens distortion and dark corners:

| Wall | Bytes per picture | Good light | Dim | Glare | Shaky | Older camera |
| --- | --- | --- | --- | --- | --- | --- |
| «Schnell» for comparison | 3573 | 100 % | 100 % | 100 % | 100 % | 100 % |
| 5 x 3 («Normal») | 13395 | 100 % | 100 % | 91 % | 100 % | 97 % |
| 6 x 4 («Fein») | 21432 | 100 % | 0 % | 89 % | 49 % | 57 % |
| 2 x 5, upright phone | 8930 | 100 % | 100 % | 90 % | 100 % | 100 % |

Three to five pictures each. No tile was read wrongly. With a camera that mixes colours badly, 5 x 3 reads nothing in dim light and 62 % with an older camera; «Schnell» also reads nothing in dim light. Use «Sicher» there.

Mahlwinkel heights (193 KB), conditions changing all the time, identical at the end, one run each:

| | Fast reader, one | Phone 4 times slower, three readers |
| --- | --- | --- |
| «Schnell» | 5.7 s | 9.1 s |
| «Vollbild» 5 x 3 | 3.1 s | 3.7 s |
| «Vollbild» 2 x 5, upright phone | not measured | 3.9 s |

In the app in Chromium the same field arrives in 3 s (4 x 3 tiles, simple film without lens distortion).

## Limits

- The camera is the limit, not the screen. A 4K picture would carry 36 to 54 KB, but in the simulation only good light and glare worked, and whether phone browsers deliver 4K is not confirmed. The app asks for 1080p.
- Held the other way round (upright phone, wide laptop), the cells get small and only good light works: turn the phone or use «Grob».
- Not in red light without white paper, and it lights up the whole screen: not for the field at night.
- A slow phone takes about 80 ms to draw one upright picture (Chromium, four times slowed), close to the 100 ms there are.

Tests: `tests/unit/screencode.test.ts`, `tests/e2e/relay-screen.mjs` (`TERRAIN_TILES` for the real field).
