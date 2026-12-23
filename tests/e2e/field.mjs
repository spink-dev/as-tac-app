// Field mode (GPS, navigation, path recording) and briefing (phases, pen) against `vite preview` on :4000.
import { readFileSync } from 'node:fs';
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
const check = (name, ok) => {
    results[name] = ok;
    if (!ok) {
        errors.push(`check failed: ${name}`);
    }
};

async function run(name, viewport) {
    const mobile = viewport.width < 800;
    // Simulated position inside the Mahlwinkel area; no real location is used.
    const context = await browser.newContext({ viewport, locale: 'de-CH', timezoneId: 'Europe/Berlin', hasTouch: mobile, isMobile: mobile, geolocation: { latitude: 52.3832, longitude: 11.8187, accuracy: 8 }, permissions: ['geolocation'] });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(`${name}: ${msg.text()}`));
    await page.goto(base);
    await page.getByTestId('new-plan').click();
    await page.getByRole('radio', { name: 'Mission 24' }).click();
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(2000);
    const elementsBefore = await page.evaluate(() => JSON.parse(JSON.stringify(window.__asTacCounts?.() ?? {})).elements ?? -1);

    // Field mode: locate, position readout, navigation to an objective, path recording.
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' })));
    await page.waitForTimeout(300);
    check(`${name}:field-mode`, (await page.locator('.ws').getAttribute('data-mode')) === 'field');
    await page.getByTestId('locate').click();
    await page.waitForTimeout(1500);
    const coord = await page.locator('.fieldpanel__coord').textContent().catch(() => null);
    check(`${name}:fix-shown`, Boolean(coord && coord.includes('32U')));
    await page.screenshot({ path: `${out}/${name}-field.png` });

    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
    await page.waitForTimeout(200);
    await page.keyboard.type('Task Force');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(800);
    const nav = page.getByTestId('field-navigate');
    if (await nav.count()) {
        await nav.first().click();
        await page.waitForTimeout(600);
        check(`${name}:navcard`, (await page.locator('.navcard').count()) === 1);
        await page.screenshot({ path: `${out}/${name}-field-nav.png` });
    } else {
        check(`${name}:navigate-button`, false);
    }
    // Field mode must not let the plan change.
    const elementsAfter = await page.evaluate(() => window.__asTacCounts?.()?.elements ?? -1);
    check(`${name}:plan-unchanged`, elementsBefore === elementsAfter);

    // Briefing: start from the phases panel (plan mode), add a phase, step, draw, end.
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' })));
    await page.waitForTimeout(300);
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' })));
    await page.waitForTimeout(800);
    check(`${name}:briefing-mode`, (await page.locator('.ws').getAttribute('data-mode')) === 'briefing');
    check(`${name}:briefingbar`, (await page.getByTestId('briefingbar').count()) === 1);
    await page.getByRole('button', { name: /Temporär zeichnen/ }).click();
    const box = await page.locator('.maplibregl-canvas').boundingBox();
    if (box) {
        await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.45, { steps: 8 });
        await page.mouse.up();
    }
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/${name}-briefing.png` });
    await page.getByRole('button', { name: /Briefing beenden/ }).click();
    await page.waitForTimeout(400);
    check(`${name}:briefing-ended`, (await page.locator('.ws').getAttribute('data-mode')) === 'plan');
    await context.close();
}
/** Privacy and compass behaviour on desktop with simulated sensors (no real device). */
async function privacy() {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'de-CH', timezoneId: 'Europe/Berlin', geolocation: { latitude: 52.3832, longitude: 11.8187, accuracy: 8 }, permissions: ['geolocation', 'accelerometer', 'gyroscope', 'magnetometer'] });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`privacy: ${error.message}`));
    await page.goto(base);
    await page.getByTestId('new-plan').click();
    await page.getByRole('radio', { name: 'Mission 24' }).click();
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1500);
    const camera = () => page.evaluate(() => window.__asTacCamera());
    const near = (c, lng, lat) => Math.abs(c.center[0] - lng) < 0.0005 && Math.abs(c.center[1] - lat) < 0.0005;
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' })));
    await page.getByTestId('locate').click();
    await page.waitForTimeout(1500);
    await context.setGeolocation({ latitude: 52.3850, longitude: 11.8220, accuracy: 8 });
    await page.waitForTimeout(2500);
    check('follow-works', near(await camera(), 11.8220, 52.3850));
    // Streamer Safe: the camera must not follow the device any more.
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'S', shiftKey: true })));
    await page.waitForTimeout(300);
    await context.setGeolocation({ latitude: 52.3870, longitude: 11.8260, accuracy: 8 });
    await page.waitForTimeout(2500);
    check('streamer-no-follow', near(await camera(), 11.8220, 52.3850));
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'G', shiftKey: true })));
    await page.waitForTimeout(800);
    check('streamer-no-locate', near(await camera(), 11.8220, 52.3850));
    check('streamer-gps-hidden', (await page.getByTestId('locate').count()) === 0);
    // Streamer off again; GPS off drops the fix.
    for (let i = 0; i < 2; i++) {
        await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'S', shiftKey: true })));
        await page.waitForTimeout(200);
    }
    await page.getByTestId('gps-off').click();
    await page.waitForTimeout(300);
    check('gps-off-clears', (await page.locator('.fieldpanel__coord').count()) === 0);
    // Compass: simulated absolute orientation (alpha 90 → 270 magnetic, about 275 true).
    await page.evaluate(() => {
        window.__compassTimer = setInterval(() => {
            const event = new Event('deviceorientationabsolute');
            Object.assign(event, { absolute: true, alpha: 90, beta: 0, gamma: 0 });
            window.dispatchEvent(event);
        }, 50);
    });
    const compass = page.getByRole('button', { name: 'Kompass einschalten' });
    if (await compass.count()) {
        await compass.click();
        await page.waitForTimeout(500);
        await page.getByRole('button', { name: 'Blickrichtung oben' }).click();
        await page.waitForTimeout(1500);
        const bearing = (await camera()).bearing;
        check('heading-up', Math.abs(((bearing - 274.8 + 540) % 360) - 180) < 3);
        await page.getByRole('button', { name: 'Norden oben' }).first().click();
        await page.waitForTimeout(1200);
        check('north-wins', Math.abs((await camera()).bearing) < 1);
    } else {
        check('compass-button', false);
    }
    await context.close();
}

/**
 * Accuracy, age, gaps, compass, wake lock and the device-local tools, with simulated sensors: fixes
 * carry chosen timestamps and accuracies, the wake lock and orientation events are stand-ins.
 * This says nothing about a real phone.
 */
async function sensors(name, viewport) {
    const mobile = viewport.width < 1000;
    const context = await browser.newContext({ viewport, locale: 'de-CH', timezoneId: 'Europe/Berlin', hasTouch: mobile, isMobile: mobile });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    await page.addInitScript(() => {
        const watchers = new Map();
        let nextId = 1;
        Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
            watchPosition: (ok) => {
                watchers.set(nextId, ok);
                return nextId++;
            },
            clearWatch: (id) => watchers.delete(id),
            getCurrentPosition: () => undefined,
        } });
        /** Metres north/east of a fixed point near Mahlwinkel; age in seconds. */
        window.__fix = ({ n = 0, e = 0, acc = 8, age = 0, heading = null, speed = null }) => {
            const coords = { latitude: 52.3832 + n / 111195, longitude: 11.8187 + e / (111195 * Math.cos(52.3832 * Math.PI / 180)), accuracy: acc, heading, speed };
            watchers.forEach((ok) => ok({ coords, timestamp: Date.now() - age * 1000 }));
        };
        window.__wake = { refuse: false, requests: 0, held: 0 };
        Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => {
            window.__wake.requests += 1;
            if (window.__wake.refuse) {
                throw new DOMException('refused', 'NotAllowedError');
            }
            window.__wake.held += 1;
            const listeners = [];
            let open = true;
            const release = async () => {
                if (open) {
                    open = false;
                    window.__wake.held -= 1;
                    listeners.forEach((fn) => fn());
                }
            };
            window.__wake.drop = release;
            return { release, addEventListener: (type, fn) => listeners.push(fn) };
        } } });
        window.__hide = (hidden) => {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
            document.dispatchEvent(new Event('visibilitychange'));
        };
        // iOS style: permission prompt and webkitCompassHeading.
        DeviceOrientationEvent.requestPermission = async () => 'granted';
        window.__compass = (heading, accuracy) => {
            clearInterval(window.__compassTimer);
            window.__compassTimer = setInterval(() => window.dispatchEvent(Object.assign(new Event('deviceorientation'), { webkitCompassHeading: heading, webkitCompassAccuracy: accuracy, beta: 20, gamma: 0 })), 50);
        };
    });
    await page.goto(base);
    await page.getByTestId('new-plan').click();
    await page.getByRole('radio', { name: 'Mission 24' }).click();
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1500);
    const key = (k, extra = {}) => page.evaluate(([value, more]) => window.dispatchEvent(new KeyboardEvent('keydown', { key: value, ...more })), [k, extra]);
    const fix = (options) => page.evaluate((o) => window.__fix(o), options);
    const text = async (selector) => (await page.locator(selector).first().textContent({ timeout: 1500 }).catch(() => '')) ?? '';
    const panel = () => text('.fieldpanel');
    const shot = (label) => page.screenshot({ path: `${out}/${name}-${label}.png` });
    await key('k');
    await key('k', { ctrlKey: true });
    await page.waitForTimeout(200);
    await page.keyboard.type('Task Force');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(700);
    await page.getByTestId('field-navigate').first().click();
    check(`${name}:gps-off-says-map-centre`, (await text('[data-testid=nav-from]')).includes('ab Kartenmitte'));

    // GPS on without a fix: no numbers at all, in particular none from the map centre.
    await page.getByTestId('locate').click();
    await page.waitForTimeout(200);
    check(`${name}:searching-has-no-value`, (await page.getByTestId('nav-value').count()) === 0 && (await text('.navcard')).includes('Suche GPS'));

    await fix({});
    await page.waitForTimeout(600);
    const fresh = await text('[data-testid=nav-value]');
    check(`${name}:bearing-has-reference`, /\d{3}° geogr\./.test(fresh) && (await text('.navcard')).includes('Handkompass'));
    check(`${name}:arrow-map-up`, (await page.getByTestId('navcard').getAttribute('data-arrow')) === 'map');
    check(`${name}:screen-kept-on`, (await page.evaluate(() => window.__wake.held)) === 1 && (await text('[data-testid=field-notes]')).includes('Bildschirm bleibt an'));

    // A much worse fix does not replace the recent good one.
    await fix({ e: 900, acc: 2000 });
    await page.waitForTimeout(300);
    check(`${name}:good-fix-kept`, (await text('[data-testid=nav-value]')) === fresh && (await text('[data-testid=fix-meta]')).includes('± 8 m'));

    // Walking: the arrow follows the course.
    await fix({ n: 3, heading: 40, speed: 1.4 });
    await page.waitForTimeout(200);
    check(`${name}:arrow-course`, (await page.getByTestId('navcard').getAttribute('data-arrow')) === 'course');

    // Stale: greyed last values with their age, also after the map was moved away.
    await page.getByTestId('gps-off').click();
    await page.getByTestId('locate').click();
    await fix({ age: 40 });
    await page.waitForTimeout(700);
    const staleValue = await text('[data-testid=nav-value]');
    await page.getByTestId('locate').click();
    await page.mouse.move(viewport.width / 2, viewport.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(viewport.width / 2 - 120, viewport.height * 0.3 + 60, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    check(`${name}:stale-keeps-values`, staleValue === fresh && (await text('[data-testid=nav-value]')) === fresh);
    check(`${name}:stale-says-age`, /vor 4\d s/.test(await text('[data-testid=nav-from]')) && (await page.locator('.navcard.is-stale').count()) === 1);
    await shot('stale');

    // Coarse: fewer digits, "≈", no bearing.
    await page.getByTestId('gps-off').click();
    await page.getByTestId('locate').click();
    await fix({ acc: 2000 });
    await page.waitForTimeout(500);
    check(`${name}:coarse-digits`, /^32U \w\w \d\d \d\d$/.test(await text('.fieldpanel__coord')));
    check(`${name}:coarse-no-bearing`, (await text('[data-testid=nav-value]')).startsWith('≈') && !(await text('[data-testid=nav-value]')).includes('°'));

    // Compass, iOS style: invalid is not north, poor says so, good is corrected to true north.
    await page.getByTestId('gps-off').click();
    await page.getByTestId('locate').click();
    await fix({});
    await page.evaluate(() => window.__compass(0, -1));
    await page.getByRole('button', { name: 'Kompass einschalten' }).click();
    await page.waitForTimeout(3500);
    check(`${name}:compass-invalid`, (await panel()).includes('Achterform') && !(await panel()).includes('Blick') && (await page.getByTestId('navcard').getAttribute('data-arrow')) === 'map');
    await page.evaluate(() => window.__compass(100, 10));
    await page.waitForTimeout(1500);
    const look = await text('[data-testid=fix-meta]');
    // The simulated landscape screen is turned against the phone; the heading is that of the screen.
    const hand = 100 + await page.evaluate(() => screen.orientation.angle);
    const trueNorth = Number(/Blick (\d{3})° geogr\./.exec(look)?.[1]);
    check(`${name}:compass-true-north`, look.includes(`Handkompass ${hand}° magn.`) && trueNorth - hand >= 4 && trueNorth - hand <= 6);
    check(`${name}:arrow-compass`, (await page.getByTestId('navcard').getAttribute('data-arrow')) === 'compass');
    await shot('compass');
    await page.evaluate(() => clearInterval(window.__compassTimer));
    await page.waitForTimeout(7500);
    check(`${name}:compass-expires`, !(await panel()).includes('Blick') && (await panel()).includes('keine Werte'));

    // Recording with a gap: two tracks, a notice, and no line in between.
    await page.getByTestId('record-start').click();
    for (const [n, age] of [[0, 200], [20, 190], [40, 180]]) {
        await fix({ n, age });
    }
    await page.evaluate(() => window.__hide(true));
    await page.evaluate(() => window.__hide(false));
    for (const [n, age] of [[300, 10], [320, 5], [340, 0]]) {
        await fix({ n, age });
    }
    await page.waitForTimeout(500);
    check(`${name}:gap-notice`, (await text('[data-testid=field-notes]')).includes('1 Lücke, 3 min'));
    check(`${name}:lock-warning`, (await text('[data-testid=field-notes]')).includes('Sperren des Telefons pausiert GPS'));
    const boxes = await page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const coord = rect('.fieldpanel__coord');
        const stop = rect('[data-testid=record-stop]');
        const box = rect('.fieldpanel');
        return { size: parseFloat(getComputedStyle(document.querySelector('.fieldpanel__coord')).fontSize), covered: !(coord.bottom <= stop.top || coord.right <= stop.left), share: box.height / innerHeight, stop: stop.height };
    });
    check(`${name}:coordinate-large-and-free`, boxes.size >= 22 && boxes.size <= 24 && !boxes.covered && boxes.stop >= 48);
    check(`${name}:map-stays-visible`, boxes.share <= 0.63);
    await shot('record');
    await page.getByTestId('record-stop').click();
    await page.waitForTimeout(300);
    check(`${name}:gap-splits-track`, (await page.evaluate(() => window.__asTacCounts().tracks)) === 2);

    // Wake lock taken away or refused: said so, and asked again when the page returns.
    await page.evaluate(() => {
        window.__wake.refuse = true;
        return window.__wake.drop();
    });
    await page.waitForTimeout(200);
    check(`${name}:wake-failure-stated`, (await text('[data-testid=field-notes]')).includes('Bildschirm kann ausgehen'));
    await page.evaluate(() => {
        window.__wake.refuse = false;
        window.__hide(false);
    });
    await page.waitForTimeout(200);
    check(`${name}:wake-again-on-return`, (await page.evaluate(() => window.__wake.held)) === 1);

    // Tools: status log without position, timers over a reload, remembered place outside the plan.
    await page.getByTestId('field-tools').click();
    await page.waitForTimeout(200);
    await shot('tools');
    await page.getByTestId('logHit').click();
    await page.waitForTimeout(200);
    check(`${name}:log-entry`, (await text('.toast')).length > 0 && (await page.locator('.toast', { hasText: 'Im Protokoll: Getroffen' }).count()) === 1);
    await page.getByTestId('timer-respawn-start').click();
    await page.getByTestId('timer-game-start').click();
    await page.waitForTimeout(1200);
    check(`${name}:timer-runs`, /^4:5\d$/.test(await text('[data-testid=timer-respawn]')));
    await page.getByTestId('spot-car').click();
    await page.waitForTimeout(200);
    await page.getByTestId('fieldtools').evaluate((node) => node.parentElement.scrollTo(0, 9999));
    await shot('tools-end');
    // Navigating to a remembered place closes the tools, so the arrow is in view.
    await page.getByTestId('spot-go').click();
    await page.waitForTimeout(200);
    check(`${name}:tools-close-on-navigate`, (await page.getByTestId('fieldtools').count()) === 0);
    check(`${name}:spot-target`, (await text('.navcard')).includes('Ziel: Auto') && (await text('[data-testid=nav-value]')).includes('Am Ziel'));
    // Arrival is left only clearly beyond the radius.
    await fix({ n: 340 + 18 });
    await page.waitForTimeout(150);
    check(`${name}:arrival-hysteresis`, (await text('[data-testid=nav-value]')).includes('Am Ziel'));
    await fix({ n: 340 + 40 });
    await page.waitForTimeout(150);
    check(`${name}:arrival-left`, !(await text('[data-testid=nav-value]')).includes('Am Ziel'));
    await shot('spot');
    // Too coarse a fix cannot be remembered, and a place stored that coarse gets no bearing.
    await page.getByTestId('gps-off').click();
    await page.getByTestId('locate').click();
    await fix({ n: 340, acc: 120 });
    await page.getByTestId('field-tools').click();
    check(`${name}:coarse-not-remembered`, await page.getByTestId('spot-camp').isDisabled());
    await page.getByTestId('field-tools').click();
    await page.getByTestId('record-start').click();
    await page.getByTestId('field-tools').click();
    // An update of the open plan is applied in place, and another plan opens through closeProject(), which saves the recording.
    check(`${name}:receive-while-recording`, await page.getByTestId('field-relay-receive').isEnabled());
    await page.getByTestId('field-tools').click();
    await page.getByTestId('record-stop').click();
    const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('as-tac.field')));
    check(`${name}:end-times-stored`, kept.timers.respawn > Date.now() && kept.spots.length === 1);
    const plans = await page.evaluate(async () => {
        const found = [];
        for (const { name: dbName } of await indexedDB.databases()) {
            const db = await new Promise((ok) => {
                const request = indexedDB.open(dbName);
                request.onsuccess = () => ok(request.result);
            });
            for (const store of db.objectStoreNames) {
                const rows = await new Promise((ok) => {
                    const request = db.transaction(store).objectStore(store).getAll();
                    request.onsuccess = () => ok(request.result);
                });
                found.push(...rows.map((row) => row?.project ?? row?.data ?? row).filter((row) => Array.isArray(row?.log)));
            }
            db.close();
        }
        return found.map((plan) => ({ log: plan.log.map((entry) => Object.keys(entry).filter((k) => entry[k] !== undefined).sort().join()), spots: JSON.stringify(plan).includes('"kind":"car"') }));
    });
    check(`${name}:log-has-no-position`, plans.length > 0 && plans.some((plan) => plan.log.length === 1 && plan.log[0] === 'id,t,text'));
    check(`${name}:spot-not-in-plan`, plans.every((plan) => !plan.spots));
    // A place that was stored with a coarse fix (older data): no bearing and no arrival from a good fix.
    await page.evaluate(() => {
        const data = JSON.parse(localStorage.getItem('as-tac.field'));
        window.__kept = data;
        localStorage.setItem('as-tac.field', JSON.stringify({ ...data, spots: [{ ...data.spots[0], accuracy: 2000 }] }));
    });
    await page.reload();
    await page.waitForTimeout(1500);
    const again = await page.evaluate(() => JSON.parse(localStorage.getItem('as-tac.field')));
    check(`${name}:timer-survives-reload`, again.timers.respawn === kept.timers.respawn && again.spots.length === 1);
    if (await page.locator('.ws').count()) {
        if ((await page.locator('.ws').getAttribute('data-mode')) !== 'field') {
            await key('k');
        }
        await page.getByTestId('locate').click();
        await fix({ n: 340 });
        await page.getByTestId('field-tools').click();
        await page.getByTestId('spot-go').click();
        await page.waitForTimeout(200);
        const value = await text('[data-testid=nav-value]');
        check(`${name}:coarse-place-stays-coarse`, value.startsWith('≈') && !value.includes('°') && !value.includes('Am Ziel'));
    } else {
        check(`${name}:reopened-after-reload`, false);
    }
    await context.close();
}

/** A live viewer records: updates of the plan go on, the path stays on the device and out of the plan. */
async function viewOnly() {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'de-CH', timezoneId: 'Europe/Berlin', geolocation: { latitude: 52.3832, longitude: 11.8187, accuracy: 8 }, permissions: ['geolocation'] });
    const open = async () => {
        const page = await context.newPage();
        page.on('pageerror', (error) => errors.push(`view-only: ${error.message}`));
        page.on('console', (msg) => msg.type() === 'error' && errors.push(`view-only: ${msg.text()}`));
        return page;
    };
    const owner = await open();
    await owner.setViewportSize({ width: 1280, height: 860 });
    await owner.goto(base);
    await owner.getByTestId('new-plan').click();
    await owner.getByTestId('create-plan').click();
    await owner.waitForSelector('.maplibregl-canvas');
    await owner.waitForTimeout(1200);
    await owner.getByRole('button', { name: 'Live', exact: true }).first().click();
    await owner.getByTestId('go-live').click();
    await owner.getByTestId('create-invite').click();
    const code = (await owner.getByTestId('invite-code').textContent()).replace(/\s/g, '');
    const page = await open();
    await page.goto(`${base}/#join=${code}`);
    await page.getByTestId('join-submit').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1200);
    const counts = () => page.evaluate(() => window.__asTacCounts());
    const addMarker = async (x) => {
        const before = (await counts()).elements;
        await owner.bringToFront();
        await owner.keyboard.press('Escape');
        await owner.keyboard.press('m');
        const box = await owner.locator('.maplibregl-canvas').boundingBox();
        await owner.mouse.click(box.x + box.width * x, box.y + box.height * 0.5);
        await page.waitForFunction((n) => window.__asTacCounts().elements === n, before + 1, { timeout: 15000 }).catch(() => undefined);
        return (await counts()).elements === before + 1;
    };
    const walk = async (from) => {
        for (let i = 0; i < 3; i += 1) {
            await context.setGeolocation({ latitude: 52.3832 + (from + i) * 0.0003, longitude: 11.8187, accuracy: 8 });
            await page.waitForTimeout(1100);
        }
    };
    const field = async () => {
        if ((await page.locator('.ws').getAttribute('data-mode')) !== 'field') {
            await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' })));
        }
        await page.getByTestId('fieldpanel').waitFor();
    };
    await field();
    check('view-only:is-view-only', (await counts()).readOnly === 1);
    await page.getByTestId('record-start').click();
    await walk(1);
    const points = async () => Number(await page.getByTestId('record-stop').locator('.num').textContent());
    const before = await points();
    check('view-only:says-device-only', (await page.getByTestId('field-notes').textContent()).includes('nur auf diesem Gerät'));
    await page.screenshot({ path: `${out}/view-only-recording.png` });
    check('view-only:update-arrives', await addMarker(0.35));
    await walk(4);
    check('view-only:recording-goes-on', before >= 2 && (await points()) > before);
    // The storage refuses once: the recording must come back, not vanish.
    await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
            if (this.transaction.db.name === 'as-tac-own-tracks') {
                IDBObjectStore.prototype.put = put;
                throw new DOMException('full', 'QuotaExceededError');
            }
            return put.apply(this, args);
        };
    });
    await page.getByTestId('record-stop').click();
    await page.waitForTimeout(500);
    check('view-only:failed-save-keeps-recording', (await page.getByTestId('record-stop').count()) === 1);
    await page.getByTestId('record-stop').click();
    await page.getByTestId('record-start').waitFor();
    await page.getByTestId('field-tools').click();
    const rows = page.getByTestId('own-path');
    await rows.first().waitFor({ timeout: 5000 }).catch(() => undefined);
    check('view-only:listed', (await rows.count()) === 1);
    check('view-only:not-in-plan', (await counts()).tracks === 0);
    await page.getByTestId('own-paths').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/view-only-paths.png` });
    check('view-only:second-update', await addMarker(0.45));
    await page.reload();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1000);
    await field();
    await page.getByTestId('field-tools').click();
    await rows.first().waitFor({ timeout: 5000 }).catch(() => undefined);
    check('view-only:survives-update-and-reload', (await rows.count()) === 1 && (await counts()).elements === 2);
    const download = page.waitForEvent('download');
    await page.getByTestId('own-path-export').click();
    const file = await download;
    const gpx = readFileSync(await file.path(), 'utf8');
    check('view-only:gpx', file.suggestedFilename().endsWith('.gpx') && gpx.includes('<trkseg>') && gpx.split('<trkpt').length > 4);
    await page.getByTestId('own-path-delete').click();
    await page.waitForTimeout(400);
    check('view-only:deleted', (await rows.count()) === 0);
    await page.locator('.toast', { hasText: 'Pfad gelöscht' }).getByRole('button', { name: 'Rückgängig' }).click();
    await page.waitForTimeout(400);
    check('view-only:delete-undone', (await rows.count()) === 1);
    await page.getByTestId('field-tools').click();
    await page.screenshot({ path: `${out}/view-only-path-on-map.png` });
    // Closing the plan ends the recording and keeps it; deleting the plan says that the paths go too.
    await owner.close();
    await page.getByTestId('record-start').click();
    await walk(8);
    await page.getByTestId('back').click();
    await page.getByTestId('open-plan').first().waitFor();
    await page.waitForTimeout(500);
    let told = '';
    while ((await page.getByTestId('plan-menu').count()) > 0 && !told.includes('Pfade')) {
        await page.getByTestId('plan-menu').first().click();
        await page.getByRole('menuitem', { name: 'Löschen' }).click();
        await page.waitForTimeout(600);
        told = (await page.locator('.toast').allTextContents()).join(' ');
    }
    check('view-only:close-keeps-and-delete-tells', told.includes('Auch 2 eigene Pfade gelöscht'));
    await page.screenshot({ path: `${out}/view-only-plan-deleted.png` });
    await context.close();
}

await viewOnly();
await privacy();
await sensors('sensors-phone', { width: 390, height: 844 });
await sensors('sensors-landscape', { width: 844, height: 390 });
await run('desktop', { width: 1440, height: 900 });
await run('phone', { width: 390, height: 844 });
await browser.close();
console.log(JSON.stringify(results, null, 1));
console.log(errors.length ? errors.join('\n') : 'no page errors');
