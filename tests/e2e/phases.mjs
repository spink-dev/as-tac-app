// Planning in phases and the briefing that plays them, plus the order of importance on the map.
// Against `vite preview` (BASE_URL, default :4000).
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

const stored = (page) => page.evaluate(() => new Promise((resolve) => {
    const request = indexedDB.open('as-tac-v2');
    request.onsuccess = () => {
        const all = request.result.transaction('projects', 'readonly').objectStore('projects').getAll();
        all.onsuccess = () => resolve(all.result.at(-1)?.data);
    };
}));

async function open(name, viewport, appearance, options = {}) {
    const touch = viewport.width < 900;
    const context = await browser.newContext({ viewport, locale: 'de-CH', timezoneId: 'Europe/Berlin', hasTouch: touch, isMobile: touch, ...options });
    await context.addInitScript((mode) => localStorage.setItem('as-tac.appearance', mode), appearance);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(`${name}: ${msg.text()}`));
    await page.goto(base);
    await page.getByTestId('new-plan').click();
    return { context, page, touch };
}

async function sequence(name, viewport, appearance, options) {
    const { context, page, touch } = await open(name, viewport, appearance, options);
    await page.getByLabel('Name des Plans').fill('Phasen');
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1800);
    const strip = page.getByTestId('phasestrip');
    const press = async (x, y) => {
        await (touch ? page.touchscreen.tap(x * viewport.width, y * viewport.height) : page.mouse.click(x * viewport.width, y * viewport.height));
        await page.waitForTimeout(350);
    };
    const clear = async () => {
        for (let i = 0; i < 3; i++) {
            await page.keyboard.press('Escape');
            await page.waitForTimeout(100);
        }
        await page.waitForTimeout(250);
    };
    const place = async (x, y) => {
        await page.keyboard.press('m');
        await page.keyboard.press('1');
        await press(x, y);
        await clear();
    };
    const at = [[0.3, 0.42], [0.46, 0.42], [0.62, 0.42], [0.46, 0.56]];
    await place(...at[0]);
    if (await strip.isVisible()) {
        await page.getByTestId('phasestrip-add').click();
    } else {
        // Small screens offer the first phase in the phases panel.
        await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: true })));
        await page.keyboard.press('Control+k');
        await page.waitForTimeout(250);
        await page.keyboard.type('Phasen');
        await page.keyboard.press('Enter');
        await page.getByRole('button', { name: 'Phase hinzufügen' }).first().click();
        await clear();
        await strip.getByRole('button', { name: /^1 · / }).click();
    }
    await place(...at[1]);
    await page.getByTestId('phasestrip-add').click();
    await place(...at[2]);
    await page.getByTestId('phasestrip-add').click();
    await page.waitForTimeout(200);
    // Phase 2 onward.
    await strip.getByRole('button', { name: /^2 · / }).click();
    await strip.getByRole('button', { name: 'ab dieser Phase' }).click();
    await place(...at[3]);
    await page.waitForTimeout(1000);
    await page.screenshot({ path: `${out}/${name}-phasestrip.png` });
    const plan = await stored(page);
    const order = plan.elements.map((e) => e.phaseIds?.map((id) => plan.phases.findIndex((p) => p.id === id) + 1).join('') ?? 'all').join(',');
    check(`${name}:new-objects-join-phase`, order === 'all,1,2,23', order);
    const box = await strip.boundingBox();
    check(`${name}:strip-one-row`, Boolean(box) && box.height <= 60 && box.x >= 0 && box.x + box.width <= viewport.width, JSON.stringify(box));
    if (touch) {
        const small = await strip.locator('button').evaluateAll((all) => all.filter((b) => b.getBoundingClientRect().height < 48 || b.getBoundingClientRect().width < 48).length);
        check(`${name}:touch-targets`, small === 0, `${small} too small`);
    }

    // Several objects at once: one tap, one undo step.
    if (!touch) {
        await press(...at[0]);
        await page.keyboard.down('Shift');
        await press(...at[1]);
        await page.keyboard.up('Shift');
        await page.locator('.panel').getByRole('button', { name: 'Nur Phase 2', exact: true }).click();
        await page.waitForTimeout(1000);
        const many = await stored(page);
        check(`${name}:multi-assign`, many.elements.slice(0, 2).every((e) => e.phaseIds?.length === 1 && e.phaseIds[0] === many.phases[1].id));
        await page.screenshot({ path: `${out}/${name}-phase-multi.png` });
        await page.keyboard.press('Control+z');
        await page.waitForTimeout(1000);
        const back = await stored(page);
        check(`${name}:multi-assign-one-undo`, !back.elements[0].phaseIds && back.elements[1].phaseIds?.[0] === back.phases[0].id);
        await clear();
    }

    await page.getByTestId('mode-briefing').click();
    await page.waitForTimeout(900);
    const index = () => page.locator('.briefingbar__index').innerText();
    check(`${name}:starts-at-chosen-phase`, /Phase 2 von 3/.test(await index()), await index());
    check(`${name}:says-what-changed`, /2 neu, 1 weg/.test(await index()), await index());
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(900);
    check(`${name}:arrow-next`, /Phase 3 von 3/.test(await index()), await index());
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(900);
    check(`${name}:arrow-prev`, /Phase 1 von 3/.test(await index()), await index());
    await page.getByTestId('play-phases').click();
    await page.waitForTimeout(5600);
    check(`${name}:play-advances`, /Phase 2 von 3/.test(await index()), await index());
    await page.screenshot({ path: `${out}/${name}-phase-playing.png` });
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(300);
    check(`${name}:arrow-pauses`, (await page.getByTestId('play-phases').getAttribute('aria-label')) === 'Phasen abspielen');
    await context.close();
}

