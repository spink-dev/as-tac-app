// Start screen, imports, backup and area download against `vite preview`. Usage: node tests/e2e/library.mjs <outdir>
// Every address outside the preview server is answered here: nothing is sent to a public service.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
let playwright;
try {
    playwright = require('playwright');
} catch {
    playwright = require('/opt/npm-tools/node_modules/playwright');
}
const out = process.argv[2] ?? 'tests/e2e/screenshots';
const base = process.env.BASE_URL ?? 'http://localhost:4000';
const browser = await playwright.chromium.launch();
const errors = [];
const check = (name, ok, detail = '') => {
    if (!ok) {
        errors.push(`check failed: ${name}${detail ? ` (${detail})` : ''}`);
    }
};

async function open(options = {}, setup) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'de-CH', timezoneId: 'Europe/Zurich', acceptDownloads: true, ...options });
    await context.addInitScript(() => {
        // A share sheet can't be operated here; without one the app downloads the file.
        Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });
    });
    await context.route((url) => url.origin !== new URL(base).origin && url.protocol.startsWith('http'), async (route) => {
        if (setup && await setup(route)) {
            return;
        }
        await route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
    page.on('console', (msg) => {
        if (msg.type() === 'error' && !/ERR_FAILED/.test(msg.text())) {
            errors.push(`console: ${msg.text()}`);
        }
    });
    await page.goto(base);
    return page;
}
const card = (page, name) => page.getByTestId('plan-card').filter({ hasText: name });
const file = (name, mimeType, text) => ({ name, mimeType, buffer: Buffer.from(text) });
async function pick(page, payload) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByTestId('import-pick').click()]);
    await chooser.setFiles(payload);
}
async function openImport(page) {
    await page.getByRole('button', { name: 'Datei öffnen' }).click();
}
async function createPlan(page, name) {
    await page.getByTestId('new-plan').click();
    await page.locator('dialog[open] [data-autofocus]').fill(name);
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(500);
    await page.getByTestId('back').click();
    await page.getByTestId('plan-hero').waitFor();
}

// --- First run: a real map, without a plan and without a network.
const page = await open();
await page.locator('.preview[data-ready="true"]').first().waitFor();
const painted = await page.locator('.preview canvas').first().evaluate((canvas) => {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4 * 97) {
        colors.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
    }
    return colors.size;
});
check('first-run-shows-a-map', painted > 6, `${painted} colours`);

// --- New plan: focus on the name, default name from field and day.
await page.getByTestId('new-plan').click();
await page.waitForTimeout(300);
check('new-plan-focus-on-name', await page.evaluate(() => document.activeElement?.hasAttribute('data-autofocus')));
const defaultName = await page.locator('dialog[open] [data-autofocus]').evaluate((input) => input.value || input.placeholder);
check('default-name-has-day', /\d{2}\.\d{2}\.\d{4}/.test(defaultName), defaultName);
await page.keyboard.press('Escape');
await page.locator('dialog[open]').waitFor({ state: 'detached' }).catch(() => undefined);

for (const name of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf']) {
    await createPlan(page, name);
}
check('last-plan-is-the-large-one', (await page.getByTestId('plan-hero').innerText()).includes('Golf'));
check('others-are-cards', (await page.getByTestId('plan-card').count()) === 6);

// --- Row menu: Escape and outside press close it, focus returns.
const menuButton = card(page, 'Bravo').getByTestId('plan-menu');
await menuButton.click();
await page.getByRole('menu').waitFor();
await page.keyboard.press('Escape');
check('menu-escape', (await page.getByRole('menu').count()) === 0);
check('menu-focus-returns', await menuButton.evaluate((button) => button === document.activeElement));
await menuButton.click();
await page.mouse.click(5, 450);
check('menu-outside', (await page.getByRole('menu').count()) === 0);

