// Plans from phone to phone without a network: one browser shows the moving code, another one films it
// through Chromium's fake camera (a video made of the first one's screen, with blur between codes,
// noise, a dark surround and lost pictures). Everything after the first visit runs offline.
// Synthetic pictures, not phones: this proves the chain, not how well real cameras cope.
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { record, shoot } from './_relay-film.mjs';
const require = createRequire(import.meta.url);
let playwright;
try {
    playwright = require('playwright');
} catch {
    playwright = require('/opt/npm-tools/node_modules/playwright');
}
const out = process.argv[2] ?? 'tests/e2e/screenshots';
const base = process.env.BASE_URL ?? 'http://localhost:4000';
const folder = mkdtempSync(join(tmpdir(), 'astac-relay-'));
const film = join(folder, 'camera.y4m');
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
const errors = [];
const results = {};
const check = (name, ok, detail) => {
    results[name] = detail ?? ok;
    if (!ok) {
        errors.push(`check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
    }
};
const watch = (page) => {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
};
const PHONE = { viewport: { width: 390, height: 844 }, locale: 'de-CH', timezoneId: 'Europe/Berlin', hasTouch: true, isMobile: true };
const appearance = (page, value) => page.evaluate((v) => localStorage.setItem('as-tac.appearance', v), value);

/** The plan inside passed-on bytes (layout: src/core/relay/envelope.ts), as text. */
function planText(bytes) {
    let at = 6;
    if (bytes[at++] === 1) {
        at += 65 + 65 + 64;
        const roster = bytes.readUInt16BE(at);
        at += 2 + (roster ? roster + 64 : 0);
    }
    const length = bytes.readUInt32BE(at);
    return inflateRawSync(bytes.subarray(at + 4, at + 4 + length)).toString('utf8');
}

async function openWorkspaceSend(page) {
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
    await page.keyboard.type('Teilen');
    await page.keyboard.press('Enter');
    await page.getByTestId('relay-send').click();
}

const SIZE = 420;
// A step that never comes: say what was reached before giving up.
process.on('uncaughtException', async (error) => {
    console.log(JSON.stringify(results, null, 1));
    console.log([...errors, `check failed: ${error.message}`].join('\n'));
    await Promise.race([Promise.allSettled([phone?.screenshot({ path: `${out}/relay-stuck-phone.png` }), admin?.screenshot({ path: `${out}/relay-stuck-admin.png` })]), new Promise((resolve) => setTimeout(resolve, 5000))]);
    process.exit(1);
});
let admin;
let phone;
const sender = await playwright.chromium.launch();
const senderContext = await sender.newContext({ viewport: { width: 1280, height: 860 }, locale: 'de-CH', timezoneId: 'Europe/Berlin' });
admin = await senderContext.newPage();
watch(admin);
await admin.goto(base);
await admin.getByTestId('new-plan').click();
await admin.getByRole('radio', { name: 'Mission 24' }).click();
await admin.getByTestId('create-plan').click();
await admin.waitForSelector('.maplibregl-canvas');
await admin.waitForTimeout(1200);
const elements = await admin.evaluate(() => window.__asTacCounts().elements);
await openWorkspaceSend(admin);
await admin.getByTestId('relay-claim').waitFor();
await admin.screenshot({ path: `${out}/relay-claim.png` });
await admin.locator('.relay input').fill('Alex');
await admin.getByTestId('relay-claim').click();
await admin.locator('[data-testid="relay-code"][data-blocks]').waitFor();
const blocks = Number(await admin.getByTestId('relay-code').getAttribute('data-blocks'));
check('code-moves', blocks > 1, blocks);
check('signed', (await admin.getByTestId('relay-facts').innerText()).includes('Von dir unterschrieben'));
await admin.screenshot({ path: `${out}/relay-send-desktop.png` });
shoot(film, await record(admin, Math.ceil(blocks * 1.9), SIZE), SIZE, 0.25);

// The other phone: visited once with a connection, offline from then on.
// Playwright's small headless shell has no camera support: the full Chromium is needed here.
const receiver = await playwright.chromium.launch({ channel: 'chromium', args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${film}`] });
const phoneContext = await receiver.newContext({ ...PHONE, permissions: ['camera', 'geolocation'], geolocation: { latitude: 52.3832, longitude: 11.8187, accuracy: 6 } });
phone = await phoneContext.newPage();
// Keep the file the system's share sheet would get, and open no sheet on this computer.
await phone.addInitScript(() => {
    navigator.canShare = () => true;
    navigator.share = async ({ files }) => {
        window.__shared = [...new Uint8Array(await files[0].arrayBuffer())];
    };
});
watch(phone);
await phone.goto(base);
await phone.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
await phone.reload();
await phone.waitForFunction(() => navigator.serviceWorker.controller !== null);
const wasm = await phone.evaluate(async () => {
    for (const name of await caches.keys()) {
        const hit = (await (await caches.open(name)).keys()).find((request) => request.url.includes('zxing_reader'));
        if (hit) {
            return hit.url;
        }
    }
    return null;
});
check('scanner-precached', Boolean(wasm));
const loadedEarly = await phone.evaluate(() => performance.getEntriesByType('resource').filter((entry) => /zxing|scan\.worker/.test(entry.name) && entry.initiatorType !== 'other').length);
check('scanner-not-loaded-at-start', loadedEarly === 0);
await phoneContext.setOffline(true);
const foreign = [];
phone.on('request', (request) => !request.url().startsWith(base) && !/^(data|blob):/.test(request.url()) && foreign.push(request.url()));
await phone.reload();

