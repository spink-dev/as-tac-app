// The ground of a field from one device to another by the moving colour code, filmed through Chromium's
// fake camera, and compared height by height. Without TERRAIN_TILES only the coarsest zoom is served
// (one tile standing in for both that the field touches: small and quick); with a folder of real tiles (mth_z_x_y.webp) the full field at 1.5 m is sent.
// Synthetic pictures, not phones: this proves the chain and the exact copy, not how real cameras cope.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { record, shoot } from './_relay-film.mjs';
const require = createRequire(import.meta.url);
let playwright;
try {
    playwright = require('playwright');
} catch {
    playwright = require('/opt/npm-tools/node_modules/playwright');
}
const out = process.argv[2] ?? 'tests/e2e/screenshots';
mkdirSync(out, { recursive: true });
const base = process.env.BASE_URL ?? 'http://localhost:4000';
const dir = process.env.TERRAIN_TILES;
const fixtures = new URL('../fixtures/terrain/', import.meta.url).pathname;
const folder = mkdtempSync(join(tmpdir(), 'astac-ground-'));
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
    page.setDefaultTimeout(20000);
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => msg.type() === 'error' && !/404|ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(msg.text()) && errors.push(msg.text()));
};
const openTerrain = async (page) => {
    await page.goto(base);
    await page.getByTestId('new-plan').click();
    await page.locator('dialog[open] input.input:not([type=search])').first().fill('Geländetest');
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1500);
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.type('Gelände');
    await page.waitForTimeout(250);
    await page.keyboard.press('Enter');
    await page.getByTestId('terrain-panel').waitFor();
};
const ready = (page) => page.locator('[data-testid="terrain-download"][data-state="ready"]').first().waitFor({ timeout: 40000 });
const stored = (page) => page.evaluate(async () => {
    const { name } = (await indexedDB.databases()).find((item) => /terrain/.test(item.name));
    return new Promise((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const all = open.result.transaction('sets').objectStore('sets').getAll();
            all.onsuccess = () => {
                open.result.close();
                resolve(all.result[0]);
            };
        };
    });
});
const heights = (page, id, points) => page.evaluate(async ({ id, points }) => {
    const list = [];
    for (const point of points) {
        const sample = await window.__asTacHeight(id, point);
        list.push(sample && JSON.stringify(sample));
    }
    return list;
}, { id, points });

const sender = await playwright.chromium.launch();
const laptop = await sender.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'de-CH', timezoneId: 'Europe/Berlin', deviceScaleFactor: 2 });
await laptop.route(/mapterhorn\.com/, async (route) => {
    const match = /\/(\d+)\/(\d+)\/(\d+)\.webp$/.exec(route.request().url());
    const file = match && (dir ? `${dir}/mth_${match.slice(1).join('_')}.webp` : match[1] === '12' ? `${fixtures}12-2182-1345.webp` : null);
    const headers = { 'access-control-allow-origin': '*' };
    await (file && existsSync(file) ? route.fulfill({ path: file, contentType: 'image/webp', headers }) : route.fulfill({ status: 404, headers }));
});
const one = await laptop.newPage();
watch(one);
await openTerrain(one);
await one.getByTestId('terrain-get').first().click();
await ready(one);
const sent = await stored(one);
await one.getByTestId('terrain-pass').first().click();
const code = one.getByTestId('relay-code');
await code.waitFor();
await one.waitForFunction(() => Number(document.querySelector('[data-testid="relay-code"]')?.dataset.blocks) > 0);
const blocks = Number(await code.getAttribute('data-blocks'));
results.facts = await one.getByTestId('relay-ground-facts').innerText();
results.codes = blocks;
await one.screenshot({ path: `${out}/relay-ground-send.png` });
const SIZE = dir ? 1000 : 700;
/** As the whole-screen code, filmed with the whole camera picture; with the real field after a start in «Schnell». */
async function filmScreen() {
    const first = dir ? await record(one, 4, SIZE) : [];
    const open = one.getByRole('button', { name: /Vollbild/ });
    const wall = one.locator('[data-testid="relay-wall"][data-tiles]');
    await one.setViewportSize({ width: 390, height: 844 });
    await open.click();
    await wall.waitFor();
    await one.waitForTimeout(600);
    check('upright', (await wall.getAttribute('data-tiles')) === '10', await wall.getAttribute('data-tiles'));
    results.targets = await one.locator('.relay-wall button').evaluateAll((list) => list.map((item) => Math.round(item.getBoundingClientRect().height)).join());
    await one.screenshot({ path: `${out}/relay-screen-phone.png` });
    await one.getByRole('button', { name: 'Schliessen' }).last().click();
    await wall.waitFor({ state: 'detached' });
    await one.setViewportSize({ width: 1440, height: 1000 });
    await open.click();
    await wall.waitFor();
    await one.waitForTimeout(600);
    results.tiles = Number(await wall.getAttribute('data-tiles'));
    await one.screenshot({ path: `${out}/relay-screen-send.png` });
    const { width, height } = await wall.evaluate(({ width, height }) => ({ width, height }));
    const scale = 0.94 * Math.min(1920 / width, 1080 / height);
    const pictures = [...first, ...await record(one, Math.max(6, Math.ceil((1.4 * blocks) / results.tiles)), [width, height].map((side) => Math.round(side * scale)), '[data-testid="relay-wall"]')];
    results.pictures = pictures.length;
    shoot(film, pictures, 0, { W: 1920, H: 1080, shots: 3 });
    await one.keyboard.press('Escape');
    await wall.waitFor({ state: 'detached' });
    check('back-to-the-round-code', await code.isVisible());
}
async function filmRound() {
    // Fast colour pictures carry four parts each. The sender switches to «Sicher» and back: both have to be recognised, and the progress stays.
    check('starts fast', await code.getAttribute('data-mode') === 'fast');
    const some = Math.max(6, Math.ceil(blocks / 16));
    const pictures = await record(one, some, SIZE);
    await one.getByRole('radio', { name: 'Sicher' }).or(one.getByRole('button', { name: 'Sicher' })).first().click();
    await one.locator('[data-testid="relay-code"][data-mode="safe"]').waitFor();
    await one.screenshot({ path: `${out}/relay-ground-safe.png` });
    pictures.push(...await record(one, some, SIZE));
    await one.getByRole('radio', { name: 'Schnell' }).or(one.getByRole('button', { name: 'Schnell' })).first().click();
    await one.locator('[data-testid="relay-code"][data-mode="fast"]').waitFor();
    pictures.push(...await record(one, Math.max(8, Math.ceil(blocks / 4)), SIZE));
    results.pictures = pictures.length;
    shoot(film, pictures, dir ? 0.08 : 0.25, dir ? { W: 1920, H: 1080, shots: 2 } : { W: 960, H: 720 });
}
await (process.env.RELAY_CODE === 'screen' ? filmScreen() : filmRound());