// --- Rename: Escape keeps the name, Enter changes it, and the order stays.
const order = () => page.getByTestId('plan-card').locator('.plan-card__title').allInnerTexts();
const before = await order();
check('six-titles', before.length === 6, before.join());
await menuButton.click();
await page.getByRole('menuitem', { name: 'Umbenennen' }).click();
await page.keyboard.type('Verworfen');
await page.keyboard.press('Escape');
check('rename-escape', (await order()).join() === before.join(), (await order()).join());
await menuButton.click();
await page.getByRole('menuitem', { name: 'Umbenennen' }).click();
await page.keyboard.press('ControlOrMeta+a');
await page.keyboard.type('Bravo neu');
await page.keyboard.press('Enter');
await card(page, 'Bravo neu').waitFor();
check('rename-keeps-order', (await order()).join() === before.join().replace('Bravo', 'Bravo neu'), (await order()).join());

// --- Pin, sort, search.
await card(page, 'Alpha').getByTestId('plan-menu').click();
await page.getByRole('menuitem', { name: 'Anheften' }).click();
await page.waitForTimeout(200);
check('pinned-first', (await order())[0].includes('Alpha'), (await order()).join());
await page.getByTestId('plan-search').fill('charl');
await page.waitForTimeout(200);
check('search', (await page.getByTestId('open-plan').count()) === 1);
await page.screenshot({ path: `${out}/library-search.png` });
await page.getByTestId('plan-search').fill('');

// --- Backup: one file with everything, restored on another device; nothing is overwritten.
check('backup-reminder', await page.getByTestId('backup-reminder').isVisible());
const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-all').click()]);
const backupPath = await download.path();
await page.getByTestId('backup-reminder').waitFor({ state: 'detached' });
check('backup-status', (await page.getByTestId('backup-status').innerText()).startsWith('Alles gesichert'), await page.getByTestId('backup-status').innerText());
await openImport(page);
await pick(page, { name: 'AS-TAC-Backup.astac', mimeType: 'application/octet-stream', buffer: readFileSync(backupPath) });
await page.getByTestId('backup-summary').waitFor();
check('backup-same-device-nothing-new', await page.getByTestId('backup-restore').isDisabled());
await page.keyboard.press('Escape');

const other = await open();
await openImport(other);
await pick(other, { name: 'AS-TAC-Backup.astac', mimeType: 'application/octet-stream', buffer: readFileSync(backupPath) });
await other.getByTestId('backup-summary').waitFor();
await other.screenshot({ path: `${out}/library-backup.png` });
await other.getByTestId('backup-restore').click();
await other.getByTestId('backup-result').waitFor();
await other.getByRole('button', { name: 'Fertig' }).click();
await other.getByTestId('plan-hero').waitFor();
check('backup-restored', (await other.getByTestId('open-plan').count()) >= 7, String(await other.getByTestId('open-plan').count()));

// --- An area in use stays and names its plans; an unused one goes and can be brought back.
const areas = page.getByTestId('area-installed').locator('.area-item');
await areas.first().getByRole('button', { name: /entfernen/ }).click();
await page.waitForTimeout(400);
const message = (await page.locator('.toast').allInnerTexts()).join();
check('area-in-use-names-plans', /«(Alpha|Bravo neu|Charlie|Delta|Echo|Foxtrot|Golf)»/.test(message), message);
check('area-in-use-stays', (await areas.count()) === 1);
await page.getByTestId('field-search').fill('Mahlwinkel');
await page.getByTestId('area-install').first().click();
await areas.nth(1).waitFor();
const second = areas.filter({ hasText: 'Mahlwinkel' });
await second.getByRole('button', { name: /entfernen/ }).click();
await second.waitFor({ state: 'detached' });
await page.getByRole('button', { name: 'Rückgängig' }).last().click();
await second.waitFor();
await page.getByTestId('field-search').fill('');

