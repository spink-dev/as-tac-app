// Two admins change the same object while one has no connection: nothing is lost, the clash can be
// decided, survives a reload and can be taken back. Local test mode, against `vite preview`.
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
    results[name] = Boolean(ok);
    if (!ok) {
        errors.push(`check failed: ${name}`);
    }
};
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'de-CH', timezoneId: 'Europe/Berlin' });
const watch = (page, name) => {
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(`${name}: ${msg.text()}`));
};
const settle = (ms = 900) => new Promise((resolve) => setTimeout(resolve, ms));
const panel = async (page) => {
    if (await page.getByTestId('live-panel').count()) {
        return;
    }
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
    await page.waitForFunction(() => document.activeElement?.closest('.palette'));
    await page.keyboard.type('Live');
    await page.keyboard.press('Enter');
    await settle(400);
};
const net = (page, value) => page.evaluate((v) => {
    window.__asTacNet = v;
}, value);
/** The marker as the server has it. */
const server = (page) => page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('as-tac-loopback:plan:'));
    return Object.values(JSON.parse(localStorage.getItem(key)).entities).filter((e) => e.collection === 'elements' && e.data).map((e) => e.data);
});
/** Each tab looks at its own part of the map: find the object by name. */
const select = async (page, name) => {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
    await page.waitForFunction(() => document.activeElement?.closest('.palette'));
    await page.keyboard.type(name);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__asTacSelection?.().length === 1, null, { timeout: 5000 });
    await settle(700);
};
const setLabel = async (page, name, text) => {
    await select(page, name);
    const field = page.getByLabel('Beschriftung').first();
    await field.waitFor({ timeout: 5000 });
    await field.fill(text);
    await field.press('Tab');
    await settle(500);
};

const owner = await context.newPage();
watch(owner, 'owner');
await owner.goto(base);
await owner.evaluate(() => localStorage.setItem('as-tac.prefs', JSON.stringify({ v: 2, locale: 'de', displayName: 'Sam', onboarded: true })));
await owner.reload();
await owner.getByTestId('new-plan').click();
await owner.getByTestId('create-plan').click();
await owner.waitForSelector('.maplibregl-canvas');
await settle(1200);
await panel(owner);
await owner.getByTestId('go-live').click();
await owner.getByTestId('live-panel').waitFor();
await owner.getByRole('button', { name: 'Als Admin' }).click();
await owner.getByTestId('create-invite').click();
const code = (await owner.getByTestId('invite-code').textContent()).replace(/\s/g, '');

const admin = await context.newPage();
watch(admin, 'admin');
await admin.goto(`${base}/#join=${code}`);
await admin.getByTestId('join-code').waitFor();
await admin.getByTestId('join-submit').click();
await admin.waitForSelector('.maplibregl-canvas');
await settle(1200);

await owner.keyboard.press('Escape');
await owner.keyboard.press('m');
const box = await owner.locator('.maplibregl-canvas').boundingBox();
const spot = { x: box.x + box.width * 0.4, y: box.y + box.height * 0.5 };
await owner.mouse.click(spot.x, spot.y);
await settle(400);
await owner.keyboard.press('Escape');
await owner.keyboard.press('Escape');
await owner.mouse.click(spot.x, spot.y);
await owner.getByLabel('Beschriftung').first().fill('Alpha');
await owner.getByLabel('Beschriftung').first().press('Tab');
await admin.waitForFunction(() => window.__asTacCounts().elements === 1, null, { timeout: 15000 });
await settle(800);

// Without connection the admin renames and moves it; the owner renames it as well.
await net(admin, { failRate: 1 });
await setLabel(admin, 'Alpha', 'Alpha Admin');
await select(admin, 'Alpha Admin');
await admin.evaluate(() => document.activeElement?.blur());
for (let i = 0; i < 5; i++) {
    await admin.keyboard.press('ArrowRight');
}
await settle(500);
await setLabel(owner, 'Alpha', 'Alpha Sam');
await settle(800);
check('owner-arrived', (await server(owner))[0].label === 'Alpha Sam');
const before = (await server(owner))[0].pos;

await net(admin, null);
await admin.evaluate(() => window.dispatchEvent(new Event('online')));
await panel(admin);
await admin.getByTestId('live-conflict').first().waitFor({ timeout: 25000 }).catch(() => undefined);
check('one-clash', (await admin.getByTestId('live-conflict').count()) === 1 && (await admin.getByTestId('keep-mine').count()) === 1);
const card = (await admin.getByTestId('live-conflict').first().textContent().catch(() => '')) ?? '';
check('both-values-readable', card.includes('Alpha Admin') && card.includes('Alpha Sam') && card.includes('Beschriftung'));
await settle(800);
const merged = (await server(owner))[0];
check('position-merged', merged.label === 'Alpha Sam' && (merged.pos[0] !== before[0] || merged.pos[1] !== before[1]));
check('badge', (await admin.locator('.live-badge__clash').count()) === 1);

