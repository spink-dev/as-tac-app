// A whole plan by the moving code: first the plan with two layers of its map, then everything with the
// heights, to a device without network that never had that map (it does not ship with the app).
// Synthetic pictures, not phones. TERRAIN_TILES (folder of mth_z_x_y.webp) sends the real field at 1.5 m.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
const folder = mkdtempSync(join(tmpdir(), 'astac-full-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
const errors = [];
const results = {};
const check = (name, ok, detail) => {
    results[name] = detail ?? ok;
    if (!ok) {
        errors.push(`check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
    }
};
process.on('uncaughtException', (error) => {
    console.log(JSON.stringify(results, null, 1));
    console.log(`check failed: ${error.message}; ${errors.join('; ')}`);
    process.exit(1);
});
const watch = (page) => {
    page.setDefaultTimeout(20000);
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => msg.type() === 'error' && !/404|ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(msg.text()) && errors.push(msg.text()));
};
const command = async (page, text) => {
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.type(text);
    await page.waitForTimeout(300);
    await page.keyboard.press('Enter');
};
/** The map exactly as it lies in the database, and what is noted about it. */
const storedMap = (page, id) => page.evaluate(async (id) => {
    for (const { name } of await indexedDB.databases()) {
        const row = await new Promise((resolve) => {
            const open = indexedDB.open(name);
            open.onsuccess = () => {
                const db = open.result;
                if (![...db.objectStoreNames].includes('areas') || ![...db.objectStoreNames].includes('projects')) {
                    db.close();
                    resolve(null);
                    return;
                }
                const get = db.transaction('areas').objectStore('areas').get(id);
                get.onsuccess = () => {
                    db.close();
                    resolve(get.result ?? null);
                };
            };
        });
        if (row) {
            return { text: JSON.stringify(row.data), partial: row.meta.partial ?? null, count: row.data.features.length };
        }
    }
    return null;
}, id);

const ID = 'eigene-karte';
const text = readFileSync(new URL('../../public/maps/mahlwinkel.geojson', import.meta.url), 'utf8');
const map = {
    format: 'as-tac-map', formatVersion: 1, id: ID, name: 'Eigene Karte', bounds: [11.809, 52.375, 11.84, 52.387], dataTimestamp: '2026-10-01T11:57:06Z', source: 'OpenStreetMap via Overpass API',
    attribution: '© OpenStreetMap contributors', license: 'ODbL 1.0', byteSize: text.length, sha256: createHash('sha256').update(JSON.stringify(JSON.parse(text))).digest('hex'), data: JSON.parse(text),
};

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
await one.goto(base);
await one.getByRole('button', { name: 'Datei öffnen' }).click();
const [chooser] = await Promise.all([one.waitForEvent('filechooser'), one.getByTestId('import-pick').click()]);
await chooser.setFiles({ name: 'eigene.astac-map.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(map)) });
await one.getByTestId('import-plan-on-area').click();
await one.locator('dialog[open] input.input:not([type=search])').first().fill('Ganzer Plan');
await one.getByTestId('create-plan').click();
await one.waitForSelector('.maplibregl-canvas');
await one.waitForTimeout(1500);
const original = await storedMap(one, ID);
await command(one, 'Gelände');
await one.getByTestId('terrain-get').first().click();
await one.locator('[data-testid="terrain-download"][data-state="ready"]').first().waitFor({ timeout: 40000 });

await command(one, 'Teilen');
await one.getByTestId('relay-send').click();
await one.getByTestId('relay-claim').waitFor();
await one.locator('dialog[open] input.input').first().fill('Alex');
await one.getByTestId('relay-claim').click();
const code = one.getByTestId('relay-code');
const sum = one.getByTestId('relay-parts-sum');
const settled = async (match) => {
    await one.waitForFunction((source) => new RegExp(source).test(document.querySelector('[data-testid="relay-parts-sum"]')?.textContent ?? '') && Number(document.querySelector('[data-testid="relay-code"]')?.dataset.blocks) > 0, match, { timeout: 40000 });
    await one.waitForTimeout(300);
};
await settled('^Plan · ');
results['plan-only'] = await sum.innerText();
await one.getByTestId('relay-parts').locator('summary').click();
const part = (name) => one.getByTestId('relay-parts').getByRole('switch', { name });
await part(/OpenStreetMap/).check();
await settled('OpenStreetMap-Karte · ');
for (const name of [/^Wege/, /Gewässer/, /Wald/, /Übriges/]) {
    if (await part(name).count()) {
        await part(name).uncheck();
    }
}
await settled('Ebenen');
results.some = await sum.innerText();
await one.screenshot({ path: `${out}/relay-full-choose.png` });
const SIZE = dir ? 1000 : 700;
const film = async (name) => {
    await one.getByTestId('relay-parts-done').click();
    await one.waitForTimeout(300);
    const blocks = Number(await code.getAttribute('data-blocks'));
    const pictures = await record(one, Math.max(8, Math.ceil(blocks / 2.4)), SIZE);
    const file = join(folder, name);
    shoot(file, pictures, 0.05, { W: 1920, H: 1080, shots: 2 });
    return file;
};
const first = await film('first.y4m');
await one.screenshot({ path: `${out}/relay-full-code.png` });
await one.getByTestId('relay-parts').locator('summary').click();
await one.getByTestId('relay-parts-all').click();
await settled('^Plan, OpenStreetMap-Karte, Höhendaten · ');
results.all = await sum.innerText();
check('fits', await one.getByTestId('relay-coarser').count() === 0);
await one.screenshot({ path: `${out}/relay-full-all.png` });
await one.setViewportSize({ width: 390, height: 844 });
await one.waitForTimeout(400);
await one.getByTestId('relay-parts').scrollIntoViewIfNeeded();
await one.screenshot({ path: `${out}/relay-full-phone.png` });
check('no-sideways-scroll', await one.evaluate(() => document.querySelector('dialog[open]').scrollWidth <= document.querySelector('dialog[open]').clientWidth + 1));
results.targets = await one.getByTestId('relay-parts').locator('.switch').evaluateAll((list) => Math.min(...list.map((item) => Math.round(item.getBoundingClientRect().height))));
check('targets', results.targets >= 36, results.targets);
await one.setViewportSize({ width: 1440, height: 1000 });
await one.waitForTimeout(400);
const second = await film('second.y4m');

/** The same device both times: what it stored the first time is still there. */
async function receive(file, prepare) {
    const phone = await playwright.chromium.launchPersistentContext(join(folder, 'phone'), {
        channel: 'chromium', args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${file}`],
        viewport: { width: 1280, height: 900 }, locale: 'de-CH', timezoneId: 'Europe/Berlin', permissions: ['camera'],
    });
    const asked = [];
    phone.on('request', (request) => /mapterhorn|overpass/.test(request.url()) && asked.push(request.url()));
    const page = phone.pages()[0] ?? await phone.newPage();
    watch(page);
    await page.goto(base);
    await page.evaluate(() => navigator.serviceWorker?.ready.then(() => true));
    await page.waitForTimeout(1500);
    await phone.setOffline(true);
    await prepare(page);
    const began = Date.now();
    await page.getByTestId('relay-start').or(page.getByTestId('relay-progress')).or(page.getByTestId('relay-offer')).first().waitFor();
    if (await page.getByTestId('relay-start').count()) {
        await page.getByTestId('relay-start').click().catch(() => undefined);
    }
    await page.getByTestId('relay-offer').or(page.getByTestId('relay-error')).first().waitFor({ timeout: 90000 });
    return { phone, page, asked, seconds: Math.round((Date.now() - began) / 1000) };
}

{
    const { phone, page, seconds } = await receive(first, async (page) => {
        check('map-unknown-before', await storedMap(page, ID) === null);
        await page.getByRole('button', { name: /Empfangen/ }).first().click();
    });
    results['seconds-some'] = seconds;
    const offer = page.getByTestId('relay-offer');
    check('extras-named', /Strassen, Gebäude/.test(await offer.innerText()) && !/fehlt hier/.test(await offer.innerText()), (await offer.innerText()).replace(/\s+/g, ' ').slice(0, 260));
    await page.screenshot({ path: `${out}/relay-full-offer-some.png` });
    await page.getByTestId('relay-accept').click();
    await page.getByTestId('relay-done').waitFor({ timeout: 30000 });
    await page.getByTestId('relay-close').click();
    const got = await storedMap(page, ID);
    check('partial', JSON.stringify(got?.partial) === '["roads","buildings"]', JSON.stringify(got?.partial));
    const wanted = JSON.parse(original.text).features.filter(({ properties: p }) => p.building || (p.highway && !['track', 'path', 'footway', 'cycleway', 'bridleway', 'steps', 'pedestrian', 'platform'].includes(p.highway)));
    check('partial-exact', got?.text === JSON.stringify({ type: 'FeatureCollection', features: wanted }), `${got?.count} of ${wanted.length}`);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${out}/relay-full-map-some.png` });
    await phone.close();
}
{
    const { phone, page, asked, seconds } = await receive(second, async (page) => {
        await page.getByText('Ganzer Plan').first().click();
        const open = page.getByRole('button', { name: /Öffnen|Weiter/ });
        await page.waitForTimeout(800);
        if (!(await page.locator('.maplibregl-canvas').count()) && await open.count()) {
            await open.first().click();
        }
        await page.waitForSelector('.maplibregl-canvas');
        await page.waitForTimeout(1500);
        await page.screenshot({ path: `${out}/relay-full-map-before.png` });
        await command(page, 'Teilen');
        await page.getByRole('button', { name: 'Empfangen' }).first().click();
    });
    results['seconds-all'] = seconds;
    const offer = page.getByTestId('relay-offer');
    check('same-plan', await offer.getAttribute('data-decision') === 'same', await offer.getAttribute('data-decision'));
    await page.screenshot({ path: `${out}/relay-full-offer-all.png` });
    await page.getByTestId('relay-extras-take').click();
    await page.getByTestId('relay-info').or(page.getByTestId('relay-done')).or(page.getByTestId('relay-error')).first().waitFor({ timeout: 60000 });
    results.said = (await page.locator('dialog[open]').innerText()).replace(/\s+/g, ' ').slice(0, 200);
    await page.screenshot({ path: `${out}/relay-full-done.png` });
    const got = await storedMap(page, ID);
    check('whole', got?.partial === null, JSON.stringify(got?.partial));
    check('map-identical', got?.text === original.text, `${got?.count} of ${original.count}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(2000);
    await page.screenshot({ path: `${out}/relay-full-map-all.png` });
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const points = Array.from({ length: 400 }, () => [11.8095 + 0.03 * random(), 52.3753 + 0.0114 * random()]);
    const heights = (target) => target.evaluate(async ({ id, points }) => {
        const list = [];
        for (const point of points) {
            const sample = await window.__asTacHeight(id, point);
            list.push(sample && JSON.stringify(sample));
        }
        return list;
    }, { id: ID, points });
    const [a, b] = [await heights(one), await heights(page)];
    const different = a.filter((value, i) => value === null || value !== b[i]).length;
    check('heights-identical', different === 0, `${different} of ${points.length} differ`);
    check('no-request', asked.length === 0, asked.length);
    await phone.close();
}
await sender.close();
console.log(JSON.stringify({ results, errors }, null, 1));
console.log(errors.length ? `check failed: ${errors.join('; ')}` : 'no page errors');
process.exit(errors.length ? 1 : 0);
