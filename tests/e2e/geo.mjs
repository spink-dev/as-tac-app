// Image map alignment: honest accuracy, pair list, deleting a wrong pair. Against a running preview.
// Usage: BASE_URL=http://localhost:4000 node tests/e2e/geo.mjs <outdir>
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
let playwright;
try {
    playwright = require('playwright');
} catch {
    playwright = require('/opt/npm-tools/node_modules/playwright');
}
const [out = 'tests/e2e/screenshots'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const base = process.env.BASE_URL ?? 'http://localhost:4000';

/** A plain grey square with a grid, as a stand-in for a map picture. */
function makePng(size) {
    const { deflateSync, crc32 } = require('node:zlib');
    const chunk = (type, data) => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(body) >>> 0);
        return Buffer.concat([length, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header[8] = 8;
    header[9] = 0;
    const rows = [];
    for (let y = 0; y < size; y++) {
        const row = Buffer.alloc(1 + size, 225);
        row[0] = 0;
        for (let x = 0; x < size; x++) {
            if (x % 32 === 0 || y % 32 === 0) {
                row[1 + x] = 120;
            }
        }
        rows.push(row);
    }
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const sketch = join(mkdtempSync(join(tmpdir(), 'astac-geo-')), 'plan.png');
writeFileSync(sketch, makePng(256));

const errors = [];
const check = (ok, message) => {
    if (!ok) {
        console.log('check failed:', message);
        process.exitCode = 1;
    }
};
const browser = await playwright.chromium.launch();

async function openAligned({ appearance, locale, viewport, touch }) {
    const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, locale: 'de-CH', timezoneId: 'Europe/Berlin', reducedMotion: 'reduce' });
    await context.addInitScript(([look, language]) => {
        localStorage.setItem('as-tac.appearance', look);
        localStorage.setItem('as-tac.prefs', JSON.stringify({ v: 2, locale: language, onboarded: true, onlineBackground: false }));
    }, [appearance, locale]);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    await page.goto(base);
    await page.getByTestId('new-plan').first().click();
    await page.locator('input.input:not([type="search"]):visible').first().fill('Passpunkte');
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1500);
    await openMaps(page);
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: /Bildkarte hinzufügen|Add image map/ }).click();
    await (await chooser).setFiles(sketch);
    await page.waitForSelector('[data-testid="alignbar"]');
    await page.waitForTimeout(600);
    return { context, page };
}

async function openMaps(page) {
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
    await page.waitForFunction(() => document.activeElement?.closest('.palette'));
    await page.keyboard.type((await page.evaluate(() => document.documentElement.lang)) === 'en' ? 'Maps' : 'Karten');
    await page.keyboard.press('Enter');
    await page.locator('.palette-backdrop').waitFor({ state: 'detached' });
}

/** Tap the image at `from`, then the map at `to` (fractions of the map). */
async function setPair(page, touch, from, to = from) {
    const map = await page.getByTestId('map').boundingBox();
    for (const [fx, fy] of [from, to]) {
        const at = [map.x + map.width * fx, map.y + map.height * fy];
        await (touch ? page.touchscreen.tap(...at) : page.mouse.click(...at));
        // As quick as a double tap: that must set the pair, not zoom the map.
        await page.waitForTimeout(200);
    }
}
const bar = (page) => page.getByTestId('alignbar');
const badge = (page) => page.getByTestId('align-error');