// A deleted plan that can still be brought back keeps its area.
const once = await open();
await createPlan(once, 'Einzelplan');
await once.getByTestId('plan-hero').getByTestId('plan-menu').click();
await once.getByRole('menuitem', { name: 'Löschen' }).click();
await once.getByTestId('plan-hero').waitFor({ state: 'detached' });
await once.getByTestId('area-installed').getByRole('button', { name: /entfernen/ }).first().click();
await once.waitForTimeout(300);
check('undoable-plan-keeps-area', (await once.locator('.toast').allInnerTexts()).join().includes('«Einzelplan»'), (await once.locator('.toast').allInnerTexts()).join());

// --- Fields: every catalogue entry can be found by name.
const catalogue = JSON.parse(readFileSync(new URL('../../src/config/maps.json', import.meta.url), 'utf8')).fields;
for (const field of [catalogue[0], catalogue[17], catalogue[catalogue.length - 1]]) {
    await page.getByTestId('field-search').fill(field.name);
    await page.waitForTimeout(150);
    const shown = await page.locator('.lib__side').innerText();
    check('field-search', shown.includes(field.name), field.name);
}
await page.getByTestId('field-search').fill('');

// --- GPX, KML, pictures, unknown files.
const gpx = '<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><wpt lat="52.38" lon="11.8"><name>Treff</name></wpt><trk><name>Lauf</name><trkseg><trkpt lat="52.38" lon="11.8"/><trkpt lat="52.381" lon="11.802"/><trkpt lat="52.383" lon="11.803"/></trkseg></trk></gpx>';
await openImport(page);
await pick(page, file('lauf.gpx', 'application/gpx+xml', gpx));
await page.getByTestId('import-geo').waitFor();
await page.screenshot({ path: `${out}/library-gpx.png` });
await page.getByTestId('geo-new-plan').click();
await page.waitForSelector('.maplibregl-canvas');
await page.waitForTimeout(600);
await page.getByTestId('back').click();
await page.getByTestId('plan-hero').waitFor();
check('gpx-becomes-a-plan', /2 Objekte/.test(await page.getByTestId('plan-hero').innerText()), await page.getByTestId('plan-hero').innerText());
await openImport(page);
await pick(page, file('gebiet.kml', '', '<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><name>P</name><Point><coordinates>11.8,52.38</coordinates></Point></Placemark></Document></kml>'));
await page.getByTestId('import-geo').waitFor();
await page.keyboard.press('Escape');
for (const [name, text] of [['boese.gpx', '<?xml version="1.0"?><!DOCTYPE gpx [<!ENTITY a "b">]><gpx><wpt lat="1" lon="1"><name>&a;</name></wpt></gpx>'], ['leer.gpx', '<gpx></gpx>'], ['was.docx', 'PK nope']]) {
    await openImport(page);
    await pick(page, file(name, '', text));
    await page.locator('dialog[open] [role="alert"]').waitFor();
    const said = await page.locator('dialog[open] [role="alert"]').innerText();
    if (name === 'was.docx') {
        check('unknown-file-lists-formats', /GPX/.test(said) && /KML/.test(said), said);
    }
    await page.keyboard.press('Escape');
}
const png = Buffer.from(await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    canvas.getContext('2d').fillRect(20, 20, 200, 100);
    return canvas.toDataURL('image/png').split(',')[1];
}), 'base64');
await openImport(page);
await pick(page, { name: 'karte.png', mimeType: 'image/png', buffer: png });
await page.getByTestId('import-picture').waitFor();
await page.getByTestId('picture-new-plan').click();
await page.waitForSelector('.maplibregl-canvas');
await page.waitForTimeout(3000);
await page.screenshot({ path: `${out}/library-picture.png` });

// --- Broken links are called links.
const broken = await open();
for (const hash of ['#join=ABC', '#plan=kaputt']) {
    await broken.goto('about:blank');
    await broken.goto(`${base}/${hash}`);
    const spoken = broken.locator('.toast').first();
    const said = await spoken.waitFor({ timeout: 5000 }).then(() => spoken.innerText()).catch(() => '');
    check('broken-link', /[Ll]ink/.test(said) && !/Datei/.test(said), `${hash}: ${said}`);
}

