# Passing plans from phone to phone without a network

One device shows the plan as a moving QR code («Weitergeben»), another films it («Empfangen»). It needs no network, account or Bluetooth, and works the same on iPhone and Android because it only uses the screen and the camera. Everyone who received a plan can pass it on, unchanged.

**No real phone has tested this yet.** All figures below come from Chromium on a Mac with synthetic camera pictures. The checklist at the end is the missing part.

## How it works

| Part | Where | What |
| --- | --- | --- |
| Content | `src/core/relay/content.ts`, `bundle.ts` | The plan without recorded paths, coordinates rounded to 6 decimals (about 0.1 m), compressed |
| Signature | `envelope.ts`, `keys.ts` | ECDSA P-256 over the exact bytes |
| Transfer | `fountain.ts` | Splits the bytes into codes. Any codes in any order do; lost ones need no repeat |
| Decision | `decide.ts`, `receive.ts` | What a received plan may do here |
| Screen | `src/features/relay/` | Dialogs, camera, scanner worker |

- **Codes:** QR version 15, level M, 10 per second, 396 bytes of plan each. «Gröber und langsamer» uses version 10 at 6 per second. Small contents fit one still code. In red light the paper is red and the dots stay dark; codes are never inverted.
- **Check at the end:** a SHA-256 of the whole content. If it does not match, everything collected is thrown away and the scan starts over.
- **Scanner:** `zxing-wasm` in a worker. Its WebAssembly file ships with the app and is precached; it loads only when the camera starts and never from a CDN.
- **Hostile input:** at most 256 KB per transfer and 8 MB unpacked, then the usual plan validation. Random or broken codes are ignored or refused with a text.

### Which state wins

Each signed state has a revision: the clock time, but always higher than every state its author had seen. It also lists the states it contains.

| Received | Result |
| --- | --- |
| Newer, my copy untouched | Updated in place, with the number of new, changed and removed objects |
| Older | Refused, with both times |
| I lead or co-lead the plan and changed it too | Merged; for objects changed on both sides I choose whose version stays |
| Two states that do not contain each other, or a plan here with no common starting point | I choose. Replacing keeps my version as a separate plan |
| Unsigned, signed by another key or by someone not on the list, or more than 24 h in the future | Opens only as a separate copy |

### Who may sign

- The first person to pass a plan on says that they lead it. Their device's key becomes the plan's **owner key**.
- A phone remembers this key the first time it takes the plan over, and shows its fingerprint. Later states count only under the same owner key.
- For **more admins**, the owner scans an admin's key in person and shows a signed list of admins, which the admin scans back. The list travels with every state. A newer list replaces an older one.
- P-256 rather than Ed25519: Web Crypto has Ed25519 only since Safari 17 and Chrome 137. P-256 works in every browser the app supports.
- The private key is created on the device and cannot be exported, not even by the app.

## Limits

- **The first contact is trusted.** Whoever's code a phone takes over first is remembered as the owner. In doubt compare the fingerprint with the person who leads the plan. This also holds for someone who joined the plan live before and then scans their first code.
- **A removed admin stays trusted on offline phones** until those phones receive something with the newer list. Nobody can reach a phone without a network. Once the newer list is there, states the removed admin signed earlier also open only as a copy.
- **A lost key cannot be restored.** Clearing the browser's data or losing the owner's device loses the key. Other phones then treat new states as coming from someone else and open them only as a copy.
- **A second device of the owner** has its own key and must be confirmed as an admin.
- **Admins are confirmed only in person**, by code. The live session does not carry keys; its protocol is unchanged.
- **Someone who only views a plan live** and never received a signed state can pass it on only unsigned.
- **Only signed states travel.** If a live viewer's plan has moved on since the last signed state they scanned, the code still holds that older state. The app says so before they show it.
- **Received plans are view only.** That is what makes updates safe. Paths can still be recorded: they are kept on this device outside the plan, an update does not end the recording, and they are never passed on with the plan. An own copy can be edited, but gets no updates.
- **The remembered key outlives the plan.** If a plan is deleted and comes back later, the same owner key is expected, and it opens view only.
- **A signature shows who sent a state, not that it is right.** Anyone who sees the screen can film the plan: the code is not encrypted.
- **Image maps, logos and attachments are not in the code.** They are too large. The receiver sees which ones are missing and gets them as a file or with the next connection. The Mahlwinkel map ships with the app.

