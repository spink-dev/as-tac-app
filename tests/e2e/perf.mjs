// What keeps the start light and must not come undone: no map engine before the start screen shows, a
// static shell in the right colours, every part of the app offline after one visit, no violation of the
// Content-Security-Policy, and a base map that arrives late. No timings: those depend on the machine.
// Usage: node tests/e2e/perf.mjs <outdir>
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
const check = (name, ok, detail = '') => {
    if (!ok) {
        errors.push(`check failed: ${name}${detail ? ` (${detail})` : ''}`);
    }
};

/** Everything a page logs, with violations of the policy separately. */
function watch(page, name) {
    const violations = [];
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (message) => {
        if (/Content Security Policy/i.test(message.text())) {
            violations.push(message.text());
        }
    });
    return violations;
}

const context = (options = {}) => browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'de-CH', timezoneId: 'Europe/Berlin', ...options });
const settled = (page, text) => page.waitForFunction((part) => performance.getEntriesByType('resource').some((entry) => entry.name.includes(part)), text, { timeout: 20000 });

// 1. The start screen is there before anything of the map is requested; then the plan view is fetched ahead.
{
    const ctx = await context({ serviceWorkers: 'block' });
    await ctx.addInitScript(() => {
        new MutationObserver((_, observer) => {
            if (document.querySelector('[data-testid=new-plan]')) {
                observer.disconnect();
                // Two frames later it is on the display.
                requestAnimationFrame(() => requestAnimationFrame(() => {
                    window.__shownAt = performance.now();
                }));
            }
        }).observe(document, { childList: true, subtree: true });
    });
    const page = await ctx.newPage();
    watch(page, 'start');
    await page.goto(base);
    await page.getByTestId('new-plan').waitFor();
    await settled(page, 'maplibre-gl-worker').catch(() => check('engine and worker are fetched ahead', false));
    const early = await page.evaluate(() => performance.getEntriesByType('resource')
        .filter((entry) => /map-engine|maplibre-gl-worker|\/Workspace-|\/online-/.test(entry.name) && entry.startTime < window.__shownAt).map((entry) => entry.name.split('/').pop()));
    check('no map engine before the start screen is painted', early.length === 0, early.join(', '));
    check('the engine is not preloaded by the page', !/(map-engine|Workspace)-[^"]*\.js/.test(await (await page.request.get(base)).text()));
    await ctx.close();
}

// 2. Without code and styles the shell already has the colours of the chosen appearance.
for (const mode of ['day', 'dark', 'red']) {
    const ctx = await context({ serviceWorkers: 'block' });
    await ctx.addInitScript((value) => localStorage.setItem('as-tac.appearance', value), mode);
    const page = await ctx.newPage();
    await page.goto(base);
    await page.getByTestId('new-plan').waitFor();
    const real = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await page.route(/\/assets\//, (route) => route.abort());
    await page.goto(base);
    const shell = await page.evaluate(() => ({ color: getComputedStyle(document.documentElement).backgroundColor, text: document.querySelector('#root')?.textContent, visible: document.querySelector('.shell')?.checkVisibility() }));
    check(`shell colour in ${mode}`, shell.color === real, `${shell.color} instead of ${real}`);
    check(`shell shows in ${mode}`, shell.visible === true && shell.text === 'AS-TAC');
    await page.screenshot({ path: `${out}/perf-shell-${mode}.png` });
    await ctx.close();
}

// 3. After one visit everything works without a network.
{
    const ctx = await context();
    const first = await ctx.newPage();
    const violations = watch(first, 'first visit');
    await first.goto(base);
    await first.evaluate(async () => {
        await navigator.serviceWorker.ready;
    });
    await first.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 30000 });
    // Every file the build can ask for, found by following the names from page to script to script.
    const missing = await first.evaluate(async () => {
        const seen = new Set();
        const queue = ['/'];
        const gone = [];
        while (queue.length > 0) {
            const path = queue.pop();
            if (path !== '/' && !(await caches.match(path, { ignoreSearch: true }))) {
                gone.push(path);
            }
            if (path !== '/' && !path.endsWith('.js')) {
                continue;
            }
            const text = await (await fetch(path)).text();
            for (const [, name] of text.matchAll(/(?:assets\/|"\.\/)([\w.-]+\.(?:js|css|wasm))/g)) {
                const next = `/assets/${name}`;
                if (!seen.has(next)) {
                    seen.add(next);
                    queue.push(next);
                }
            }
        }
        return { count: seen.size, gone };
    });
    check('every script, style and WebAssembly file is precached', missing.count > 20 && missing.gone.length === 0, `${missing.count} files; missing: ${missing.gone.join(', ')}`);
    await first.close();

    await ctx.setOffline(true);
    const page = await ctx.newPage();
    const offline = watch(page, 'offline');
    await page.goto(base);
    await page.getByTestId('new-plan').waitFor();
    const dialog = page.locator('dialog[open]');
    const opens = async (name, act) => {
        await act();
        const shown = await dialog.locator('h2').first().waitFor({ timeout: 8000 }).then(() => true, () => false);
        check(`«${name}» opens offline`, shown);
        await page.waitForTimeout(300);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined);
    };
    const button = (name) => page.getByRole('button', { name, exact: true }).first();
    await opens('Datei öffnen', () => page.locator('button:has(.lucide-file-up)').first().click());
    await opens('Empfangen', () => page.getByTestId('library-receive').first().click());
    await opens('Live beitreten', () => button('Live beitreten').click());
    await opens('Quellen & Lizenzen', () => button('Quellen & Lizenzen').click());
    await opens('Anderes Gebiet herunterladen', () => button('Anderes Gebiet herunterladen …').click());
    await opens('Neuer Plan', () => page.getByTestId('new-plan').click());
    await page.getByTestId('new-plan').click();
    await page.getByRole('radio', { name: 'Dark Emergency' }).click();
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForFunction(() => window.__asTacCamera?.() !== null);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${out}/perf-offline-plan.png` });
    await opens('Tastenkürzel', () => page.keyboard.press('Shift+?'));
    await page.close();

    // The panels, on a desktop-sized window of the same device.
    const wide = await ctx.newPage();
    const panels = watch(wide, 'offline panels');
    await wide.setViewportSize({ width: 1440, height: 900 });
    await wide.goto(base);
    await wide.locator('.plan-hero__map').click();
    await wide.waitForSelector('.maplibregl-canvas');
    for (const id of ['layers', 'teams', 'phases', 'maps', 'terrain', 'share', 'live', 'settings', 'log']) {
        const direct = wide.locator(`#rail-${id}, #tab-${id}`).first();
        if (await direct.count()) {
            await direct.click();
        } else {
            await wide.getByTestId('panel-more').click();
            await wide.locator(`.menu--panels [data-panel="${id}"]`).click();
        }
        await wide.waitForTimeout(300);
        check(`panel ${id} opens offline`, (await wide.locator('.panel__body, .panel').first().innerText().catch(() => '')).trim().length > 0);
    }
    check('no violation of the Content-Security-Policy', violations.length + offline.length + panels.length === 0, [...violations, ...offline, ...panels][0]);
    // The other way round: the policy is really there.
    await wide.evaluate(() => {
        const script = document.createElement('script');
        script.textContent = 'window.__injected = true';
        document.head.append(script);
    });
    await wide.waitForTimeout(100);
    check('an injected script does not run', await wide.evaluate(() => window.__injected !== true) && panels.length > 0);
    await ctx.close();
}

// 4. A base map that arrives while its plan is open appears, and the view stays where it is.
{
    const ctx = await context({ viewport: { width: 900, height: 800 }, hasTouch: false, isMobile: false });
    const page = await ctx.newPage();
    watch(page, 'late base map');
    await page.goto(base);
    await page.getByTestId('new-plan').click();
    await page.getByRole('radio', { name: 'Dark Emergency' }).click();
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(2000);
    await page.getByTestId('back').click();
    await page.getByTestId('new-plan').waitFor();
    // The same plan, now on a base map that is not on this device.
    const store = (run) => page.evaluate(async (body) => {
        const request = (action) => new Promise((resolve, reject) => {
            action.onsuccess = () => resolve(action.result);
            action.onerror = () => reject(action.error);
        });
        const db = await request(indexedDB.open('as-tac-v2'));
        const tx = db.transaction(['projects', 'projectIndex', 'areas', 'areaMeta'], 'readwrite');
        const [plan] = await request(tx.objectStore('projects').getAll());
        if (body === 'point') {
            plan.data.areaId = 'late-area';
            tx.objectStore('projects').put(plan);
        } else {
            const [area] = await request(tx.objectStore('areas').getAll());
            const meta = { ...area.meta, id: 'late-area', installedAt: new Date().toISOString() };
            tx.objectStore('areas').put({ ...area, id: 'late-area', meta });
            tx.objectStore('areaMeta').put({ id: 'late-area', meta });
        }
        await new Promise((resolve) => {
            tx.oncomplete = resolve;
        });
        db.close();
        if (body === 'arrive') {
            window.dispatchEvent(new Event('as-tac:library-changed'));
        }
    }, run);
    await store('point');
    await page.reload();
    if (await page.getByTestId('new-plan').isVisible().catch(() => false)) {
        await page.locator('.plan-hero__map').first().click();
    }
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(6500);
    const map = page.getByTestId('map');
    const colours = async (name) => {
        const image = await map.screenshot({ path: `${out}/perf-late-${name}.png` });
        return image.length;
    };
    const camera = await page.evaluate(() => JSON.stringify(window.__asTacCamera()));
    const empty = await colours('before');
    await store('arrive');
    await page.waitForTimeout(2500);
    const full = await colours('after');
    // A drawn base map holds far more detail than the plain background, so its picture is far bigger.
    check('a base map that arrives later is shown', full > empty * 1.3, `${empty} → ${full} bytes`);
    check('the view stays where it was', camera === await page.evaluate(() => JSON.stringify(window.__asTacCamera())));
    await ctx.close();
}

await browser.close();
console.log(errors.length ? errors.join('\n') : 'no page errors');
process.exit(errors.length ? 1 : 0);