// --- A received plan says where its map is, and opens for the field first.
await once.getByRole('button', { name: 'Rückgängig' }).first().click().catch(() => undefined);
await createPlan(once, 'Zum Teilen');
await once.getByTestId('plan-hero').getByTestId('plan-menu').click();
const [shared] = await Promise.all([once.waitForEvent('download'), once.getByRole('menuitem', { name: /Teilen/ }).click()]);
const sharedFile = readFileSync(await shared.path());
const receiver = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
await openImport(receiver);
await pick(receiver, { name: 'plan.astac', mimeType: 'application/octet-stream', buffer: sharedFile });
await receiver.getByTestId('import-summary').waitFor();
await receiver.waitForTimeout(300);
await receiver.screenshot({ path: `${out}/library-received-phone.png` });
check('base-map-here', (await receiver.getByTestId('base-map').getAttribute('data-state')) === 'here', await receiver.getByTestId('base-map').innerText());
await receiver.getByTestId('import-field').click();
await receiver.waitForSelector('.maplibregl-canvas');
await receiver.getByTestId('fieldpanel').waitFor({ timeout: 8000 }).catch(() => check('opens-in-field-view', false));

// --- Its map is not here: still to load (catalogue field), or missing (someone's own area).
const setArea = (target, areaId) => target.evaluate((id) => new Promise((resolve, reject) => {
    const request = indexedDB.open('as-tac-v2');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        const tx = request.result.transaction(['projects', 'projectIndex'], 'readwrite');
        for (const name of ['projects', 'projectIndex']) {
            const store = tx.objectStore(name);
            store.openCursor().onsuccess = (event) => {
                const cursor = event.target.result;
                if (cursor) {
                    const row = cursor.value;
                    (row.data ?? row).areaId = id;
                    cursor.update(row);
                    cursor.continue();
                }
            };
        }
        tx.oncomplete = () => {
            request.result.close();
            resolve();
        };
    };
}), areaId);
for (const [areaId, state] of [['de-blackfield', 'loadable'], ['eigener-wald', 'missing']]) {
    await setArea(once, areaId);
    await once.reload();
    await once.getByTestId('plan-hero').getByTestId('plan-menu').click();
    const [sent] = await Promise.all([once.waitForEvent('download'), once.getByRole('menuitem', { name: /Teilen/ }).click()]);
    const phone = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await openImport(phone);
    await pick(phone, { name: 'plan.astac', mimeType: 'application/octet-stream', buffer: readFileSync(await sent.path()) });
    await phone.getByTestId('import-summary').waitFor();
    const line = phone.getByTestId('base-map');
    check(`base-map-${state}`, (await line.getAttribute('data-state')) === state, `${await line.getAttribute('data-state')}: ${await line.innerText()}`);
    if (state === 'missing') {
        await phone.getByTestId('import-field').click();
        await phone.getByTestId('base-map-notice').waitFor({ timeout: 8000 }).catch(() => check('missing-map-stays-announced', false));
        await phone.waitForTimeout(4000);
        const covered = await phone.getByTestId('base-map-notice').evaluate((notice) => {
            const n = notice.getBoundingClientRect();
            return Array.from(document.querySelectorAll('button')).filter((button) => {
                const b = button.getBoundingClientRect();
                return !notice.contains(button) && b.width > 0 && b.left < n.right && b.right > n.left && b.top < n.bottom && b.bottom > n.top;
            }).map((button) => button.getAttribute('aria-label') ?? button.textContent);
        });
        check('missing-map-notice-covers-no-button', covered.length === 0, covered.join());
        check('missing-map-notice-persists', await phone.getByTestId('base-map-notice').isVisible());
        await phone.screenshot({ path: `${out}/library-missing-map-phone.png` });
    }
    await phone.context().close();
}

