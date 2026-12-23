// The online side in local test mode: members and roles, public view link, history, limits, ending a
// plan. Tabs are different users. No Supabase server is involved. Against `vite preview` on BASE_URL.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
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
context.setDefaultTimeout(20000);
const watch = (page, name) => {
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(`${name}: ${msg.text()}`));
};
const settle = (ms = 900) => new Promise((resolve) => setTimeout(resolve, ms));
const elements = (page, n) => page.waitForFunction((count) => window.__asTacCounts?.().elements === count, n, { timeout: 25000 }).then(() => true, () => false);
const panel = async (page, name) => {
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
    await page.waitForFunction(() => document.activeElement?.closest('.palette'));
    await page.keyboard.type(name);
    await page.keyboard.press('Enter');
    await settle(400);
};
const live = async (page) => {
    if (!(await page.getByTestId('online-members').isVisible())) {
        await panel(page, 'Live');
    }
    await page.getByTestId('online-members').waitFor();
};
const marker = async (page, x, y) => {
    await page.keyboard.press('Escape');
    await page.keyboard.press('m');
    const box = await page.locator('.maplibregl-canvas').boundingBox();
    await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
};
const shot = async (page, id, name) => {
    await page.getByTestId(id).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${out}/online-${name}.png` });
};
const open = async (name, url) => {
    const page = await context.newPage();
    watch(page, name);
    await page.goto(url);
    return page;
};

const owner = await open('owner', base);
await owner.getByTestId('new-plan').click();
await owner.getByTestId('create-plan').click();
await owner.waitForSelector('.maplibregl-canvas');
await settle(1200);
await panel(owner, 'Live');
await owner.getByTestId('go-live').click();
await owner.getByTestId('online-members').waitFor();
await owner.getByTestId('create-invite').click();
const code = (await owner.getByTestId('invite-code').textContent()).replace(/\s/g, '');
await marker(owner, 0.35, 0.5);
await elements(owner, 1);

// A second person joins as viewer.
const ada = await open('ada', `${base}/#join=${code}`);
await ada.getByTestId('join-submit').click();
await ada.waitForSelector('.maplibregl-canvas');
check('member-sees-plan', await elements(ada, 1));
await live(owner);
await owner.getByTestId('online-member').nth(1).waitFor();
check('members-listed', (await owner.getByTestId('online-member').count()) === 2);
await live(ada);
check('viewer-has-no-controls', (await ada.getByTestId('view-link').count()) === 0 && (await ada.getByTestId('online-history').count()) === 0
    && (await ada.getByRole('button', { name: /verwalten/ }).count()) === 0 && (await ada.getByTestId('online-end').count()) === 0);

// The public link opens without an account and follows changes, but can't edit.
await owner.getByTestId('view-create').click();
const url = await owner.getByTestId('view-url').inputValue();
check('view-url', /#view=[A-Za-z0-9_-]{32}$/.test(url));
await shot(owner, 'view-link', 'link');
const token = url.split('#view=')[1];
const guest = await open('guest', `${base}/#view=${token}`);
await guest.waitForSelector('.maplibregl-canvas');
check('guest-sees-plan', await elements(guest, 1));
check('token-left-address-bar', !guest.url().includes('view='));
check('guest-read-only', (await guest.evaluate(() => window.__asTacCounts().readOnly)) === 1);
await marker(owner, 0.45, 0.4);
await elements(owner, 2);
check('guest-follows', await elements(guest, 2));
await marker(guest, 0.6, 0.6);
await settle();
check('guest-cannot-edit', (await guest.evaluate(() => window.__asTacCounts().elements)) === 2);
await live(owner);
await owner.getByTestId('online-member').nth(1).waitFor();
check('guest-is-no-member', (await owner.getByTestId('online-member').count()) === 2);

// Offline the copy still opens from the same link.
const away = await context.newPage();
watch(away, 'away');
await away.addInitScript(() => {
    window.__asTacNet = { failRate: 1 };
});
await away.goto(`${base}/#view=${token}`);
await away.waitForSelector('.maplibregl-canvas');
check('guest-offline-copy', await elements(away, 2));
await away.close();

// Delete, then restore from the history as a normal edit.
await owner.keyboard.press('Escape');
const box = await owner.locator('.maplibregl-canvas').boundingBox();
await owner.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.4);
await owner.keyboard.press('Delete');
check('deleted', await elements(owner, 1));
await settle(1500);
await live(owner);
await owner.getByTestId('history-open').click();
await owner.getByTestId('history-row').first().waitFor();
await shot(owner, 'online-history', 'history');
await owner.getByTestId('history-row').filter({ hasText: 'Gelöscht' }).first().getByTestId('history-restore').click();
check('restored', await elements(owner, 2));
check('restore-reaches-others', await elements(ada, 2));

// Replacing the link ends the old one, the copy stays.
await owner.getByTestId('view-replace').click();
await owner.getByTestId('view-confirm').click();
await owner.waitForFunction((old) => document.querySelector('[data-testid="view-url"]')?.value !== old, url);
const late = await open('late', `${base}/#view=${token}`);
await late.getByTestId('view-error').waitFor();
check('old-link-refused', /gilt nicht mehr/.test(await late.getByTestId('view-error').textContent()));
await late.screenshot({ path: `${out}/online-old-link.png` });
await late.close();
check('guest-keeps-copy', (await guest.evaluate(() => window.__asTacCounts().elements)) === 2);

// Role change, then removal closes the open code.
const manage = () => owner.getByRole('button', { name: /verwalten/ }).first();
await manage().click();
await shot(owner, 'online-members', 'members');
await owner.getByTestId('online-member').nth(1).getByText('Admin', { exact: true }).click();
check('role-changed', await ada.waitForFunction(() => window.__asTacCounts().readOnly === 0, null, { timeout: 70000 }).then(() => true, () => false));
await owner.getByTestId('online-remove').click();
await owner.getByTestId('online-confirm').click();
await owner.waitForFunction(() => document.querySelectorAll('[data-testid="online-member"]').length === 1);
const again = await open('again', `${base}/#join=${code}`);
await again.getByTestId('join-submit').click();
await again.getByRole('alert').first().waitFor();
check('old-code-closed', (await again.locator('.maplibregl-canvas').count()) === 0);
await again.close();

// Disconnecting leaves the plan online and says so; it can be fetched again or ended for good.
await shot(owner, 'online-plan', 'plan');
await owner.getByTestId('live-stop').click();
await settle();
await owner.goto(base);
await owner.getByTestId('open-plan').first().waitFor();
await owner.getByRole('button', { name: 'Live beitreten' }).click();
await owner.getByTestId('online-myplans').waitFor();
await owner.screenshot({ path: `${out}/online-myplans.png` });
await owner.getByTestId('online-reload').click();
await owner.waitForSelector('.maplibregl-canvas');
check('own-plan-reloaded', await elements(owner, 2));
await live(owner);
await owner.getByTestId('online-end').click();
await owner.getByTestId('online-confirm').click();
await owner.getByTestId('go-live').waitFor();
check('server-empty', await owner.evaluate(() => !Object.keys(localStorage).some((key) => /^as-tac-loopback:(plan|members|history|view)/.test(key))));
check('local-copy-stays', (await owner.evaluate(() => window.__asTacCounts().elements)) === 2);

await browser.close();
console.log(JSON.stringify(results, null, 1));
console.log(errors.length ? errors.join('\n') : 'no page errors');
process.exit(errors.length ? 1 : 0);
