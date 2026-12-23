// Nothing made is lost: reload right after an edit, two tabs on one plan, a full disk, a damaged plan,
// and the open plan after a reload (Streamer Safe included). Against `vite preview` on :4000.
import { createRequire } from 'node:module';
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
const results = {};
const check = (name, ok, detail = '') => {
    results[name] = ok;
    if (!ok) {
        errors.push(`check failed: ${name}${detail ? ` (${detail})` : ''}`);
    }
};
const watch = (page, name) => page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));

/** All stored plans: [name, element count]. */
const stored = (page) => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('as-tac-v2');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        const all = request.result.transaction('projects').objectStore('projects').getAll();
        all.onsuccess = () => {
            request.result.close();
            resolve(all.result.map((row) => [row.data.name, row.data.elements.length]));
        };
    };
}));
const count = (page) => page.evaluate(() => window.__asTacCounts().elements);
const ready = (page) => page.waitForSelector('.maplibregl-canvas', { timeout: 20000 });

async function start(options = {}) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'de-CH', acceptDownloads: true, ...options });
    const page = await context.newPage();
    watch(page, 'page');
    await page.goto(base);
    await page.getByTestId('new-plan').click();
    await page.locator('dialog input.input').first().fill('Testplan');
    await page.getByTestId('create-plan').click();
    await ready(page);
    await page.waitForTimeout(1500);
    return { context, page };
}

async function marker(page, fx, fy) {
    const box = await page.getByTestId('map').boundingBox();
    const before = await count(page);
    await page.keyboard.press('m');
    await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
    await page.waitForFunction((n) => window.__asTacCounts().elements > n, before, { timeout: 5000 });
}

// 1. Reload and navigate straight after an edit; the plan and mode come back.
{
    const { context, page } = await start();
    let kept = 0;
    for (let i = 0; i < 4; i++) {
        await marker(page, 0.3 + i * 0.08, 0.4);
        await page.evaluate(() => location.reload());
        await page.waitForTimeout(300);
        await ready(page);
        await page.waitForFunction(() => window.__asTacCounts().elements !== undefined);
        kept += (await count(page)) === i + 1 ? 1 : 0;
        await page.waitForTimeout(600);
    }
    check('edit-then-reload-kept', kept === 4, `${kept} of 4`);
    await marker(page, 0.6, 0.6);
    await page.goto('about:blank');
    await page.goto(base);
    await page.getByTestId('new-plan').waitFor();
    check('address-opens-library', (await page.locator('.maplibregl-canvas').count()) === 0 || (await page.getByTestId('new-plan').isVisible()));
    check('edit-then-leave-kept', JSON.stringify(await stored(page)) === JSON.stringify([['Testplan', 5]]), JSON.stringify(await stored(page)));
    check('journal-empty', await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('as-tac.journal')).length === 0));
    await context.close();
}

// 2. Two tabs on one plan.
{
    const { context, page: a } = await start();
    await a.waitForTimeout(700);
    const b = await context.newPage();
    watch(b, 'tab b');
    await b.goto(base);
    await b.getByTestId('open-plan').first().click();
    await ready(b);
    await b.waitForTimeout(1200);
    await a.bringToFront();
    await marker(a, 0.3, 0.3);
    await marker(a, 0.4, 0.35);
    const followed = await b.waitForFunction(() => window.__asTacCounts().elements === 2, null, { timeout: 5000 }).then(() => true, () => false);
    check('clean-tab-follows', followed, String(await count(b)));
    // Edits in both within one save interval.
    await a.waitForTimeout(800);
    const place = (page, x) => page.evaluate((fx) => {
        const canvas = document.querySelector('.maplibregl-canvas');
        const box = canvas.getBoundingClientRect();
        const at = { clientX: box.x + box.width * fx, clientY: box.y + box.height * 0.6, bubbles: true, cancelable: true, view: window, button: 0 };
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm' }));
        for (const type of ['mousedown', 'mouseup', 'click']) {
            canvas.dispatchEvent(new MouseEvent(type, at));
        }
    }, x);
    await Promise.all([place(a, 0.5), place(b, 0.6)]);
    await a.waitForTimeout(1500);
    const plans = (await stored(a)).sort();
    const bannerA = await a.getByTestId('copy-banner').count();
    const bannerB = await b.getByTestId('copy-banner').count();
    check('clash-keeps-both', JSON.stringify(plans) === JSON.stringify([['Testplan (Kopie)', 3], ['Testplan', 3]]), JSON.stringify(plans));
    check('clash-is-said', bannerA + bannerB === 1, `${bannerA} ${bannerB}`);
    const loser = bannerB ? b : a;
    await loser.bringToFront();
    await loser.screenshot({ path: `${out}/storage-copy.png` });
    await loser.getByTestId('copy-open').click();
    await loser.waitForTimeout(1200);
    check('copy-opens', (await loser.getByTestId('copy-banner').count()) === 0 && (await count(loser)) === 3);
    await context.close();
}

