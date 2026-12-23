// Terrain («Gelände») run. Usage: BASE_URL=… node tests/e2e/terrain.mjs <outdir>
// Elevation tiles come from tests/fixtures/terrain; TERRAIN_TILES=<dir with mth_z_x_y.webp> serves a full set,
// TERRAIN_LIVE=1 lets the app ask the real server.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
const live = process.env.TERRAIN_LIVE === '1';
const dir = process.env.TERRAIN_TILES;
const fixtures = new URL('../fixtures/terrain/', import.meta.url).pathname;
const { heights } = JSON.parse(readFileSync(`${fixtures}heights.json`, 'utf8'));

const browser = await playwright.chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'de-CH', timezoneId: 'Europe/Berlin' });
await context.addInitScript(() => {
    if (!localStorage.getItem('as-tac.appearance')) {
        localStorage.setItem('as-tac.appearance', 'day');
    }
});
const asked = [];
let delay = 0;
context.on('request', (request) => request.url().includes('mapterhorn.com') && asked.push(request.url()));
if (!live) {
    await context.route(/mapterhorn\.com/, async (route) => {
        const match = /\/(\d+)\/(\d+)\/(\d+)\.webp$/.exec(route.request().url());
        const file = match && (dir ? `${dir}/mth_${match.slice(1).join('_')}.webp` : `${fixtures}${match.slice(1).join('-')}.webp`);
        if (delay) {
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
        const headers = { 'access-control-allow-origin': '*' };
        await (file && existsSync(file) ? route.fulfill({ path: file, contentType: 'image/webp', headers }) : route.fulfill({ status: 404, headers, body: '' })).catch(() => undefined);
    });
}
const page = await context.newPage();
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (msg) => msg.type() === 'error' && !/404|ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(msg.text()) && errors.push(msg.text()));
const check = (ok, message) => {
    if (!ok) {
        console.log('check failed:', message);
        process.exitCode = 1;
    }
};
const shot = (name) => page.screenshot({ path: `${out}/terrain-${name}.png` });
const settle = (ms = 900) => page.waitForTimeout(ms);
const row = () => page.getByTestId('terrain-download').first();
const openTerrain = async () => {
    if (!(await page.getByTestId('terrain-panel').count())) {
        await page.keyboard.press('ControlOrMeta+k');
        await page.keyboard.type('Gelände');
        await settle(250);
        await page.keyboard.press('Enter');
    }
    await page.getByTestId('terrain-panel').waitFor();
};

await page.goto(base);
await page.getByTestId('new-plan').click();
await page.locator('dialog[open] input.input:not([type=search])').first().fill('Geländetest');
await page.getByTestId('create-plan').click();
await page.waitForSelector('.maplibregl-canvas');
await settle(1500);
await openTerrain();
check(asked.length === 0, `terrain was fetched before a tap: ${asked[0]}`);
check(!(await page.getByTestId('terrain-credit').count()), 'terrain credit without terrain');
await shot('before');

// Abort, then resume with the rest only.
if (!live) {
    delay = 250;
    await page.getByTestId('terrain-get').click();
    await page.waitForFunction(() => Number(document.querySelector('[data-testid="terrain-download"] [role="progressbar"]')?.getAttribute('aria-valuenow')) > 15);
    await shot('loading');
    await page.getByTestId('terrain-cancel').click();
    await page.waitForSelector('[data-testid="terrain-download"][data-state="partial"]');
    delay = 0;
}
await page.getByTestId('terrain-get').click();
await page.waitForSelector('[data-testid="terrain-download"][data-state="ready"]', { timeout: 60000 });
const tileRequests = asked.filter((url) => url.endsWith('.webp'));
console.log(`tiles asked: ${tileRequests.length}, distinct: ${new Set(tileRequests).size}; ${await row().innerText()}`.replace(/\n/g, ' '));

// Real decoding in the browser against heights read with another decoder.
const readHeights = () => page.evaluate(async (points) => Promise.all(points.map((point) => window.__asTacHeight('mahlwinkel', point))), heights.map((entry) => entry.point));
const compare = async (when) => {
    const got = await readHeights();
    const worst = Math.max(...got.map((sample, i) => (sample && sample.z === heights[i].z ? Math.abs(sample.h - heights[i].h) : Infinity)));
    console.log(`${when}: ${got.length} heights, largest difference ${worst.toFixed(4)} m`);
    check(worst < 0.01, `heights differ by ${worst} m (${when})`);
};
await compare('online');
await settle(1500);
await shot('day');
check(/Mapterhorn/.test(await page.getByTestId('terrain-credit').innerText()), 'credit missing on the map');
check(/überhöht/.test(await page.getByTestId('terrain-exaggeration').innerText()), 'exaggeration is not named');

check((await page.evaluate(() => window.__asTacContours())) > 0, 'no contours right after the download');

// The switch changes the map.
const mapBox = await page.getByTestId('map').boundingBox();
const middle = { x: mapBox.x + 200, y: mapBox.y + 180, width: 500, height: 450 };
const lit = await page.screenshot({ clip: middle });
await page.getByRole('switch', { name: 'Schummerung' }).click();
await page.getByRole('switch', { name: /Höhenlinien/ }).click();
await settle();
check(Buffer.compare(lit, await page.screenshot({ clip: middle })) !== 0, 'switching the terrain off changes nothing');
check(!(await page.getByTestId('terrain-credit').count()), 'credit stays although nothing is drawn');
await page.getByRole('switch', { name: 'Schummerung' }).click();
await page.getByRole('switch', { name: /Höhenlinien/ }).click();

