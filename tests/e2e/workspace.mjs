// Workspace on phone (touch), landscape phone and desktop. Usage: node tests/e2e/workspace.mjs <outdir>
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
        console.log(`check failed: ${name} ${detail}`);
        process.exitCode = 1;
    }
};
const project = (page) => page.evaluate(() => new Promise((resolve) => {
    const request = indexedDB.open('as-tac-v2');
    request.onsuccess = () => {
        const all = request.result.transaction('projects', 'readonly').objectStore('projects').getAll();
        all.onsuccess = () => resolve(all.result.find((row) => row.data.name === 'Arbeitsplatz')?.data);
    };
}));
const saved = async (page) => {
    await page.waitForTimeout(900);
    return project(page);
};
const camera = (page) => page.evaluate(() => window.__asTacCamera());
const selection = (page) => page.evaluate(() => window.__asTacSelection());
const focus = (page) => page.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.id || document.activeElement?.className}`);
const rect = (page, selector) => page.locator(selector).first().boundingBox();
const apart = (a, b) => !a || !b || a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;

async function open(viewport, touch, appearance = 'day', name = 'Arbeitsplatz') {
    const context = await browser.newContext({ viewport, locale: 'de-CH', timezoneId: 'Europe/Berlin', hasTouch: touch, isMobile: touch });
    await context.addInitScript((mode) => localStorage.setItem('as-tac.appearance', mode), appearance);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    await page.goto(base);
    await newPlan(page, name);
    const cdp = await context.newCDPSession(page);
    const point = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const swipe = async (x1, y1, x2, y2, hold = 0) => {
        await point('touchStart', x1, y1);
        await page.waitForTimeout(hold);
        for (let i = 1; i <= 10; i++) {
            await point('touchMove', x1 + ((x2 - x1) * i) / 10, y1 + ((y2 - y1) * i) / 10);
            await page.waitForTimeout(16);
        }
        await point('touchEnd');
        await page.waitForTimeout(500);
    };
    const tap = async (x, y) => {
        await page.touchscreen.tap(x, y);
        await page.waitForTimeout(420);
    };
    return { context, page, swipe, tap };
}

async function newPlan(page, name) {
    await page.getByTestId('new-plan').first().click();
    await page.locator('dialog[open] input.input:not([type=search])').first().fill(name);
    await page.getByTestId('create-plan').click();
    await page.waitForSelector('.maplibregl-canvas');
    await page.waitForTimeout(1800);
}

async function phone() {
    const { context, page, swipe, tap } = await open({ width: 390, height: 844 }, true);
    const shot = (name) => page.screenshot({ path: `${out}/workspace-phone-${name}.png` });
    const undo = page.getByTestId('undo');
    check('phone: undo, redo and search are reachable', await undo.isVisible() && await page.getByTestId('redo').isVisible() && await page.locator('.topbar__search').isVisible());
    check('phone: focus is on the map after creating a plan', (await focus(page)).startsWith('CANVAS'), await focus(page));
    // The crosshair marks the middle of the map, which is what the readout names.
    const cross = await rect(page, '.crosshair');
    check('phone: crosshair at the map centre', Math.abs(cross.x + cross.width / 2 - 195) < 1 && Math.abs(cross.y + cross.height / 2 - 422) < 1, JSON.stringify(cross));
    check('phone: coordinates visible', await page.locator('.readout__coord').isVisible());
    await shot('1idle');

    await page.locator('.dock [data-testid="tool-marker"]').tap();
    const team = page.locator('.ctxbar > :first-child select');
    check('phone: team picker comes first', await team.count() === 1);
    await page.getByTestId('place-here').tap();
    await page.waitForTimeout(400);
    const c = await camera(page);
    await tap(110, 330);
    let plan = await saved(page);
    check('phone: tool stays armed for a second object', plan.elements.length === 2, String(plan.elements.length));
    const placed = plan.elements[0].pos;
    check('phone: «Hier setzen» uses the crosshair', Math.hypot(placed[0] - c.center[0], placed[1] - c.center[1]) < 0.0012, JSON.stringify([placed, c.center]));
    check('phone: chip instead of a sheet', await page.getByTestId('selection-chip').isVisible() && await page.locator('.panel.is-open').count() === 0);
    const chip = await rect(page, '.selchip');
    check('phone: chip fits on screen', chip.x >= 0 && chip.x + chip.width <= 390 && chip.height < 70, JSON.stringify(chip));
    await shot('2placed');
    await page.getByTestId('tool-done').tap();

    // Tapping empty map drops the selection; then a swipe that starts on a marker moves the map only.
    await tap(60, 560);
    check('phone: nothing selected', (await selection(page)).length === 0);
    const before = plan.elements[1].pos;
    const camBefore = await camera(page);
    await swipe(110, 330, 190, 390);
    plan = await saved(page);
    const camAfter = await camera(page);
    check('phone: swipe on an unselected marker leaves it', JSON.stringify(plan.elements[1].pos) === JSON.stringify(before));
    check('phone: and pans the map', Math.abs(camAfter.center[0] - camBefore.center[0]) > 0.0005);
    // Held first, the same swipe takes the marker along, and it can be undone from the toast.
    await swipe(190, 390, 150, 480, 650);
    plan = await saved(page);
    check('phone: held marker moves', JSON.stringify(plan.elements[1].pos) !== JSON.stringify(before));
    await shot('3moved');
    await page.locator('.toast .btn').last().tap();
    plan = await saved(page);
    check('phone: undo offered and works', JSON.stringify(plan.elements[1].pos) === JSON.stringify(before));

    // Several.
    await tap(60, 560);
    await page.getByTestId('multi').tap();
    await tap(190, 390);
    const middle = [195 + 80, 422 + 60];
    await tap(middle[0], middle[1]);
    check('phone: «Mehrere» collects', (await selection(page)).length === 2, JSON.stringify(await selection(page)));
    await shot('4multi');
    await swipe(190, 390, 190, 330);
    const moved = await saved(page);
    check('phone: the group moves together', moved.elements.every((e, i) => e.pos[1] > plan.elements[i].pos[1] + 0.0001));
    await undo.tap();
    plan = await saved(page);
    check('phone: a group move is one undo step', JSON.stringify(plan.elements[1].pos) === JSON.stringify(before) && plan.elements[0].pos[1] < moved.elements[0].pos[1]);
    await page.getByRole('button', { name: 'Auswahl aufheben' }).tap();

    // Route: distances, crosshair point, vertex under the finger.
    await page.locator('.dock [data-testid="tool-route"]').tap();
    await tap(90, 520);
    await tap(180, 560);
    const info = await page.getByTestId('draft-info').innerText();
    check('phone: draft bar shows bearing, leg and total', /°.*m[\s\S]*Σ.*m/.test(info), info);
    await shot('5draft');
    const bars = await Promise.all(['.dock', '.attribution', '.ctxbar', '.draftbar', '.readout', '.hud-right', '.topbar__modes'].map((s) => rect(page, s)));
    for (let i = 0; i < bars.length; i++) {
        for (let j = i + 1; j < bars.length; j++) {
            check(`phone: bars ${i} and ${j} do not overlap`, apart(bars[i], bars[j]), JSON.stringify([bars[i], bars[j]]));
        }
    }
    check('phone: bearing names its north', /° (GeN|GiN|MaN)/.test(info), info);
    await page.getByTestId('finish-draft').tap();
    await page.waitForTimeout(400);
    await page.getByTestId('tool-done').tap();
    plan = await saved(page);
    const points = plan.elements.find((e) => e.kind === 'route').points;
    // The route may have been panned clear of the chip: find the vertex by the camera.
    const cam = await camera(page);
    const perPx = (points[1][0] - points[0][0]) / 90;
    const vertex = [195 + (points[1][0] - cam.center[0]) / perPx, 0];
    const latPx = (points[0][1] - points[1][1]) / 40;
    vertex[1] = 422 - (points[1][1] - cam.center[1]) / latPx;
    await swipe(vertex[0] + 14, vertex[1] + 12, vertex[0] + 60, vertex[1] - 40);
    plan = await saved(page);
    const dragged = plan.elements.find((e) => e.kind === 'route').points;
    check('phone: vertex grabbed 18 px beside it', JSON.stringify(dragged[1]) !== JSON.stringify(points[1]) && JSON.stringify(dragged[0]) === JSON.stringify(points[0]));
    await page.getByTestId('chip-delete').tap();
    await page.waitForTimeout(300);
    check('phone: focus after deleting', !(await focus(page)).startsWith('BODY'), await focus(page));

    // Large text: the mode bar stays usable.
    await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
    });
    await page.waitForTimeout(400);
    const clipped = await page.evaluate(() => [...document.querySelectorAll('.mode-btn')].filter((b) => b.scrollWidth > b.clientWidth + 1 || b.getBoundingClientRect().right > innerWidth).length);
    check('phone: mode bar at 200 % text', clipped === 0, String(clipped));
    check('phone: map controls clear of the mode bar at 200 %', apart(await rect(page, '.hud-right'), await rect(page, '.topbar__modes')));
    await shot('6largetext');
    await context.close();
}

/** A plan as used at a game: teams and phases bring up everything the bars can show. */
async function fullPlan() {
    for (const [name, viewport] of [['phone', { width: 390, height: 844 }], ['land', { width: 844, height: 390 }]]) {
        const { context, page, tap } = await open(viewport, true, 'day');
        const press = (label) => page.locator('.panel').getByRole('button', { name: label, exact: true }).first().click();
        await page.locator('[data-panels-button]').first().tap();
        await page.locator('.panel').getByRole('tab', { name: 'Teams' }).click();
        await press('Team hinzufügen');
        await page.waitForTimeout(200);
        await press('Team hinzufügen');
        await page.locator('.panel').getByRole('tab', { name: 'Phasen' }).click();
        for (let i = 0; i < 3; i++) {
            await press('Phase hinzufügen');
            await page.waitForTimeout(250);
        }
        await page.locator('.panel').getByRole('button', { name: 'Schliessen' }).click();
        await page.waitForTimeout(500);
        const names = ['.dock', '.rail', '.readout', '.phasestrip', '.ctxbar', '.draftbar', '.selchip', '.hud-right', '.attribution', '.topbar__modes'];
        const bars = async (step) => {
            const boxes = await page.evaluate((list) => list.map((s) => [s, document.querySelector(s)?.getBoundingClientRect().toJSON()]).filter(([, r]) => r?.width), names);
            for (const [i, [a, box]] of boxes.entries()) {
                check(`${name} full, ${step}: ${a} on screen`, box.x >= 0 && box.x + box.width <= viewport.width + 0.5 && box.y >= 0 && box.y + box.height <= viewport.height + 0.5, JSON.stringify(box));
                for (const [b, other] of boxes.slice(i + 1)) {
                    check(`${name} full, ${step}: ${a} and ${b} do not overlap`, apart(box, other), JSON.stringify([box, other]));
                }
            }
        };
        await page.locator('[data-testid="tool-marker"]:visible').first().tap();
        await page.waitForTimeout(300);
        const stack = await rect(page, '.ctxbar');
        const before = await camera(page);
        await tap(name === 'phone' ? 45 : 400, stack.y - 75);
        await page.waitForTimeout(500);
        let plan = await saved(page);
        check(`${name} full: placed`, plan.elements.length === 1);
        check(`${name} full: map pans the placed object clear of the chip`, (await camera(page)).center[1] < before.center[1] - 0.00005);
        await bars('placed');
        const select = page.locator('.selchip select');
        check(`${name} full: chip has the team`, await select.count() === 1);
        await select.selectOption({ index: 1 });
        plan = await saved(page);
        const team = plan.elements[0].teamId;
        check(`${name} full: team set from the chip`, team === plan.teams[0].id, String(team));
        check(`${name} full: automatic name follows the team`, plan.elements[0].label === (plan.teams[0].callsign ?? plan.teams[0].name), plan.elements[0].label);
        await page.screenshot({ path: `${out}/workspace-full-${name}-placed.png` });
        await page.getByTestId('undo').first().tap();
        plan = await saved(page);
        check(`${name} full: one undo reverts the team`, plan.elements.length === 1 && plan.elements[0].teamId !== team);
        await page.locator('[data-testid="tool-route"]:visible').first().tap();
        await page.getByTestId('place-here').tap();
        await page.waitForTimeout(300);
        await tap(name === 'phone' ? 120 : 330, name === 'phone' ? 330 : 150);
        await bars('route');
        await page.screenshot({ path: `${out}/workspace-full-${name}-route.png` });
        await context.close();
    }
}

async function landscape() {
    const { context, page, tap } = await open({ width: 844, height: 390 }, true);
    const shot = (name) => page.screenshot({ path: `${out}/workspace-land-${name}.png` });
    const tools = await page.locator('.rail .icon-btn').evaluateAll((buttons) => buttons.map((b) => b.getBoundingClientRect()).filter((b) => b.bottom <= innerHeight && b.width >= 47 && b.height >= 47).length);
    check('landscape: every tool on screen', tools === 10, String(tools));
    await shot('1idle');
    await page.locator('.rail [data-testid="tool-route"]').tap();
    await tap(330, 180);
    await tap(480, 160);
    await shot('2draft');
    const names = ['.rail', '.readout', '.ctxbar', '.draftbar', '.hud-right', '.attribution', '.topbar__left', '.topbar__right'];
    const bars = await Promise.all(names.map((s) => rect(page, s)));
    for (let i = 0; i < bars.length; i++) {
        check(`landscape: ${names[i]} on screen`, bars[i] && bars[i].x >= 0 && bars[i].y >= 0 && bars[i].x + bars[i].width <= 844.5 && bars[i].y + bars[i].height <= 390.5, JSON.stringify(bars[i]));
        for (let j = i + 1; j < bars.length; j++) {
            check(`landscape: ${names[i]} and ${names[j]} do not overlap`, apart(bars[i], bars[j]), JSON.stringify([bars[i], bars[j]]));
        }
    }
    await page.getByTestId('finish-draft').tap();
    await page.getByTestId('tool-done').tap();
    await page.getByTestId('panels-button').tap();
    await page.waitForTimeout(400);
    check('landscape: panels open', await page.locator('.panel.is-open').isVisible());
    await shot('3panel');
    await context.close();
}

async function desktop() {
    const { context, page } = await open({ width: 1440, height: 900 }, false);
    const shot = (name) => page.screenshot({ path: `${out}/workspace-desk-${name}.png` });
    const click = async (x, y, options) => {
        await page.mouse.click(x, y, options);
        await page.waitForTimeout(150);
    };
    const drag = async (x1, y1, x2, y2) => {
        await page.mouse.move(x1, y1);
        await page.mouse.down();
        await page.mouse.move(x2, y2, { steps: 8 });
        await page.mouse.up();
        await page.waitForTimeout(250);
    };
    const buttons = page.locator('.panelrail__btn');
    const count = await buttons.count();
    check('desktop: every panel has a labelled button', count >= 9 && (await buttons.allInnerTexts()).every((text) => text.trim().length > 1), String(count));
    const last = await buttons.last().boundingBox();
    check('desktop: rail fits', last.y + last.height < 900, JSON.stringify(last));
    for (let i = 0; i < count; i++) {
        await buttons.nth(i).click();
        check(`desktop: attribution visible beside panel ${i}`, apart(await rect(page, '.attribution'), await rect(page, '.panel')));
        check(`desktop: panel ${i} opens`, await page.locator('.panel.is-open').isVisible() && await buttons.nth(i).getAttribute('aria-pressed') === 'true');
    }
    await shot('1panel');
    await page.locator('.panel').getByRole('button', { name: 'Schliessen' }).click();
    await page.waitForTimeout(200);
    check('desktop: focus returns to the rail', (await focus(page)).includes('rail-'), await focus(page));

    // Keyboard only: arm, pan, set three points at the crosshair, finish.
    await page.keyboard.press('r');
    const start = await camera(page);
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(250);
    check('desktop: arrow keys pan', (await camera(page)).center[0] > start.center[0]);
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(250);
    await page.keyboard.press('Enter');
    await shot('2keyboard');
    await page.keyboard.press('Enter');
    let plan = await saved(page);
    check('desktop: route set with the keyboard', plan.elements.length === 1 && plan.elements[0].points.length === 3, JSON.stringify(plan.elements));
    await page.keyboard.press('Delete');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    const scale = await page.locator('.scalebar').innerText();
    for (let i = 0; i < 3; i++) {
        await page.keyboard.press('+');
        await page.waitForTimeout(260);
    }
    check('desktop: + zooms', await page.locator('.scalebar').innerText() !== scale);
    for (let i = 0; i < 3; i++) {
        await page.keyboard.press('-');
        await page.waitForTimeout(260);
    }

    // Selection box, group drag, clipboard. Alt keeps the points where they are clicked.
    await page.keyboard.press('m');
    await click(500, 300);
    await page.keyboard.press('m');
    await click(600, 340);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.keyboard.down('Shift');
    await drag(440, 240, 660, 400);
    await page.keyboard.up('Shift');
    check('desktop: Shift-drag selects', (await selection(page)).length === 2, JSON.stringify(await selection(page)));
    plan = await saved(page);
    const before = plan.elements.map((e) => e.pos);
    await page.keyboard.press('Control+c');
    await drag(500, 300, 560, 380);
    plan = await saved(page);
    check('desktop: dragging one moves both', plan.elements.every((e, i) => e.pos[0] > before[i][0] && e.pos[1] < before[i][1]));
    await page.keyboard.press('Control+z');
    plan = await saved(page);
    check('desktop: one undo brings both back', plan.elements.every((e, i) => JSON.stringify(e.pos) === JSON.stringify(before[i])));
    await page.mouse.move(800, 600);
    await page.keyboard.press('Control+v');
    plan = await saved(page);
    const mid = [(plan.elements[2]?.pos[0] + plan.elements[3]?.pos[0]) / 2, (before[0][0] + before[1][0]) / 2];
    check('desktop: paste at the cursor', plan.elements.length === 4 && mid[0] > mid[1], String(plan.elements.length));
    await page.keyboard.press('Control+a');
    check('desktop: select all', (await selection(page)).length === 4);
    await page.waitForTimeout(400);
    await shot('3group');
    await page.keyboard.press('Control+x');
    plan = await saved(page);
    check('desktop: cut', plan.elements.length === 0);
    check('desktop: focus after cutting', !(await focus(page)).startsWith('BODY'), await focus(page));

    // Snapping: next to an own corner, with a cue; Alt suspends it.
    await page.keyboard.press('r');
    await click(220, 560);
    await page.keyboard.press('Enter');
    check('desktop: Enter after one click adds no point at the centre', /Erster Punkt/.test(await page.getByTestId('draft-info').innerText()));
    await click(340, 600);
    await page.keyboard.press('Enter');
    await page.keyboard.press('r');
    await page.mouse.move(344, 596);
    await page.waitForTimeout(150);
    check('desktop: cue near an own point', await page.getByTestId('snapcue').getAttribute('data-kind').catch(() => '') === 'vertex');
    await shot('4snap');
    await click(344, 596);
    await click(460, 520);
    await page.keyboard.press('Enter');
    plan = await saved(page);
    const [first, second] = plan.elements;
    check('desktop: snapped onto it', JSON.stringify(second.points[0]) === JSON.stringify(first.points[1]));
    await page.keyboard.press('r');
    await page.keyboard.down('Alt');
    await page.mouse.move(345, 597);
    await page.waitForTimeout(150);
    check('desktop: Alt suspends snapping', await page.getByTestId('snapcue').count() === 0);
    await page.keyboard.up('Alt');
    await page.keyboard.press('Escape');
    await page.getByTestId('snap').first().click();
    check('desktop: switch turns it off', await page.getByTestId('snap').first().getAttribute('aria-pressed') === 'false');

    // Palette: choosing an object leaves the keyboard on the map.
    await page.keyboard.press('Control+k');
    await page.locator('.palette input').fill('Route');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(900);
    check('desktop: focus after the palette', (await focus(page)).startsWith('CANVAS'), await focus(page));

    // A marker set where the panel will open is moved into view.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    if (await page.locator('.panel.is-open').count()) {
        await page.locator('.panel').getByRole('button', { name: 'Schliessen' }).click();
    }
    await page.waitForTimeout(400);
    const left = (await camera(page)).center[0];
    await page.keyboard.press('m');
    await click(1250, 820);
    await page.waitForTimeout(700);
    check('desktop: map moves when the panel would cover the new marker', await page.locator('.panel.is-open').count() === 1 && (await camera(page)).center[0] > left + 0.0005);
    await page.keyboard.press('Delete');

    // Between plans.
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    await page.getByTestId('back').click();
    await page.waitForTimeout(800);
    await newPlan(page, 'Zweiter');
    await page.keyboard.press('Control+v');
    await page.waitForTimeout(300);
    check('desktop: paste into another plan', (await page.evaluate(() => window.__asTacCounts())).elements === 2);
    await context.close();
}

/** Labels never catch a click meant for placing, and in select mode they come after the symbols. */
async function labels() {
    const { context, page } = await open({ width: 1440, height: 900 }, false);
    const click = async (x, y) => {
        await page.mouse.click(x, y);
        await page.waitForTimeout(500);
    };
    const place = async (x, y) => {
        await page.keyboard.press('m');
        await click(x, y);
    };
    const clear = async () => {
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
    };
    // Exact positions: no snapping to the road there.
    await page.keyboard.press('s');
    await place(700, 240);
    await page.locator('.panel').getByLabel('Beschriftung').fill('Langer Name');
    await page.locator('.panel').getByLabel('Beschriftung').press('Enter');
    let plan = await saved(page);
    const locked = plan.elements[0].id;
    await page.locator('.maplibregl-canvas').focus();
    await page.keyboard.press('l');
    plan = await saved(page);
    check('labels: object is named and locked', plan.elements[0].locked === true && plan.elements[0].label === 'Langer Name', JSON.stringify(plan.elements));
    await clear();
    await click(700, 272);
    check('labels: a locked object can be inspected by its label', (await selection(page))[0] === locked, JSON.stringify(await selection(page)));
    await page.screenshot({ path: `${out}/workspace-labels.png` });
    await clear();
    for (const [what, y] of [['label', 272], ['symbol', 242]]) {
        await place(700, y);
        plan = await saved(page);
        check(`labels: placing on a ${what} places`, plan.elements.length === 2, String(plan.elements.length));
        if (plan.elements.length === 2) {
            await page.keyboard.press('Control+z');
        }
        await clear();
    }
    await page.keyboard.press('r');
    await click(560, 280);
    await click(840, 280);
    await page.keyboard.press('Enter');
    plan = await saved(page);
    const free = plan.elements.find((element) => element.kind === 'route')?.id;
    check('labels: route beside the label', Boolean(free));
    await clear();
    await click(700, 273);
    check('labels: an editable line beside a locked label wins', (await selection(page))[0] === free, JSON.stringify([await selection(page), free]));
    await context.close();
}

const only = process.env.ONLY;
for (const [name, run] of Object.entries({ phone, fullPlan, landscape, desktop, labels })) {
    if (!only || only === name) {
        try {
            await run();
        } catch (error) {
            check(`${name}: ran to the end`, false, error.message.split('\n').slice(0, 4).join(' '));
        }
    }
}
console.log(errors.length ? `errors:\n${errors.join('\n')}` : 'no page errors');
await browser.close();