const receiveButton = phone.getByTestId('library-receive').first();
check('library-entry', await receiveButton.waitFor({ timeout: 8000 }).then(() => true, () => false));
const started = Date.now();
await receiveButton.click();
await phone.waitForFunction(() => Number(document.querySelector('[data-testid="relay-progress"]')?.getAttribute('aria-valuenow')) > 15, null, { timeout: 30000 }).catch(() => undefined);
await phone.screenshot({ path: `${out}/relay-scan.png` });
await phone.getByTestId('relay-offer').waitFor({ timeout: 60000 });
check('scanned-offline-seconds', true, Math.round((Date.now() - started) / 100) / 10);
check('offer-new', (await phone.getByTestId('relay-offer').getAttribute('data-decision')) === 'new');
await phone.screenshot({ path: `${out}/relay-offer-new.png` });
check('map-ships-with-app', !(await phone.getByTestId('relay-offer').innerText()).includes('Offline-Karte'));
await phone.getByTestId('relay-accept').click();
await phone.getByTestId('relay-done').waitFor({ timeout: 15000 });
await phone.screenshot({ path: `${out}/relay-done.png` });
await phone.getByTestId('relay-close').click();
await phone.waitForTimeout(800);
const counts = await phone.evaluate(() => window.__asTacCounts());
check('all-elements-arrived', counts.elements === elements, `${counts.elements}/${elements}`);
check('view-only', counts.readOnly === 1);