/** Labels and symbols of a full event plan in one appearance; judged by eye from the screenshots. */
async function importance(appearance) {
    const { context, page } = await open(`order-${appearance}`, { width: 1440, height: 900 }, appearance);
    await page.getByRole('radio', { name: /Dark Emergency/ }).click();
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(2500);
    await page.screenshot({ path: `${out}/order-${appearance}.png` });
    // A building is a quiet dot at this zoom, but still an object one can tap.
    await page.mouse.click(1101, 583);
    await page.waitForTimeout(500);
    const picked = await page.evaluate(() => window.__asTacSelection().length);
    check(`order-${appearance}:building-tappable`, picked === 1, `${picked} selected`);
    await page.screenshot({ path: `${out}/order-${appearance}-selected.png` });
    await context.close();
}

/** Leader and follower (local test mode): the follower takes over each step, also while phases play. */
async function live() {
    const { context, page: owner } = await open('live', { width: 1280, height: 860 }, 'dark');
    await owner.getByTestId('create-plan').click();
    await owner.waitForSelector('.maplibregl-canvas');
    await owner.waitForTimeout(1500);
    for (let i = 0; i < 3; i++) {
        await owner.getByTestId('phasestrip-add').click();
    }
    const palette = async (text) => {
        await owner.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
        await owner.waitForFunction(() => document.activeElement?.closest('.palette'));
        await owner.keyboard.type(text);
        await owner.keyboard.press('Enter');
    };
    // Focus is still on "+": Enter in the palette must not press it when the focus comes back.
    await palette('Live');
    await owner.getByTestId('go-live').waitFor();
    const steps = await owner.getByTestId('phasestrip').getByRole('button', { name: /^\d+ · / }).count();
    check('live:palette-enter-adds-no-phase', steps === 3, `${steps} phases`);
    await owner.getByTestId('phasestrip').getByRole('button', { name: 'Alle' }).click();
    await owner.getByTestId('go-live').click();
    await owner.getByTestId('live-panel').waitFor();
    await owner.getByTestId('create-invite').click();
    const code = (await owner.getByTestId('invite-code').textContent()).replace(/\s/g, '');
    const viewer = await context.newPage();
    viewer.on('pageerror', (error) => errors.push(`viewer: ${error.message}`));
    await viewer.goto(`${base}/#join=${code}`);
    await viewer.getByTestId('join-code').waitFor();
    await viewer.getByTestId('join-submit').click();
    await viewer.waitForSelector('.maplibregl-canvas');
    await viewer.waitForTimeout(1500);
    const strip = viewer.getByTestId('phasestrip');
    await strip.getByRole('button', { name: /^3 · / }).click();
    check('live:viewer-filters-only', (await viewer.getByTestId('phasestrip-add').count()) === 0);
    await owner.keyboard.press('Escape');
    await owner.getByTestId('phasestrip').getByRole('button', { name: /^1 · / }).click();
    await owner.getByTestId('mode-briefing').click();
    await owner.getByTestId('lead').click();
    await viewer.getByTestId('mode-briefing').click();
    const index = () => viewer.locator('.briefingbar__index').innerText();
    await viewer.waitForTimeout(600);
    check('live:viewer-starts-at-own-choice', /Phase 3 von 3/.test(await index()), await index());
    await viewer.getByTestId('follow').click();
    // A new follower gets the leader's state with the next heartbeat (every 5 s).
    const reach = (text) => viewer.waitForFunction((want) => document.querySelector('.briefingbar__index')?.textContent.includes(want), text, { timeout: 9000 }).catch(() => undefined);
    await reach('Phase 1 von 3');
    check('live:follower-takes-phase', /Phase 1 von 3/.test(await index()), await index());
    check('live:follower-has-no-play', (await viewer.getByTestId('play-phases').count()) === 0);
    await owner.getByTestId('play-phases').click();
    await reach('Phase 2 von 3');
    check('live:follower-plays-along', /Phase 2 von 3/.test(await index()), await index());
    await viewer.screenshot({ path: `${out}/phases-follow.png` });
    await context.close();
}

await live();
await Promise.all([
    sequence('desktop', { width: 1440, height: 900 }, 'dark'),
    sequence('phone', { width: 390, height: 844 }, 'day'),
    sequence('landscape', { width: 844, height: 390 }, 'red', { reducedMotion: 'reduce' }),
]);
await Promise.all(['day', 'dark', 'red'].map(importance));
console.log(JSON.stringify(results));
console.log(errors.length ? errors.join('\n') : 'no page errors');
await browser.close();
process.exit(errors.length ? 1 : 0);
