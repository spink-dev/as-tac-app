// Two people leading one plan without a network: confirming the second one's key by code, both changing
// the plan, combining the states while a path is being recorded; then the way by file and a large plan.
// Codes travel through Chromium's fake camera (synthetic pictures, no phones).
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const base = process.env.BASE_URL ?? 'http://localhost:4000';
const folder = mkdtempSync(join(tmpdir(), 'astac-relay-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
const SIZE = 420;
const errors = [];
const results = {};
const people = [];
const check = (name, ok, detail) => {
    results[name] = detail ?? ok;
    if (!ok) {
        errors.push(`check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
    }
};
const finish = async (code) => {
    console.log(JSON.stringify(results, null, 1));
    console.log(errors.length ? errors.join('\n') : 'no page errors');
    process.exit(code);
};
process.on('uncaughtException', async (error) => {
    errors.push(`check failed: ${error.message}`);
    await Promise.race([Promise.allSettled(people.map(({ page, name }) => page.screenshot({ path: `${out}/relay-stuck-${name}.png` }))), new Promise((resolve) => setTimeout(resolve, 5000))]);
    await finish(1);
});

async function person(name, locale) {
    const film = join(folder, `${name}.y4m`);
    const browser = await playwright.chromium.launch({ channel: 'chromium', args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${film}`] });
    const context = await browser.newContext({
        viewport: { width: 1440, height: 900 }, locale, timezoneId: 'Europe/Berlin', acceptDownloads: true,
        geolocation: { latitude: 52.3832, longitude: 11.8187, accuracy: 6 },
    });
    const page = await context.newPage();
    // Playwright has no name for the screen lock permission, the protocol does.
    const session = await context.newCDPSession(page);
    const { browserContextId } = (await session.send('Target.getTargetInfo')).targetInfo;
    const allow = () => session.send('Browser.grantPermissions', { browserContextId, origin: new URL(base).origin, permissions: ['videoCapture', 'geolocation', 'wakeLockScreen'] });
    await allow();
    // Keep the file the system's share sheet would get, and open no sheet on this computer.
    await page.addInitScript(() => {
        navigator.share = async ({ files }) => {
            window.__shared = { name: files[0].name, type: files[0].type, bytes: [...new Uint8Array(await files[0].arrayBuffer())] };
        };
    });
    page.setDefaultTimeout(20000);
    page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
    page.on('console', (msg) => {
        if (msg.type() === 'error') {
            errors.push(`${name}: ${msg.text()}`);
        } else if (/relay: screen lock/.test(msg.text())) {
            results['screen-lock-error'] = msg.text().slice(0, 160);
        }
    });
    await page.goto(base);
    const who = { name, page, film, browser, context, allow };
    people.push(who);
    return who;
}
const counts = ({ page }) => page.evaluate(() => window.__asTacCounts());
const id = ({ page }, name) => page.getByTestId(name);
const closeAll = async ({ page }) => {
    for (let i = 0; i < 4 && await page.locator('dialog[open]').count(); i++) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(250);
    }
};
async function share(who, button) {
    const { page } = who;
    if ((await id(who, button).count()) === 0) {
        await page.locator('button').filter({ hasText: /^(Teilen|Share)$/ }).first().click();
    }
    await id(who, button).click();
}
/** Starts the camera where the browser wants a tap first, and waits for what the code turns out to be. */
async function scanned(who, result, timeout = 30000) {
    const go = id(who, 'relay-start');
    await go.or(id(who, 'relay-progress')).or(id(who, result)).first().waitFor();
    await who.page.waitForTimeout(400);
    if (await go.count()) {
        // It may start by itself in this very moment.
        await go.click({ timeout: 2000 }).catch(() => undefined);
    }
    await id(who, result).waitFor({ timeout });
}
/** Films the code `from` shows for the camera of `to`. */
async function film(from, to, loss = 0.25, factor = 1.9) {
    const code = from.page.locator('[data-testid="relay-code"][data-blocks]');
    await code.waitFor();
    await from.page.waitForTimeout(300);
    const blocks = Number(await code.getAttribute('data-blocks'));
    const pictures = await record(from.page, blocks === 1 ? 1 : Math.ceil(blocks * factor), SIZE);
    shoot(to.film, blocks === 1 ? Array(12).fill(pictures[0]) : pictures, blocks === 1 ? 0 : loss);
    return blocks;
}
async function place(who, label) {
    const before = (await counts(who)).elements;
    // (A click can land on an object of the template and select it instead: try the next spot.)
    for (const [x, y] of who.name === 'owner' ? [[330, 290], [470, 290], [820, 290]] : [[480, 200], [250, 280], [400, 420]]) {
        await who.page.keyboard.press('m');
        await who.page.mouse.click(x, y);
        await who.page.waitForTimeout(400);
        if ((await counts(who)).elements > before) {
            await who.page.keyboard.press('Escape');
            return;
        }
    }
    check(`placed-${label}`, false);
}