for (const appearance of ['day', 'dark', 'red']) {
    await admin.evaluate((value) => {
        document.documentElement.dataset.appearance = value;
    }, appearance);
    await settle(200);
    await admin.screenshot({ path: `${out}/live-conflict-${appearance}.png` });
}
await admin.evaluate(() => {
    document.documentElement.dataset.appearance = 'day';
});

// Survives a reload.
await admin.evaluate(() => localStorage.setItem('as-tac.prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('as-tac.prefs')), locale: 'en' })));
await admin.reload();
await admin.waitForSelector('.maplibregl-canvas');
await settle(1500);
await panel(admin);
check('english', /Use mine/.test(await admin.getByTestId('keep-mine').textContent()));
await admin.screenshot({ path: `${out}/live-conflict-en.png` });
await admin.evaluate(() => localStorage.setItem('as-tac.prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('as-tac.prefs')), locale: 'de' })));
await admin.reload();
await admin.waitForSelector('.maplibregl-canvas');
await settle(1500);
await panel(admin);
check('after-reload', (await admin.getByTestId('live-conflict').count()) === 1);

for (const [name, size] of [['phone', { width: 390, height: 844 }], ['phone-wide', { width: 844, height: 390 }]]) {
    await admin.setViewportSize(size);
    await settle(500);
    await admin.getByTestId('keep-mine').scrollIntoViewIfNeeded();
    await admin.screenshot({ path: `${out}/live-conflict-${name}.png` });
    const fits = await admin.evaluate(() => [...document.querySelectorAll('.clash, .clash .btn')].every((el) => {
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= window.innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
    }));
    check(`${name}-fits`, fits);
}
// Fingers get large targets; English texts fit as well.
const cdp = await context.newCDPSession(admin);
await admin.setViewportSize({ width: 390, height: 844 });
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }] });
await settle(400);
if (await admin.evaluate(() => matchMedia('(pointer: coarse)').matches)) {
    check('touch-targets', await admin.evaluate(() => [...document.querySelectorAll('.clash .btn')].every((el) => el.getBoundingClientRect().height >= 47.5)));
} else {
    check('touch-emulated', false);
}
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
await cdp.send('Emulation.setEmulatedMedia', { features: [] });
await admin.setViewportSize({ width: 1440, height: 900 });
await settle(400);

// Decide with the keyboard, then take it back.
await admin.getByTestId('keep-mine').focus();
await admin.keyboard.press('Enter');
await settle(1200);
check('mine-applied', (await server(owner))[0].label === 'Alpha Admin' && (await admin.getByTestId('live-conflict').count()) === 0);
await admin.locator('.clash-done summary').click();
await admin.screenshot({ path: `${out}/live-conflict-decided.png` });
await admin.getByTestId('revert').first().click();
await settle(1200);
check('taken-back', (await server(owner))[0].label === 'Alpha Sam' && (await admin.getByTestId('live-conflict').count()) === 1);
await admin.getByTestId('keep-theirs').click();
await settle(300);
check('kept-theirs', (await server(owner))[0].label === 'Alpha Sam' && (await admin.getByTestId('live-conflict').count()) === 0);

// The owner selects the object: the other admin sees it, nothing is locked.
await owner.keyboard.press('Escape');
await settle(5200);
await select(owner, 'Alpha Sam');
await admin.locator('.person__doing').waitFor({ timeout: 12000 }).catch(() => undefined);
check('editing-hint', /Alpha Sam/.test((await admin.locator('.person__doing').first().textContent().catch(() => '')) ?? ''));

// The free quota is used up: calm message, the edit waits, then goes.
await net(admin, { error: { status: 402, message: 'x' } });
await setLabel(admin, 'Alpha Sam', 'Alpha wartet');
await panel(admin);
await admin.getByTestId('live-trouble').waitFor({ timeout: 8000 }).catch(() => undefined);
check('quota-message', /Kontingent/.test((await admin.getByTestId('live-trouble').textContent().catch(() => '')) ?? ''));
await admin.screenshot({ path: `${out}/live-quota.png` });
await net(admin, null);
await admin.getByTestId('live-trouble').getByRole('button').click();
await settle(1500);
check('quota-sent', (await server(owner))[0].label === 'Alpha wartet' && (await admin.getByTestId('live-trouble').count()) === 0);

// Removed from the plan: told so, the copy stays.
await admin.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('as-tac-loopback:plan:'));
    const state = JSON.parse(localStorage.getItem(key));
    delete state.members[sessionStorage.getItem('as-tac-loopback:user')];
    localStorage.setItem(key, JSON.stringify(state));
});
await admin.reload();
await admin.waitForSelector('.maplibregl-canvas');
await panel(admin);
await admin.getByTestId('live-ended').waitFor({ timeout: 15000 }).catch(() => undefined);
check('removed-told', (await admin.getByTestId('live-ended').count()) === 1);
check('copy-stays', (await admin.evaluate(() => window.__asTacCounts())).elements === 1);
await admin.screenshot({ path: `${out}/live-removed.png` });

await browser.close();
console.log(JSON.stringify(results, null, 1));
console.log(errors.length ? errors.join('\n') : 'no page errors');
process.exit(errors.length ? 1 : 0);