// --- Streamer Safe: leaving the plan shows no plan content on the start screen, not for one frame.
const stream = await open({ timezoneId: 'Europe/Berlin' });
await stream.getByTestId('new-plan').click();
await stream.getByRole('radio', { name: 'Dark Emergency' }).click();
await stream.getByTestId('create-plan').click();
await stream.waitForSelector('.maplibregl-canvas');
await stream.waitForTimeout(800);
const planId = await stream.evaluate(() => new Promise((resolve) => {
    const request = indexedDB.open('as-tac-v2');
    request.onsuccess = () => {
        const keys = request.result.transaction('projects').objectStore('projects').getAllKeys();
        keys.onsuccess = () => {
            request.result.close();
            resolve(keys.result[0]);
        };
    };
}));
// The plan's boundary is red; the base map has nothing in that colour.
await stream.addInitScript(() => {
    window.redSeen = 0;
    const look = () => {
        for (const canvas of document.querySelectorAll('.preview canvas')) {
            if (canvas.width && canvas.height) {
                const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
                let red = 0;
                for (let i = 0; i < data.length; i += 4) {
                    red += data[i] > 180 && data[i + 1] < 90 && data[i + 2] < 100 ? 1 : 0;
                }
                window.redSeen = Math.max(window.redSeen, red);
            }
        }
        requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
});
await stream.evaluate((id) => sessionStorage.setItem('as-tac.resume', JSON.stringify({ projectId: id, mode: 'plan', streamer: 'public', at: Date.now() })), planId);
await stream.reload();
await stream.waitForSelector('.maplibregl-canvas');
await stream.waitForTimeout(1000);
check('streamer-reload-shows-nothing', (await stream.evaluate(() => window.redSeen)) === 0);
await stream.getByTestId('back').click();
await stream.getByTestId('shielded').waitFor();
await stream.locator('.preview[data-ready="true"]').first().waitFor();
await stream.waitForTimeout(1500);
check('streamer-start-screen-shows-nothing', (await stream.evaluate(() => window.redSeen)) === 0, String(await stream.evaluate(() => window.redSeen)));
await stream.getByTestId('shielded').getByRole('button').click();
await stream.waitForTimeout(1200);
check('plans-back-on-request', (await stream.evaluate(() => window.redSeen)) > 50, String(await stream.evaluate(() => window.redSeen)));

// --- The picture follows the plan and the appearance.
const picture = () => stream.locator('.plan-hero canvas').evaluate((canvas) => canvas.toDataURL());
const day = await picture();
await stream.getByTestId('open-plan').first().click();
await stream.waitForSelector('.maplibregl-canvas');
await stream.waitForTimeout(1500);
// A marker: the picture leaves texts out.
await stream.locator('[data-testid="tool-marker"]:visible').first().click();
await stream.mouse.click(620, 420);
await stream.waitForTimeout(600);
await stream.getByTestId('back').click();
await stream.locator('.plan-hero .preview[data-ready="true"]').waitFor();
await stream.waitForTimeout(1500);
const edited = await picture();
check('picture-follows-edit', edited !== day);
await stream.evaluate(() => localStorage.getItem('as-tac.appearance'));
await stream.locator('header').getByRole('button').last().click();
await stream.waitForTimeout(400);
const choice = stream.getByRole('menuitem', { name: /Rot|Dunkel/ }).or(stream.getByRole('menuitemradio', { name: /Rot|Dunkel/ })).or(stream.getByRole('radio', { name: /Rot|Dunkel/ }));
if (await choice.count()) {
    await choice.last().click();
}
await stream.waitForTimeout(800);
check('picture-follows-appearance', (await picture()) !== edited);
await stream.screenshot({ path: `${out}/library-appearance.png` });

// --- Deleting a live plan as its owner says that the online copy stays.
await once.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('as-tac-v2');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        const tx = request.result.transaction(['projects', 'liveLinks'], 'readwrite');
        const keys = tx.objectStore('projects').getAllKeys();
        keys.onsuccess = () => keys.result.forEach((projectId) => tx.objectStore('liveLinks').put({ projectId, remoteId: 'r', role: 'owner', backend: 'loopback', lastSeq: 0, name: 'x', userId: 'u' }));
        tx.oncomplete = () => {
            request.result.close();
            resolve();
        };
    };
}));
await once.getByTestId('plan-hero').getByTestId('plan-menu').click();
await once.getByRole('menuitem', { name: 'Löschen' }).click();
await once.locator('.toast').filter({ hasText: 'Live beitreten' }).waitFor({ timeout: 5000 }).catch(() => check('owner-delete-names-online-copy', false));