const owner = await person('owner', 'de-CH');
await id(owner, 'new-plan').click();
await owner.page.getByRole('radio', { name: 'Mission 24' }).click();
await id(owner, 'create-plan').click();
await owner.page.waitForSelector('.maplibregl-canvas');
await owner.page.waitForTimeout(1000);
const start = (await counts(owner)).elements;
const second = await person('second', 'en-GB');
await share(owner, 'relay-send');
await owner.page.locator('.relay input').fill('Alex');
await id(owner, 'relay-claim').click();
await film(owner, second);

// Way by file, on the owner's side: under a name and type Chrome on Android agrees to share.
await id(owner, 'relay-file').click();
await owner.page.waitForFunction(() => window.__shared);
const shared = await owner.page.evaluate(() => window.__shared);
check('file-name', shared.name.endsWith('-stand.astac.txt') && shared.type === 'text/plain', `${shared.name} ${shared.type}`);
const relayPath = join(folder, shared.name);
writeFileSync(relayPath, Buffer.from(shared.bytes));
check('screen-stays-on', (await owner.page.getByText('Der Bildschirm könnte ausgehen').count()) === 0);
await closeAll(owner);

// The second person receives in English and keeps the plan open.
await id(second, 'language').first().click();
await id(second, 'library-receive').first().click();
await scanned(second, 'relay-offer');
check('first-key-named', (await id(second, 'relay-first-key').count()) === 1);
await second.page.screenshot({ path: `${out}/relay-offer-new-en.png` });
await id(second, 'relay-accept').click();
await id(second, 'relay-close').click();
check('second-view-only', (await counts(second)).readOnly === 1);

// Their key, shown as a still code; the owner confirms; the list of admins goes back.
await share(second, 'relay-send');
await second.page.locator('.relay-more:not(.relay-parts) summary').click();
await second.page.locator('.relay-more:not(.relay-parts) input').fill('Bea');
await id(second, 'relay-show-key').click();
check('key-is-still-code', (await film(second, owner)) === 1);
await second.page.screenshot({ path: `${out}/relay-key-en.png` });
await share(owner, 'relay-receive');
await scanned(owner, 'relay-key');
await owner.page.screenshot({ path: `${out}/relay-key-confirm.png` });
check('key-carries-name', (await id(owner, 'relay-key').innerText()).includes('Bea'));
await id(owner, 'relay-key-confirm').click();
await film(owner, second);
await owner.page.screenshot({ path: `${out}/relay-roster.png` });
await closeAll(owner);
await second.page.locator('.relay .btn--primary').click();
await scanned(second, 'relay-info');
await second.page.screenshot({ path: `${out}/relay-roster-en.png` });
await closeAll(second);
check('edit-unlocked-without-reopening', (await counts(second)).readOnly === 0);
await second.page.reload();
await second.page.waitForSelector('.maplibregl-canvas');
await second.page.waitForTimeout(1000);
check('edit-unlocked-after-restart', (await counts(second)).readOnly === 0);

// Both change the plan. The owner takes the other state in while recording a path.
await place(second, 'second');
await share(second, 'relay-send');
await film(second, owner);
await closeAll(second);
await place(owner, 'owner');
await owner.page.getByRole('button', { name: 'Feld', exact: true }).or(owner.page.getByRole('radio', { name: 'Feld', exact: true })).or(owner.page.getByRole('tab', { name: 'Feld', exact: true })).first().click();
await id(owner, 'locate').click();
await owner.page.locator('.fieldpanel__coord').waitFor();
await id(owner, 'record-start').click();
await id(owner, 'record-stop').waitFor();
await id(owner, 'field-tools').click();
await id(owner, 'field-relay-receive').click();
await scanned(owner, 'relay-offer');
check('both-changed-is-merge', (await id(owner, 'relay-offer').getAttribute('data-decision')) === 'merge', await id(owner, 'relay-offer').getAttribute('data-decision'));
await owner.page.screenshot({ path: `${out}/relay-merge.png` });
await id(owner, 'relay-accept').click();
await id(owner, 'relay-close').click();
check('merged', (await counts(owner)).elements === start + 2, `${(await counts(owner)).elements}/${start + 2}`);
check('recording-goes-on', (await id(owner, 'record-stop').count()) === 1);
await id(owner, 'record-stop').click();

