// Panels, shared controls and dialog focus against `vite preview` on :4000 (or BASE_URL).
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
const PANELS = ['inspector', 'layers', 'teams', 'phases', 'maps', 'share', 'live', 'settings', 'log'];
const browser = await playwright.chromium.launch();
const errors = [];

function check(name, ok, detail = '') {
    if (!ok) {
        errors.push(`check failed: ${name}${detail ? ` (${detail})` : ''}`);
    }
}

/** Runs in the page: text below 4.5:1, touch targets below `minTap`, controls without a spoken name. */
function audit(minTap) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const paint = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = (color) => {
        paint.clearRect(0, 0, 1, 1);
        paint.fillStyle = color;
        paint.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
        return [r, g, b, a / 255];
    };
    const over = (top, below) => [0, 1, 2].map((i) => top[i] * top[3] + below[i] * (1 - top[3])).concat(1);
    const luminance = (color) => {
        const [r, g, b] = color.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && !e.closest('[aria-hidden="true"]');
    const scope = document.querySelector('.panel.is-open');
    const low = new Set();
    const small = new Set();
    const unnamed = new Set();
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
        const text = walker.currentNode.textContent.trim();
        const element = walker.currentNode.parentElement;
        if (!text || element.tagName === 'OPTION' || !visible(element) || element.closest('.sr-only, :disabled')) {
            continue;
        }
        const layers = [];
        for (let node = element; node; node = node.parentElement) {
            const color = rgba(getComputedStyle(node).backgroundColor);
            layers.push(color);
            if (color[3] === 1) {
                break;
            }
        }
        let background = [255, 255, 255, 1];
        for (const layer of layers.reverse()) {
            background = over(layer, background);
        }
        const [light, dark] = [luminance(over(rgba(getComputedStyle(element).color), background)), luminance(background)].sort((a, b) => b - a);
        const ratio = (light + 0.05) / (dark + 0.05);
        if (ratio < 4.5) {
            low.add(`${text.slice(0, 20)} ${ratio.toFixed(2)}`);
        }
    }
    for (const element of scope.querySelectorAll('button, a[href], input, select, textarea, summary')) {
        if (!visible(element)) {
            continue;
        }
        const label = element.closest('label');
        const box = (label && ['checkbox', 'radio', 'color'].includes(element.type) ? label : element).getBoundingClientRect();
        const name = element.getAttribute('aria-label') || [...(element.labels ?? [])].map((x) => x.textContent).join('') || element.textContent.trim();
        if (box.width < minTap - 0.5 || box.height < minTap - 0.5) {
            small.add(`${name || element.className} ${Math.round(box.width)}x${Math.round(box.height)}`);
        }
        if (!name || /^#[0-9a-f]{6}$/i.test(name)) {
            unnamed.add(element.outerHTML.slice(0, 90));
        }
    }
    const groups = [...scope.querySelectorAll('.seg, .swatches')].filter((e) => !e.closest('[role="group"][aria-label], [role="group"][aria-labelledby]')).length;
    return { low: [...low], small: [...small], unnamed: [...unnamed], groups, overflow: document.documentElement.scrollWidth - innerWidth };
}

/** Opens a panel through whatever switcher this layout shows: rail, tab or «Mehr». */
async function openPanel(page, id) {
    const direct = page.locator(`#rail-${id}, #tab-${id}`).first();
    if (await direct.count()) {
        if (await direct.getAttribute('aria-pressed') !== 'true') {
            await direct.click();
        }
    } else {
        await page.getByTestId('panel-more').click();
        await page.locator(`.menu--panels [data-panel="${id}"]`).click();
    }
    await page.waitForTimeout(350);
}

async function open(viewport, appearance, touch, locale = 'de') {
    const context = await browser.newContext({ viewport, locale: 'de-CH', timezoneId: 'Europe/Berlin', hasTouch: touch, isMobile: touch });
    await context.addInitScript((mode) => localStorage.setItem('as-tac.appearance', mode), appearance);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(`${viewport.width}-${appearance}: ${error.message}`));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(`${viewport.width}-${appearance}: ${msg.text()}`));
    await page.goto(base);
    if (locale === 'en') {
        await page.getByTestId('language').click();
    }
    return { context, page };
}

async function createPlan(page) {
    await page.getByTestId('new-plan').click();
    await page.getByRole('radio', { name: 'Mission 24' }).click();
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1800);
}