// A newer state: only the difference is reported, the open plan is updated in place.
await admin.keyboard.press('Escape');
await admin.waitForTimeout(300);
await admin.keyboard.press('Escape');
// (A click can land on an object of the template and select it instead: try the next spot.)
let more = elements;
for (const [x, y] of [[260, 270], [400, 260], [730, 270], [330, 390]]) {
    if (more > elements) {
        break;
    }
    await admin.keyboard.press('m');
    await admin.mouse.click(x, y);
    await admin.waitForTimeout(400);
    more = await admin.evaluate(() => window.__asTacCounts().elements);
}
await admin.keyboard.press('Escape');
check('admin-edited', more === elements + 1, `${more}/${elements + 1}`);
await openWorkspaceSend(admin);
await admin.locator('[data-testid="relay-code"][data-blocks]').waitFor();
// This update goes as the QR code, the coarsest kind; the receiver is not told.
await admin.getByRole('radio', { name: 'QR', exact: true }).or(admin.getByRole('button', { name: 'QR', exact: true })).first().click();
await admin.locator(`[data-testid="relay-code"][data-mode="qr"]:not([data-blocks="${blocks}"])[data-blocks]`).waitFor();
results['qr-codes'] = Number(await admin.getByTestId('relay-code').getAttribute('data-blocks'));
shoot(film, await record(admin, Math.ceil(results['qr-codes'] * 1.9), SIZE), SIZE, 0.25);
// Received in field mode while recording an own path: mode, position and recording stay. (In a view-only
// plan the path is kept on the device, outside the plan.)
await phone.getByRole('button', { name: 'Feld', exact: true }).or(phone.getByRole('radio', { name: 'Feld', exact: true })).or(phone.getByRole('tab', { name: 'Feld', exact: true })).first().click();
await phone.getByTestId('locate').click();
await phone.locator('.fieldpanel__coord').waitFor();
await phone.getByTestId('record-start').click();
const walk = async (from) => {
    for (let i = 0; i < 3; i++) {
        await phoneContext.setGeolocation({ latitude: 52.3832 + (from + i) * 0.0003, longitude: 11.8187, accuracy: 6 });
        await phone.waitForTimeout(1100);
    }
};
await walk(1);
await phone.getByTestId('field-tools').click();
await phone.getByTestId('field-relay-receive').click();
await phone.getByTestId('relay-offer').waitFor({ timeout: 60000 });
check('offer-update', (await phone.getByTestId('relay-offer').getAttribute('data-decision')) === 'update');
check('offer-counts', (await phone.getByTestId('relay-changes').innerText()).includes('1 neu, 0 geändert, 0 entfernt'));
await phone.screenshot({ path: `${out}/relay-offer-update.png` });
await phone.getByTestId('relay-accept').click();
await phone.getByTestId('relay-done').waitFor({ timeout: 15000 });
check('updated-in-place', (await phone.evaluate(() => window.__asTacCounts().elements)) === more);
check('field-mode-stays', (await phone.locator('.ws').getAttribute('data-mode')) === 'field' && (await phone.locator('.fieldpanel__coord').count()) === 1);