// Files on the other device: through the library, and an ordinary plan file through «Receive».
await second.page.getByRole('button', { name: /^(Back|Zurück)/ }).first().click();
await second.page.getByRole('button', { name: /Open (a )?file|Open plan|Open/ }).first().click();
let chooser = second.page.waitForEvent('filechooser');
await id(second, 'import-pick').click();
await (await chooser).setFiles(relayPath);
await id(second, 'relay-offer').waitFor();
check('library-recognises-relay-file', (await id(second, 'relay-offer').getAttribute('data-decision')) === 'older', await id(second, 'relay-offer').getAttribute('data-decision'));
await second.page.screenshot({ path: `${out}/relay-older-en.png` });
await closeAll(second);
await owner.page.getByRole('button', { name: 'Planen', exact: true }).or(owner.page.getByRole('radio', { name: 'Planen', exact: true })).or(owner.page.getByRole('tab', { name: 'Planen', exact: true })).first().click();
const exported = owner.page.waitForEvent('download');
await share(owner, 'share-download');
const plain = join(folder, 'plan.astac');
await (await exported).saveAs(plain);
// As it arrives when shared from Chrome on Android.
copyFileSync(plain, `${plain}.txt`);
await second.context.clearPermissions();
await id(second, 'library-receive').first().click();
chooser = second.page.waitForEvent('filechooser');
await id(second, 'relay-open-file').click();
await (await chooser).setFiles(`${plain}.txt`);
await second.page.waitForTimeout(2500);
const imported = await second.page.locator('dialog[open]').innerText();
check('ordinary-file-goes-to-import', imported.includes('Mission 24') && !(await id(second, 'relay-error').count()), imported.slice(0, 80).replace(/\n/g, ' | '));
await second.page.screenshot({ path: `${out}/relay-import-en.png` });
await second.allow();
await closeAll(second);

// A plan of the size a big event really has.
await owner.page.evaluate(async () => {
    const open = indexedDB.open('as-tac-v2');
    const db = await new Promise((resolve, reject) => Object.assign(open, { onsuccess: () => resolve(open.result), onerror: () => reject(open.error) }));
    const store = db.transaction('projects', 'readwrite').objectStore('projects');
    const all = store.getAll();
    await new Promise((resolve) => (all.onsuccess = resolve));
    const row = all.result[0];
    const model = row.data.elements.find((item) => item.kind === 'marker');
    const word = () => Math.random().toString(36).slice(2, 9);
    for (let i = 0; i < 340; i++) {
        row.data.elements.push({ ...structuredClone(model), id: `big_${word()}${i}`, label: `${word()} ${i}`, pos: [11.8 + Math.random() * 0.04, 52.37 + Math.random() * 0.03] });
    }
    row.data.updatedAt = new Date().toISOString();
    const put = store.put(row);
    await new Promise((resolve) => (put.onsuccess = resolve));
    db.close();
});
await owner.page.reload();
await owner.page.waitForSelector('.maplibregl-canvas');
await owner.page.waitForTimeout(1200);
await share(owner, 'relay-send');
await owner.page.locator('[data-testid="relay-code"][data-blocks]').waitFor();
const loss = 0.4;
const big = await film(owner, second, loss, 2.6);
await owner.page.screenshot({ path: `${out}/relay-send-1440.png` });
const began = Date.now();
await id(second, 'library-receive').first().click();
await scanned(second, 'relay-offer', 60000);
results['large-plan'] = { elements: (await counts(owner)).elements, blocks: big, bytesAbout: big * 877 - 32, loss, secondsUntilResult: (Date.now() - began) / 1000 };
check('large-plan-is-large', big >= 18, big);
check('large-plan-decision', (await id(second, 'relay-offer').getAttribute('data-decision')) === 'update', await id(second, 'relay-offer').getAttribute('data-decision'));
await second.page.screenshot({ path: `${out}/relay-large-en.png` });
await Promise.all(people.map(({ browser }) => browser.close()));
await finish(errors.length ? 1 : 0);
