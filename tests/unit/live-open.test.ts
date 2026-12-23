// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/* Opening a joined, viewed or reloaded plan is refused when the open one can't be saved: nothing may claim it opened. */
const opens = vi.hoisted(() => ({ result: true, close: true, route: { name: 'library' } as { name: string; projectId?: string }, said: [] as string[] }));

vi.mock('../../src/core/pwa', () => ({}));
vi.mock('../../src/core/store/route', () => ({
    openProject: vi.fn(async () => opens.result),
    closeProject: vi.fn(async () => opens.close),
    useRoute: Object.assign(() => opens.route, { getState: () => ({ route: opens.route }) }),
}));
vi.mock('../../src/core/store/ui', async (original) => ({
    ...(await original<object>()),
    toast: (text: string) => void opens.said.push(text),
}));
vi.mock('../../src/core/live/session', () => ({
    joinLive: async () => ({ project: { id: 'p1' }, info: { name: 'Alpha', role: 'viewer' }, alreadyMember: false }),
    preferredBackend: () => 'loopback',
    liveSession: () => null,
    unlinkLive: async () => undefined,
    signInDevice: async () => undefined,
}));
const plan = { planId: 'r1', name: 'Bravo', areaId: null, role: 'owner' };
vi.mock('../../src/core/live/viewLink', () => ({
    viewToken: () => null,
    openViewLink: async () => ({ projectId: 'p2', name: 'Charlie', offline: false }),
    plansWithoutCopy: async () => [plan],
    loadOwnPlan: async () => ({ id: 'p3' }),
    giveUpOwnPlan: async () => undefined,
    keepOwnViewToken: async () => undefined,
}));

let root: Root;
let host: HTMLElement;
const settle = () => act(async () => void await new Promise((resolve) => setTimeout(resolve, 20)));
const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function show(payload: object) {
    const { JoinDialog } = await import('../../src/features/live/JoinDialog');
    const { showDialog } = await import('../../src/core/store/dialogs');
    showDialog('join', payload);
    await act(async () => root.render(createElement(JoinDialog)));
    await settle();
}
const isOpen = async () => (await import('../../src/core/store/dialogs')).useDialogs.getState().open === 'join';

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
        this.open = false;
    };
    Object.assign(opens, { result: true, close: true, route: { name: 'library' } });
    opens.said.length = 0;
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
});
afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
});

const REFUSED = /could not be saved|nicht speichern/;
const cases: [string, object, string | null, RegExp][] = [
    ['joining with a code', { code: 'ABCD2345' }, 'join-submit', /Alpha/],
    ['a view link', { view: 'x'.repeat(32) }, null, /Charlie/],
];

describe('the open plan can not be saved', () => {
    for (const [name, payload, button, done] of cases) {
        for (const how of ['openProject', 'closeProject'] as const) {
            it(`${name}: says so and stays, instead of reporting success (${how} refused)`, async () => {
                Object.assign(opens, how === 'openProject' ? { result: false } : { close: false, route: { name: 'workspace', projectId: 'other' } });
                await show(payload);
                if (button) {
                    await act(async () => find(button)!.click());
                    await settle();
                }
                expect(opens.said).toEqual([]);
                expect(await isOpen()).toBe(true);
                expect(document.querySelector('[role="alert"]')?.textContent).toMatch(REFUSED);
            });
        }

        it(`${name}: reports success once the plan is open`, async () => {
            await show(payload);
            if (button) {
                await act(async () => find(button)!.click());
                await settle();
            }
            expect(opens.said.join()).toMatch(done);
            expect(await isOpen()).toBe(false);
        });
    }

    it('loading an own plan keeps the dialog and says why', async () => {
        opens.result = false;
        await show({});
        await act(async () => find('online-reload')!.click());
        await settle();
        expect(opens.said.join()).toMatch(REFUSED);
        expect(await isOpen()).toBe(true);
        opens.result = true;
        await act(async () => find('online-reload')!.click());
        await settle();
        expect(await isOpen()).toBe(false);
    });
});