## As a file

«Als Datei senden» uses the same signed bytes. Chrome (Android and desktop) shares only file types on a fixed list. `.astac` is not on it and is refused; `.txt` is. In Chrome, files therefore go out as `<name>.astac.txt` (`text/plain`), which the import recognises by its content. If sharing was refused, the file is downloaded and the app says so. Source: `ShareServiceImpl.java` in Chromium, read in December 2026.

## Ground heights

The heights of a field go the same way («Gelände» panel, code button), as a parcel of their own: `src/core/terrain/transfer.ts`.

- **Exact copy.** The finest zoom that covers the whole field is sent unchanged, with a SHA-256 over all heights. The receiver unpacks, compares, and stores nothing if a single height differs. Only the field itself is sent; beyond it the map lets the relief flatten out and reads no heights. Coarser zooms are averaged on the receiver for zoomed-out drawing.
- **Packing** (`pack.ts`): Mahlwinkel at 1.5 m is 193 KB (the download is 1.2 MB). Two hilly fields: 284 and 368 KB. Above 500 KB the next coarser zoom is sent, and the dialog shows the spacing.
- **Not signed.** Heights are public data. The hash proves an undamaged copy, not who sent it.
- **Denser code.** QR version 25 instead of 15: 997 instead of 412 bytes per code. The camera is asked for 1920 x 1080. «Gröber» goes back to version 15.

### Why no code format of our own

Simulated camera with the app's real decoder (good light, dim, glare, shaky, older camera), not real phones:

| Code | Bytes per picture | Read |
| --- | --- | --- |
| Version 15, black and white | 412 | 100 % in all five |
| Version 25, black and white | 997 | 100 % in all five with a 1080-line camera; 30 % in dim light with 720 lines |
| Version 15 in colour | 1236 | 96 to 100 %, with ideal colour correction no real phone has |
| Version 25 in colour | 2991 | 72 % in dim light with 1080 lines, 0 % with 720 |
| Four codes side by side | varies | about half when shaky |

Colour gains little over the denser plain code and depends on each phone's colour processing.

## Measured

Synthetic pictures on a Mac: a 640x480 film of the code, straight and centred, with noise, blended transitions and lost codes. From opening the scanner to the result:

| Plan | Codes needed | Lost codes | Time |
| --- | --- | --- | --- |
| Mission 24 template, 90 objects, about 6 KB | 16 | 25 % | 3.0 s |
| 432 objects, about 16.6 KB | 42 | 40 % | 6.2 s |

One run each. Shaking hands, reflections, tilted phones, dirt and dim screens are not in these figures.

Tests: `tests/unit/relay.test.ts`; `tests/e2e/relay.mjs` (send, receive, update during a path recording, forward without that path, restart, red light; the receiving browser is offline throughout) and `tests/e2e/relay-admins.mjs` (admins, merging during a recording, files, large plan). The browser tests need the full Chromium of Playwright, because its small headless version has no camera.

## Checklist: one iPhone, one Galaxy

Open the app once on both phones with a network, add it to the home screen, open it from there and wait for «App offline bereit». Then switch on airplane mode, with Wi-Fi off too.

1. **Galaxy shows, iPhone receives** a real plan. Note the seconds. Then the other way round.
2. **Change one object** and pass the plan on again. The other phone must report exactly that change.
3. **Pass it on from the receiving phone**, and show the first, older state once more. It must be refused.
4. **In the dark:** red light, screen at half brightness, then lowest. If red fails, try «Weisser Code». Then in bright sun.
5. **With gloves, one-handed**, standing, at 20, 30 and 50 cm. If it stalls, try «Gröber und langsamer».
6. **Camera refused once:** the text must help, and allowing it in the settings must work. On the iPhone also check that the home screen app keeps the permission after a restart.
7. **Screen stays on** for two minutes while showing the code. Lock the phone during a scan and unlock it: the camera must come back.
8. **Close the app fully and reopen it**, still in airplane mode. The plan must be there and passing it on must work.
9. **As a file:** Galaxy with Quick Share, iPhone with AirDrop, and once through a messenger with a network. Open it on the other phone with «Datei öffnen».
10. **Confirm the second phone as an admin**, change something on both, then combine.

Then the ground, laptop to phone and phone to phone: does the dense code read at arm's length, how long does Mahlwinkel take (about 34 s expected, 15 s in the simulation), and does «Gröber» help in the dark?