// The other device gets no height tiles from the network at all.
const receiver = await playwright.chromium.launch({ channel: 'chromium', args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${film}`] });
const phone = await receiver.newContext({ viewport: { width: 1280, height: 900 }, locale: 'de-CH', timezoneId: 'Europe/Berlin', permissions: ['camera'] });
const asked = [];
phone.on('request', (request) => request.url().includes('mapterhorn') && asked.push(request.url()));
const two = await phone.newPage();
watch(two);
await openTerrain(two);
await two.evaluate(() => navigator.serviceWorker?.ready.then(() => true));
await two.waitForTimeout(1500);
await phone.setOffline(true);
const began = Date.now();
await two.getByTestId('terrain-receive').first().click();
await two.getByTestId('relay-start').or(two.getByTestId('relay-progress')).or(two.getByTestId('relay-ground')).first().waitFor();
if (await two.getByTestId('relay-start').count()) {
    await two.getByTestId('relay-start').click().catch(() => undefined);
}
// The small field is through before the view widens.
if (dir && process.env.RELAY_CODE === 'screen') {
    await two.locator('.relay-finder[data-wide]').waitFor();
    await two.screenshot({ path: `${out}/relay-screen-scan.png` });
}
await two.getByTestId('relay-ground').waitFor({ timeout: 90000 });
results.seconds = Math.round((Date.now() - began) / 1000);
await two.screenshot({ path: `${out}/relay-ground-offer.png` });
await two.getByTestId('relay-ground-take').click();
await two.getByTestId('relay-ground-done').or(two.getByTestId('relay-error')).first().waitFor({ timeout: 40000 });
check('stored', await two.getByTestId('relay-ground-done').count() === 1, await two.locator('dialog[open]').innerText());
await two.screenshot({ path: `${out}/relay-ground-done.png` });
await two.keyboard.press('Escape');
await ready(two);
const got = await stored(two);
check('received', got.received === true && got.state === 'ready');
check('no-request', asked.length === 0, asked.length);

const [w, s, e, n] = sent.bounds;
let seed = 11;
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const points = Array.from({ length: 400 }, () => [w + (e - w) * (0.01 + 0.98 * random()), s + (n - s) * (0.01 + 0.98 * random())]);
const a = await heights(one, sent.areaId, points);
const b = await heights(two, got.areaId, points);
const different = a.filter((value, i) => value === null || value !== b[i]).length;
check('identical', different === 0, `${different} of ${points.length} differ, e.g. ${a[0]} / ${b[0]}`);
check('same-relief', sent.interval === got.interval && JSON.stringify(sent.stats) === JSON.stringify(got.stats), JSON.stringify([sent.stats, got.stats]));
check('outside', (await heights(two, got.areaId, [[w - 0.001, s]]))[0] === null);
await two.waitForTimeout(1500);
await two.screenshot({ path: `${out}/relay-ground-map.png` });
await one.keyboard.press('Escape');
await one.waitForTimeout(800);
await one.screenshot({ path: `${out}/relay-ground-original.png` });
await sender.close();
await receiver.close();
console.log(JSON.stringify({ results, errors }, null, 1));
console.log(errors.length ? `check failed: ${errors.join('; ')}` : 'no page errors');
process.exit(errors.length ? 1 : 0);