// ---- Desktop, German, by mouse ----
{
    const { context, page } = await openAligned({ appearance: 'day', locale: 'de', viewport: { width: 1440, height: 900 }, touch: false });
    await setPair(page, false, [0.2, 0.17]);
    await setPair(page, false, [0.66, 0.42]);
    check(await badge(page).count() === 0, 'two pairs must not show an accuracy');
    check(/Genauigkeit offen/.test(await bar(page).textContent()), 'two pairs should say that the accuracy is open');
    const row = page.locator('.image-row').first();
    check(/nicht messbar/.test(await row.textContent()) && !/–/.test(await row.locator('.list-row__meta').textContent()), 'the maps panel should say that two pairs cannot be measured');

    await setPair(page, false, [0.66, 0.17]);
    await page.locator('.pairs__summary').click();
    check(/Mit weniger als 5 Paaren/.test(await bar(page).textContent()), 'three pairs should say that a wrong one cannot be told');
    // Closed again: the open list covers part of the map.
    await page.locator('.pairs__summary').click();
    await setPair(page, false, [0.2, 0.42]);
    await setPair(page, false, [0.56, 0.26]);
    // The wrong one comes last: every fit moves the image, and the exact pairs above must stay exact.
    await setPair(page, false, [0.45, 0.3], [0.52, 0.3]);
    await page.locator('.pairs__summary').click();
    const bad = await badge(page).textContent();
    console.log('with a wrong pair:', bad, '|', (await page.locator('.pairs__summary').textContent()).trim());
    check(await badge(page).evaluate((node) => node.classList.contains('badge--danger') || node.classList.contains('badge--warn')), 'a wrong pair should turn the badge');
    check(/Paar 6: wahrscheinlich falsch/.test(await page.locator('.pairs__summary').textContent()), 'pair 6 should be singled out');
    await page.screenshot({ path: `${out}/geo-wrong-pair.png` });

    await page.getByRole('button', { name: 'Paar 6 löschen' }).focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    console.log('after deleting it:', await badge(page).textContent(), '| rows', await page.locator('.pairs__row').count());
    check(await page.locator('.pairs__row').count() === 5, 'deleting should leave five pairs');
    check(await badge(page).evaluate((node) => node.classList.contains('badge--ok')), 'the rest should fit well');
    await page.getByRole('button', { name: /Paar 2 auf der Karte zeigen/ }).click();
    check(await page.locator('.pairs__row.is-active').count() === 1, 'the shown pair should be marked');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/geo-clean.png` });

    await page.getByRole('button', { name: 'Passpunkte löschen' }).click();
    await page.waitForTimeout(300);
    for (const at of [[0.4, 0.2], [0.45, 0.2], [0.45, 0.28], [0.4, 0.28]]) {
        await setPair(page, false, at);
    }
    check(/kleinen Teil des Bildes/.test(await bar(page).textContent()), 'pairs in one spot should warn about the rest of the image');
    check(!(await badge(page).evaluate((node) => node.classList.contains('badge--ok'))), 'pairs in one spot must not count as good');
    await page.screenshot({ path: `${out}/geo-narrow.png` });
    await context.close();
}

// ---- Phone sizes, by touch ----
for (const [name, viewport, appearance, locale, spots] of [
    ['phone', { width: 390, height: 844 }, 'dark', 'de', [[0.2, 0.36], [0.6, 0.36], [0.6, 0.44], [0.2, 0.44]]],
    ['landscape', { width: 844, height: 390 }, 'red', 'en', [[0.24, 0.4], [0.44, 0.4], [0.44, 0.8], [0.24, 0.8]]],
]) {
    const { context, page } = await openAligned({ appearance, locale, viewport, touch: true });
    await page.screenshot({ path: `${out}/geo-${name}-start.png` });
    const scale = () => page.locator('.scalebar, .maplibregl-ctrl-scale, [data-testid="scale"]').first().textContent().catch(() => null);
    const before = await scale();
    for (const at of spots) {
        await setPair(page, true, at);
    }
    const pairs = await page.locator('.pairs__row').count();
    console.log(name, 'pairs set by touch:', pairs);
    check(pairs === spots.length, `${name}: only ${pairs} of ${spots.length} pairs were set by touch`);
    check(await badge(page).count() === 1, `${name}: no accuracy shown`);
    check(before === (await scale()), `${name}: tapping pairs zoomed the map (${before} to ${await scale()})`);
    await page.screenshot({ path: `${out}/geo-${name}-closed.png` });
    check(await page.getByTestId('align-done').evaluate((node) => { const r = node.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') === node; }), `${name}: «Done» is not reachable`);
    if (pairs > 0) {
        await page.locator('.pairs__summary').tap();
        const size = await page.locator('.pairs__row .icon-btn').first().boundingBox();
        check(size.width >= 48 && size.height >= 48, `${name}: delete button is ${size.width}x${size.height}`);
        const box = await bar(page).boundingBox();
        check(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, `${name}: the bar leaves the screen ${JSON.stringify(box)}`);
        check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: page scrolls sideways`);
        await page.screenshot({ path: `${out}/geo-${name}.png` });
        await page.locator('.pairs__row .icon-btn').first().tap();
        await page.waitForTimeout(300);
        check(await page.locator('.pairs__row').count() === pairs - 1, `${name}: deleting by touch`);
    }
    await context.close();
}

// ---- Labels on the map: north reference, crossing outline, grid at a zone limit (canvas: see the screenshots) ----
{
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'de-CH', timezoneId: 'Europe/Berlin', reducedMotion: 'reduce' });
    await context.addInitScript(() => {
        localStorage.setItem('as-tac.appearance', 'day');
        localStorage.setItem('as-tac.prefs', JSON.stringify({ v: 2, locale: 'de', onboarded: true, onlineBackground: false, northRef: 'magnetic' }));
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    await page.goto(base);
    await page.getByTestId('new-plan').first().click();
    await page.locator('input.input:not([type="search"]):visible').first().fill('Gitter');
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1500);
    await page.keyboard.press('b');
    await page.mouse.click(400, 300);
    await page.mouse.move(700, 420, { steps: 4 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/geo-bearing.png` });
    await page.keyboard.press('Escape');
    await page.keyboard.press('z');
    for (const at of [[400, 300], [700, 500], [700, 300]]) {
        await page.mouse.click(...at);
        await page.waitForTimeout(550);
    }
    await page.mouse.move(400, 500, { steps: 4 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/geo-crossing.png` });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Ebenen' }).first().click();
    await page.getByText('1 km', { exact: true }).click();
    await page.mouse.move(400, 450);
    for (let i = 0; i < 9; i++) {
        await page.mouse.wheel(0, 200);
        await page.waitForTimeout(250);
    }
    // The limit between zones 32 and 33 lies 12 km east.
    await page.mouse.move(850, 700);
    await page.mouse.down();
    await page.mouse.move(250, 700, { steps: 8 });
    await page.waitForTimeout(200);
    await page.mouse.up();
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${out}/geo-grid.png` });
    await context.close();
}

console.log(errors.length ? `errors:\n${errors.join('\n')}` : 'no page errors');
if (errors.length) {
    process.exitCode = 1;
}
await browser.close();