async function run(name, viewport, appearance, touch, locale) {
    const { context, page } = await open(viewport, appearance, touch, locale);
    await createPlan(page);
    // Select the first HQ via the command palette (works on every form factor).
    await page.evaluate(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    });
    await page.waitForTimeout(200);
    await page.keyboard.type('Task Force');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);
    await page.screenshot({ path: `${out}/${name}-inspector.png` });
    for (const id of PANELS) {
        await openPanel(page, id);
        if (id === 'teams') {
            await page.locator('.panel .btn--primary').first().click();
            await page.waitForTimeout(250);
        }
        const result = await page.evaluate(audit, touch ? 48 : 0);
        check(`${name} ${id} contrast`, result.low.length === 0, result.low.join(', '));
        check(`${name} ${id} touch targets`, result.small.length === 0, result.small.join(', '));
        check(`${name} ${id} names`, result.unnamed.length === 0, result.unnamed.join(' '));
        check(`${name} ${id} named groups`, result.groups === 0, String(result.groups));
        check(`${name} ${id} no sideways scroll`, result.overflow <= 0, String(result.overflow));
        await page.screenshot({ path: `${out}/${name}-${id === 'inspector' ? 'inspector-panel' : id}.png` });
    }
    await context.close();
}

/** Every panel is reachable and named in the phone's tab row, by touch and by keyboard. */
async function tabs() {
    const { context, page } = await open({ width: 390, height: 844 }, 'day', true);
    await createPlan(page);
    await page.locator('[data-panels-button]').first().click();
    await page.waitForTimeout(500);
    const hidden = () => page.evaluate(() => {
        const head = document.querySelector('.panel__head').getBoundingClientRect();
        const row = document.querySelector('.panel .tabs').getBoundingClientRect();
        return [...document.querySelectorAll('.panel__head .tab')].filter((tab) => {
            const box = tab.getBoundingClientRect();
            const edge = tab.closest('.tabs') ? row : head;
            return box.left < edge.left - 1 || box.right > edge.right + 1;
        }).map((tab) => tab.textContent);
    });
    check('phone tabs all in view', (await hidden()).length === 0, (await hidden()).join());
    await page.locator('#tab-layers').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(150);
    check('arrow key moves to the next tab', await page.evaluate(() => document.activeElement?.id === 'tab-teams' && document.activeElement.getAttribute('aria-selected') === 'true'));
    await page.getByTestId('panel-more').click();
    check('more menu focuses its first entry', await page.evaluate(() => document.activeElement?.getAttribute('role') === 'menuitemradio'));
    await page.keyboard.press('Escape');
    check('Escape closes only the menu', await page.locator('.menu--panels').count() === 0 && await page.locator('.panel.is-open').count() === 1);
    check('focus returns to the more button', await page.evaluate(() => document.activeElement?.dataset.testid === 'panel-more'));
    await openPanel(page, 'settings');
    check('more button names the open panel', (await page.getByTestId('panel-more').textContent()).includes('Einstellungen'));
    check('tabs stay in view with a long name', (await hidden()).length === 0, (await hidden()).join());
    check('label names the plan name field', await page.getByLabel('Name des Plans').count() === 1);
    await openPanel(page, 'teams');
    await page.locator('.panel .btn--primary').first().click();
    check('swatches have colour names', await page.locator('.panel').getByRole('button', { name: 'Blau', exact: true }).count() === 1);
    await context.close();
}

/** Dialogs start on a useful control and give the focus back; at 200 % text the footer wraps. */
async function dialogs() {
    const { context, page } = await open({ width: 390, height: 844 }, 'day', true);
    const trigger = page.getByTestId('new-plan');
    const focus = () => page.evaluate(() => ({ close: Boolean(document.activeElement?.closest('.dialog__head')), inside: Boolean(document.activeElement?.closest('dialog[open]')), id: document.activeElement?.dataset.testid }));
    for (const how of ['Escape', 'button']) {
        await trigger.click();
        await page.waitForTimeout(350);
        const start = await focus();
        check(`dialog starts on a useful control (${how})`, start.inside && !start.close);
        if (how === 'Escape') {
            await page.keyboard.press('Escape');
        } else {
            await page.locator('.dialog__head .icon-btn').click();
        }
        await page.waitForTimeout(200);
        check(`focus returns to the trigger (${how})`, (await focus()).id === 'new-plan', JSON.stringify(await focus()));
    }
    await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
    });
    await trigger.click();
    await page.waitForTimeout(350);
    const cut = await page.evaluate(() => {
        const dialog = document.querySelector('dialog[open]').getBoundingClientRect();
        return [...document.querySelectorAll('dialog[open] .dialog__foot .btn')].filter((button) => {
            const box = button.getBoundingClientRect();
            return box.left < dialog.left || box.right > dialog.right || box.bottom > dialog.bottom || button.scrollWidth > button.clientWidth + 1;
        }).map((button) => button.textContent);
    });
    check('dialog footer fits at 200 % text', cut.length === 0, cut.join());
    await page.screenshot({ path: `${out}/panels-dialog-200.png` });
    await context.close();
}

await Promise.all([run('phone-day', { width: 390, height: 844 }, 'day', true), run('desktop-dark', { width: 1440, height: 900 }, 'dark', false), tabs()]);
await Promise.all([run('phone-red', { width: 390, height: 844 }, 'red', true, 'en'), run('landscape-dark', { width: 844, height: 390 }, 'dark', true), dialogs()]);
await browser.close();
console.log(errors.length ? errors.join('\n') : 'no page errors');