// 3. Storage full: visible, a file as a way out, and saved by itself once there is space.
for (const [name, options] of [['desktop', {}], ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true }]]) {
    const { context, page } = await start(options);
    await page.waitForTimeout(700);
    await page.evaluate(() => {
        window.__full = true;
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
            if (window.__full && this.name === 'projects') {
                throw new DOMException('simulated', 'QuotaExceededError');
            }
            return put.apply(this, args);
        };
    });
    await marker(page, 0.5, 0.45);
    await page.getByTestId('save-banner').waitFor({ timeout: 4000 });
    await page.screenshot({ path: `${out}/storage-full-${name}.png` });
    const box = await page.getByTestId('save-banner').boundingBox();
    check(`${name}-banner-fits`, box.x >= 0 && box.x + box.width <= page.viewportSize().width, JSON.stringify(box));
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('save-file').click()]);
    check(`${name}-saved-as-file`, download.suggestedFilename() === 'Testplan.astac', download.suggestedFilename());
    await page.getByTestId('save-retry').click();
    check(`${name}-retry-still-full`, await page.getByTestId('save-banner').isVisible());
    await page.evaluate(() => {
        window.__full = false;
    });
    const healed = await page.getByTestId('save-banner').waitFor({ state: 'detached', timeout: 16000 }).then(() => true, () => false);
    check(`${name}-saved-by-itself`, healed && (await stored(page))[0][1] === 1, JSON.stringify(await stored(page)));
    await context.close();
}

// 4. A damaged plan.
{
    const { context, page } = await start();
    await marker(page, 0.4, 0.4);
    await page.waitForTimeout(800);
    await page.evaluate(() => new Promise((resolve) => {
        const request = indexedDB.open('as-tac-v2');
        request.onsuccess = () => {
            const tx = request.result.transaction('projects', 'readwrite');
            const store = tx.objectStore('projects');
            store.getAll().onsuccess = (event) => {
                const row = event.target.result[0];
                row.data.elements.push({ kind: 'marker', id: 'x', type: 'poi', pos: [999, 1] });
                store.put(row);
            };
            tx.oncomplete = () => {
                request.result.close();
                resolve();
            };
        };
    }));
    // Reopening after the reload finds it damaged and offers the way out.
    await page.reload();
    await page.getByTestId('damaged-repair').waitFor({ timeout: 10000 });
    await page.screenshot({ path: `${out}/storage-damaged.png` });
    const [raw] = await Promise.all([page.waitForEvent('download'), page.getByTestId('damaged-raw').click()]);
    check('raw-export', raw.suggestedFilename() === 'Testplan.raw.json', raw.suggestedFilename());
    await page.getByTestId('damaged-repair').click();
    await ready(page);
    await page.waitForFunction(() => window.__asTacCounts().elements === 1);
    check('repaired-copy-original-kept', JSON.stringify((await stored(page)).sort()) === JSON.stringify([['Testplan (repariert)', 1], ['Testplan', 2]]), JSON.stringify(await stored(page)));
    await context.close();
}

// 5. Streamer Safe is on from the first frame after a reload; the start screen never shows.
{
    const { context, page } = await start();
    await page.waitForTimeout(700);
    await page.evaluate(() => {
        const open = JSON.parse(sessionStorage.getItem('as-tac.open'));
        sessionStorage.setItem('as-tac.open', JSON.stringify({ ...open, mode: 'briefing', streamer: 'public' }));
    });
    await page.addInitScript(() => {
        window.__seen = [];
        new MutationObserver(() => {
            const ws = document.querySelector('.ws');
            window.__seen.push(ws ? `${ws.dataset.mode}/${ws.dataset.streamer}` : document.querySelector('[data-testid="new-plan"]') ? 'library' : 'boot');
        }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-streamer', 'data-mode'] });
    });
    await page.reload();
    await ready(page);
    await page.waitForTimeout(500);
    const seen = [...new Set(await page.evaluate(() => window.__seen))];
    check('streamer-safe-from-first-frame', seen.every((state) => state === 'boot' || state === 'briefing/public') && seen.includes('briefing/public'), seen.join(' '));
    await context.close();
}

await browser.close();
console.log(JSON.stringify(results, null, 1));
console.log(errors.length ? errors.join('\n') : 'no page errors');
process.exitCode = errors.length ? 1 : 0;