// The receiver passes it on, unchanged, after a restart of the app; still view only, still offline.
await phone.getByTestId('relay-pass-on').click();
await phone.locator('[data-testid="relay-code"][data-blocks]').waitFor();
check('forwarded-as-signed', (await phone.getByTestId('relay-facts').innerText()).includes('Alex'));
await phone.screenshot({ path: `${out}/relay-forward-phone.png` });
await phone.keyboard.press('Escape');
const points = async () => Number(await phone.getByTestId('record-stop').locator('.num').textContent());
const before = await points();
await walk(4);
const after = await points();
check('recording-goes-on', before >= 2 && after > before, `${before} -> ${after}`);
await phone.getByTestId('record-stop').click();
await phone.waitForTimeout(500);
const ownPaths = async () => {
    if ((await phone.getByTestId('own-paths').count()) === 0) {
        await phone.getByTestId('field-tools').click();
    }
    return phone.getByTestId('own-path').count();
};
check('path-listed', (await ownPaths()) === 1);
check('path-not-in-plan', (await phone.evaluate(() => window.__asTacCounts().tracks)) === 0);
const path = await phone.evaluate(async () => {
    const open = indexedDB.open('as-tac-own-tracks');
    const db = await new Promise((resolve, reject) => Object.assign(open, { onsuccess: () => resolve(open.result), onerror: () => reject(open.error) }));
    const all = db.transaction('tracks').objectStore('tracks').getAll();
    const rows = await new Promise((resolve, reject) => Object.assign(all, { onsuccess: () => resolve(all.result), onerror: () => reject(all.error) }));
    db.close();
    return rows.map((row) => ({ id: row.id, points: row.segments.flat().map((point) => point.p) }));
});
check('path-saved', path.length === 1 && path[0].points.length === after, `${path[0]?.points.length}/${after}`);
for (const [name, value] of [['dark', 'dark'], ['red', 'red']]) {
    await appearance(phone, value);
    await phone.reload();
    // A restart leads straight back into the plan, in field mode.
    await phone.waitForSelector('.maplibregl-canvas');
    await phone.waitForTimeout(700);
    check(`view-only-after-restart-${name}`, (await phone.evaluate(() => window.__asTacCounts().readOnly)) === 1);
    check(`path-kept-after-restart-${name}`, (await ownPaths()) === 1);
    await phone.getByTestId('field-relay-send').click();
    await phone.locator('[data-testid="relay-code"][data-blocks]').waitFor();
    await phone.waitForTimeout(300);
    await phone.screenshot({ path: `${out}/relay-forward-${name}.png` });
    if (name === 'dark') {
        // The file holds the same bytes as the code.
        await phone.getByTestId('relay-file').click();
        await phone.waitForFunction(() => window.__shared);
        const text = planText(Buffer.from(await phone.evaluate(() => window.__shared)));
        const { plan } = JSON.parse(text);
        // As it would look after the rounding of what is passed on; the walked spots are not in the template.
        const spots = path[0].points.map(([lng, lat]) => `${Number(lng.toFixed(6))},${Number(lat.toFixed(6))}`);
        check('passed-on-is-the-update', plan.elements.length === more, `${plan.elements.length}/${more}`);
        check('passed-on-without-path', spots.length > 0 && !plan.tracks?.length && !text.includes(path[0].id) && !spots.some((spot) => text.includes(spot)), `${plan.tracks?.length ?? 0} paths, ${spots.filter((spot) => text.includes(spot)).length} of ${spots.length} spots`);
    }
    if (name === 'red') {
        await phone.setViewportSize({ width: 844, height: 390 });
        await phone.waitForTimeout(400);
        await phone.screenshot({ path: `${out}/relay-forward-landscape.png` });
        // Dark dots on red paper, as a camera sees them.
        shoot(film, await record(phone, Math.ceil(blocks * 1.9), SIZE), SIZE, 0.25);
        await phone.setViewportSize(PHONE.viewport);
    }
}
await phone.keyboard.press('Escape');
await phone.waitForTimeout(200);
if ((await phone.getByTestId('field-relay-receive').count()) === 0) {
    await phone.getByTestId('field-tools').click();
}
await phone.setViewportSize({ width: 844, height: 390 });
await phone.getByTestId('field-relay-receive').click();
const underway = () => phone.waitForFunction(() => Number(document.querySelector('[data-testid="relay-progress"]')?.getAttribute('aria-valuenow')) > 5, null, { timeout: 30000 }).catch(() => undefined);
await underway();
await phone.screenshot({ path: `${out}/relay-scan-red-landscape.png` });
await phone.setViewportSize(PHONE.viewport);
await phone.screenshot({ path: `${out}/relay-scan-red.png` });
await phone.getByTestId('relay-offer').waitFor({ timeout: 60000 });
await phone.screenshot({ path: `${out}/relay-same-red.png` });
check('red-code-readable-and-same', (await phone.getByTestId('relay-offer').getAttribute('data-decision')) === 'same');
check('nothing-left-the-app', foreign.length === 0, foreign.join(' ') || true);
await receiver.close();

// No camera, and a refused one: a clear text and the way by file.
for (const [name, options, args] of [['missing', { permissions: ['camera'] }, ['--use-fake-device-for-media-stream=device-count=0']], ['denied', {}, ['--use-fake-device-for-media-stream']]]) {
    const other = await playwright.chromium.launch({ channel: 'chromium', args });
    const page = await (await other.newContext({ ...PHONE, ...options })).newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base);
    await page.getByTestId('library-receive').first().click();
    // Already allowed: the camera starts by itself.
    await page.getByTestId('relay-start').or(page.getByTestId('relay-camera-problem')).first().waitFor();
    if (name === 'denied') {
        await page.getByTestId('relay-start').click();
    }
    const text = await page.getByTestId('relay-camera-problem').innerText({ timeout: 15000 }).catch(() => '');
    check(`camera-${name}`, /Kamera/.test(text), text);
    check(`camera-${name}-file`, (await page.getByTestId('relay-open-file').count()) === 1);
    await page.screenshot({ path: `${out}/relay-camera-${name}.png` });
    await other.close();
}
await sender.close();
console.log(JSON.stringify(results, null, 1));
console.log(errors.length ? errors.join('\n') : 'no page errors');