// Measure two points: profile, facts, line of sight, height in the readout.
const at = (fx, fy) => ({ x: mapBox.x + mapBox.width * fx, y: mapBox.y + mapBox.height * fy });
const measure = async (points) => {
    await page.getByTestId('terrain-panel').getByRole('button', { name: /messen/ }).click();
    for (const [fx, fy] of points) {
        const p = at(fx, fy);
        await page.mouse.click(p.x, p.y);
        await settle(450);
    }
    await page.keyboard.press('Enter');
    await settle(700);
};
if (!live && !dir) {
    // The fixtures hold one fine tile: this line crosses the 30 m model around it, so there is no verdict.
    await measure([[0.25, 0.4], [0.55, 0.62]]);
    await openTerrain();
    check(/zu grob/.test(await page.getByTestId('sight-off').innerText()), 'line of sight judged on coarse data');
}
// Inside that fine tile, left of the panel rail.
const { center } = await page.evaluate(() => window.__asTacCamera());
const PX_PER_M = 0.345;
const screen = (lng, lat) => [0.5 + ((lng - center[0]) * 67950 * PX_PER_M) / mapBox.width, 0.5 - ((lat - center[1]) * 111250 * PX_PER_M) / mapBox.height];
const inTile = [screen(11.8331, 52.3812), screen(11.8333, 52.377)];
await measure(inTile);
await openTerrain();
await page.getByTestId('profile').waitFor();
const facts = (await page.getByTestId('profile-facts').innerText()).replace(/\n/g, ' ');
console.log('profile:', facts);
check(/Aufstieg.*Abstieg.*Steilste/.test(facts), 'profile facts missing');
const sight = await page.getByTestId('sight').innerText();
console.log('sight:', sight.replace(/\n/g, ' '));
check(/^(Durch Gelände verdeckt|Gelände verdeckt nicht – Bewuchs und Gebäude nicht berücksichtigt)/.test(sight), 'unexpected verdict');
check(!/sicht frei/i.test(await page.getByTestId('terrain-panel').innerText()), 'promises a clear view');
await page.getByTestId('profile').focus();
await page.keyboard.press('End');
await page.keyboard.press('ArrowLeft');
check(/: -?\d+\.\d m/.test((await page.getByTestId('profile').getAttribute('aria-valuetext')) ?? ''), 'arrow keys do not move the spot');
await settle(300);
await shot('profile');
await page.getByTestId('profile').evaluate((element) => element.blur());
const hover = at(0.4, 0.5);
await page.mouse.move(hover.x, hover.y);
await settle(500);
const height = await page.getByTestId('readout-height').innerText().catch(() => '');
check(/\d+(\.\d)? m/.test(height), `no height in the readout: «${height}»`);
await measure([[0.25, 0.4], [0.4, 0.5], [0.55, 0.45]]);
check(!(await page.getByTestId('sight').count()), 'line of sight for more than two points');

// Appearances, sizes, language.
const reload = async () => {
    await page.reload();
    await page.waitForSelector('.maplibregl-canvas');
    await settle(2200);
};
const zoomIn = async () => {
    await page.mouse.move(mapBox.x + 900, mapBox.y + 480);
    for (let i = 0; i < 5; i++) {
        await page.mouse.wheel(0, -260);
        await settle(120);
    }
    await settle(1500);
};
await zoomIn();
await shot('day-near');
for (const appearance of ['dark', 'red']) {
    await page.evaluate((value) => localStorage.setItem('as-tac.appearance', value), appearance);
    await reload();
    await shot(appearance);
    await zoomIn();
    await shot(`${appearance}-near`);
}

// Everything again without a network.
await page.waitForFunction(() => navigator.serviceWorker?.controller !== null).catch(() => check(false, 'no service worker'));
const before = asked.length;
await context.setOffline(true);
await page.evaluate(() => localStorage.setItem('as-tac.appearance', 'day'));
await reload();
await compare('offline after reload');
check((await page.evaluate(() => window.__asTacContours())) > 0, 'no contours offline');
await openTerrain();
check((await row().getAttribute('data-state')) === 'ready', 'terrain not ready offline');
check(await page.getByTestId('terrain-credit').isVisible(), 'terrain not drawn offline');
await measure(inTile);
await openTerrain();
check(await page.getByTestId('sight').isVisible(), 'no line of sight offline');
await shot('offline');
check(asked.length === before, 'terrain asked the network after it was stored');
await context.setOffline(false);

for (const [name, width, heightPx] of [['phone', 390, 844], ['landscape', 844, 390]]) {
    await page.setViewportSize({ width, height: heightPx });
    await settle(900);
    await shot(name);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(wide <= 0, `${name}: page is ${wide}px too wide`);
}
await page.setViewportSize({ width: 1440, height: 900 });

// Removing it clears the store and the map.
await openTerrain();
await page.getByTestId('terrain-remove').click();
await page.getByTestId('terrain-get').waitFor();
const left = await page.evaluate(() => new Promise((resolve) => {
    const open = indexedDB.open('as-tac-terrain');
    open.onsuccess = () => {
        const count = open.result.transaction('tiles').objectStore('tiles').count();
        count.onsuccess = () => {
            open.result.close();
            resolve(count.result);
        };
    };
}));
check(left === 0, `${left} tiles left after removing`);
check(!(await page.getByTestId('terrain-credit').count()), 'credit left after removing');
console.log(errors.length ? `errors:\n${errors.join('\n')}` : 'no page errors');
if (errors.length) {
    process.exitCode = 1;
}
await browser.close();