// --- Download: typed name survives, continues behind the closed dialog.
let answer;
const held = new Promise((resolve) => {
    answer = resolve;
});
let asked = 0;
const loader = await open({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, async (route) => {
    if (/tile\.openstreetmap/.test(route.request().url())) {
        await route.fulfill({ contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: png });
        return true;
    }
    if (!/interpreter/.test(route.request().url())) {
        return false;
    }
    asked += 1;
    await held;
    await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ elements: [
        { type: 'way', id: 1, tags: { highway: 'track' }, nodes: [1, 2], geometry: [{ lat: 46.8, lon: 8.2 }, { lat: 46.801, lon: 8.203 }] },
        { type: 'way', id: 2, tags: { natural: 'wood' }, nodes: [3, 4, 5, 3], geometry: [{ lat: 46.8, lon: 8.2 }, { lat: 46.802, lon: 8.2 }, { lat: 46.802, lon: 8.204 }, { lat: 46.8, lon: 8.2 }] },
    ] }) });
    return true;
});
for (const [name, viewport] of [['wide', { width: 844, height: 390 }], ['desktop', { width: 1440, height: 900 }]]) {
    await loader.setViewportSize(viewport);
    await loader.getByRole('button', { name: 'Anderes Gebiet herunterladen' }).click();
    await loader.waitForTimeout(700);
    const box = await loader.locator('.area-dl__frame').boundingBox();
    const foot = await loader.locator('dialog[open] .dialog__foot').boundingBox();
    check(`download-frame-${name}`, box.width > 100 && Math.abs(box.width - box.height) < 1 && box.y >= 0 && box.y + box.height <= foot.y, JSON.stringify(box));
    await loader.screenshot({ path: `${out}/library-download-${name}.png` });
    await loader.keyboard.press('Escape');
}
await loader.setViewportSize({ width: 390, height: 844 });
await loader.getByTestId('new-plan').click();
await loader.locator('dialog[open] [data-autofocus]').fill('Mein Wald');
await loader.locator('dialog[open]').getByRole('button', { name: /herunterladen/i }).first().click();
await loader.getByTestId('download-area').waitFor();
await loader.waitForTimeout(1200);
await loader.screenshot({ path: `${out}/library-download-phone.png` });
const frameBox = await loader.locator('.area-dl__frame').boundingBox();
check('download-frame-is-square', Math.abs(frameBox.width - frameBox.height) < 1, JSON.stringify(frameBox));
const mapBox = await loader.locator('dialog[open] .maplibregl-canvas').boundingBox();
check('download-map-is-large', Boolean(mapBox) && mapBox.height >= 400, JSON.stringify(mapBox));
await loader.locator('dialog[open]').getByLabel('Name').first().fill('Testwald');
await loader.getByTestId('download-area').click();
await loader.getByTestId('download-running').waitFor();
await loader.keyboard.press('Escape');
await loader.getByTestId('download-chip').waitFor();
await loader.screenshot({ path: `${out}/library-chip-phone.png` });
answer();
const done = loader.locator('.toast').filter({ hasText: 'Testwald' });
await done.waitFor();
await loader.screenshot({ path: `${out}/library-chip-done.png` });
check('one-request-for-two-kilometres', asked === 1, String(asked));
await done.getByRole('button', { name: 'Neuer Plan' }).click();
await loader.waitForTimeout(500);
check('typed-name-survives', await loader.locator('dialog[open] [data-autofocus]').inputValue().then((value) => value === 'Mein Wald', () => false));

await browser.close();
console.log(errors.length ? errors.join('\n') : 'no page errors');
