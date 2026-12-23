import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The real session, store, queue and databases against the test server, with a second admin who
 * writes to the server directly. Rule checked everywhere: an edit is in the plan of everyone or in
 * the list on this device — never just gone.
 */

vi.hoisted(() => {
    const storage = () => {
        const data = new Map<string, string>();
        return {
            getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, String(value)), removeItem: (key: string) => void data.delete(key),
            clear: () => data.clear(), key: (i: number) => [...data.keys()][i] ?? null, get length() {
                return data.size;
            },
        };
    };
    const target = new EventTarget();
    Object.assign(globalThis, {
        window: globalThis, localStorage: storage(), sessionStorage: storage(), location: { search: '', hash: '', href: 'http://localhost/', origin: 'http://localhost', pathname: '/' },
        addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target), dispatchEvent: target.dispatchEvent.bind(target),
        matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
        document: Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible', documentElement: { dataset: {}, lang: '' } }),
    });
});
vi.mock('../../src/map/ref', () => ({ currentCamera: () => null, mapRef: { current: null }, renderPlan: () => undefined, flyTo: () => undefined }));
vi.mock('../../src/core/pwa', () => ({ checkForUpdate: async () => undefined, onBeforeUpdate: () => () => undefined, usePwa: Object.assign(() => null, { getState: () => ({ status: 'current' }) }) }));

import { db } from '../../src/core/storage/db';
import { flushNow, saveProject, startAutosave } from '../../src/core/storage/projects';
import { createProject, createTeam } from '../../src/core/model/factory';
import { ProjectSchema, type Element, type Marker, type Project, type Route } from '../../src/core/model/schema';
import { mutate, useProject } from '../../src/core/store/project';
import { useUi } from '../../src/core/store/ui';
import { LoopbackBackend } from '../../src/core/live/loopback';
import { connectLive, disconnectLive, goLive, joinLive, liveSession, projectFromEntities, requestFullResync, unlinkLive } from '../../src/core/live/session';
import { decide, keepDb, keptAssetRefs, openKept, revert, saveShelfAsPlan, useKept } from '../../src/core/live/keep';
import { commitDrop, commitImageDrop } from '../../src/core/live/drop';
import { useLive } from '../../src/core/live/state';
import type { RemoteCollection } from '../../src/core/live/types';

type Net = { failRate?: number; error?: { status?: number; code?: string; message: string } } | null;
const net = (value: Net) => {
    (globalThis as unknown as { __asTacNet: Net }).__asTacNet = value;
};
const offline = () => net({ failRate: 1 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 6000) {
    const end = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > end) {
            throw new Error(`timeout: ${what}`);
        }
        await sleep(20);
    }
}

let server: LoopbackBackend;
let planId = '';
let projectId = '';
const LAYER = 'layer-1';
const marker = (id: string, label: string, pos: [number, number] = [8, 47]): Marker => ({ kind: 'marker', id, layerId: LAYER, label, pos, type: 'unit' });
const route = (id: string, points: [number, number][]): Route => ({ kind: 'route', id, layerId: LAYER, points, style: 'planned', arrow: true });

const plan = () => useProject.getState().project!;
const mine = (id: string) => plan().elements.find((e) => e.id === id) as Marker | undefined;
const row = (collection: RemoteCollection, id: string) => server.entities(planId, 0).find((e) => e.collection === collection && e.entityId === id);
/** What everyone else sees. */
const theirs = (id: string) => (row('elements', id)?.data ?? null) as Marker | null;
const edit = (id: string, change: (element: Marker) => void) => mutate('Edit', (draft) => change(draft.elements.find((e) => e.id === id) as Marker));
const open = () => useKept.getState().conflicts.filter((c) => c.state === 'open');
const setMembers = (change: (members: Record<string, { role: string; name: string }>) => void) => {
    const key = `as-tac-loopback:plan:${planId}`;
    const state = JSON.parse(localStorage.getItem(key)!);
    change(state.members);
    localStorage.setItem(key, JSON.stringify(state));
};

/** The second admin writes straight to the server, as a released app would (whole objects). */
async function kim(...ops: { collection?: RemoteCollection; id: string; data: unknown | null }[]) {
    const { result } = await server.apply(planId, 'kim', ops.map((op) => ({ collection: op.collection ?? 'elements', entityId: op.id, data: op.data, base: row(op.collection ?? 'elements', op.id)?.version ?? 0 })), 'kim-device');
    expect(result.conflicts).toEqual([]);
}
const kimEdits = (id: string, change: Partial<Marker>) => kim({ id, data: { ...theirs(id)!, ...change } });

async function sync() {
    net(null);
    liveSession()!.retryNow();
    await until(() => useLive.getState().queued === 0, 'queue empty');
    await liveSession()!.catchUp();
    await sleep(30);
}
const settled = () => until(() => db.liveOutbox.count().then((n) => n === useLive.getState().queued), 'queue stored');

async function reopen(stored?: Project) {
    await disconnectLive();
    useKept.setState({ projectId: null, conflicts: [], shelves: [] });
    if (stored) {
        await db.projects.update(projectId, { data: stored });
    }
    const data = (await db.projects.get(projectId))!.data as Project;
    useProject.getState().load(structuredClone(data));
    await connectLive(projectId);
}

startAutosave();

beforeEach(async () => {
    net(null);
    localStorage.clear();
    await Promise.all([db.projects.clear(), db.liveLinks.clear(), db.liveOutbox.clear(), db.kv.clear(), keepDb.conflicts.clear(), keepDb.shelves.clear()]);
    useKept.setState({ projectId: null, conflicts: [], shelves: [] });
    useUi.setState({ mode: 'plan', selection: [], toasts: [] });
    const project = createProject({ name: 'Plan', areaId: null });
    project.layers = [{ id: LAYER, name: 'Ebene', visible: true, opacity: 1, locked: false }];
    project.teams = [createTeam(0, 'Rot'), createTeam(1, 'Blau'), createTeam(2, 'Grün')];
    project.elements = [marker('a', 'Alpha'), marker('b', 'Bravo'), marker('c', 'Charlie'), route('r', [[8, 47], [8.01, 47], [8.02, 47], [8.03, 47]])];
    projectId = project.id;
    await saveProject(project);
    useProject.getState().load(structuredClone(project));
    await goLive('loopback');
    server = new LoopbackBackend();
    planId = (await db.liveLinks.get(projectId))!.remoteId;
    setMembers((members) => {
        members.kim = { role: 'admin', name: 'Kim' };
    });
    await sync();
    expect(theirs('a')?.label).toBe('Alpha');
});

afterEach(async () => {
    net(null);
    await disconnectLive();
    useProject.getState().close();
});

describe('two admins at the same time', () => {
    it('1 · name and position of one object: both stay, nothing to decide', async () => {
        offline();
        edit('a', (e) => {
            e.label = 'Alpha 2';
        });
        await kimEdits('a', { pos: [8.5, 47.5] });
        await sync();
        expect(theirs('a')).toMatchObject({ label: 'Alpha 2', pos: [8.5, 47.5] });
        expect(mine('a')).toMatchObject({ label: 'Alpha 2', pos: [8.5, 47.5] });
        expect(open()).toEqual([]);
    });

    it('2 · both move the same object: theirs applies, mine is listed; the decision writes only that field and can be taken back', async () => {
        offline();
        edit('a', (e) => {
            e.pos = [8.1, 47.1];
        });
        await kimEdits('a', { pos: [8.5, 47.5] });
        await sync();
        expect(theirs('a')?.pos).toEqual([8.5, 47.5]);
        expect(open()).toHaveLength(1);
        expect(open()[0]).toMatchObject({ label: 'Alpha', by: 'Kim', clash: { path: ['pos'], mine: [8.1, 47.1], theirs: [8.5, 47.5] } });
        await kimEdits('a', { notes: 'neu' });
        await sync();
        const { id } = open()[0];
        expect(await decide(id, 'mine')).toBe('ok');
        await sync();
        expect(theirs('a')).toMatchObject({ pos: [8.1, 47.1], notes: 'neu' });
        expect(open()).toEqual([]);
        expect(await revert(id)).toBe('ok');
        await sync();
        expect(theirs('a')).toMatchObject({ pos: [8.5, 47.5], notes: 'neu' });
        expect(open()).toHaveLength(1);
        expect(await decide(id, 'theirs')).toBe('ok');
        expect((await keepDb.conflicts.get(id))?.state).toBe('theirs');
    });

    it('3 · two different points of one route: both in the result', async () => {
        offline();
        mutate('Edit', (draft) => {
            (draft.elements.find((e) => e.id === 'r') as Route).points[3] = [8.03, 47.9];
        });
        await kim({ id: 'r', data: { ...route('r', [[8, 46.9], [8.01, 47], [8.02, 47], [8.03, 47]]) } });
        await sync();
        expect((row('elements', 'r')!.data as Route).points).toEqual([[8, 46.9], [8.01, 47], [8.02, 47], [8.03, 47.9]]);
        expect(open()).toEqual([]);
    });

    it('4 · deleting against editing is always listed, whoever did which', async () => {
        offline();
        mutate('Delete', (draft) => {
            draft.elements = draft.elements.filter((e) => e.id !== 'a');
        });
        edit('b', (e) => {
            e.label = 'Bravo 2';
        });
        await kimEdits('a', { label: 'Alpha K' });
        await kim({ id: 'b', data: null });
        await sync();
        expect(theirs('a')?.label).toBe('Alpha K');
        expect(mine('a')?.label).toBe('Alpha K');
        expect(theirs('b')).toBeNull();
        expect(open().map((c) => [c.entityId, c.clash.path.length, c.clash.mine === null])).toEqual(expect.arrayContaining([['a', 0, true], ['b', 0, false]]));
        for (const conflict of open()) {
            expect(await decide(conflict.id, 'mine')).toBe('ok');
        }
        await sync();
        expect(theirs('a')).toBeNull();
        expect(theirs('b')?.label).toBe('Bravo 2');
    });

    it('5 · open decisions survive reload, disconnecting and are not capped', async () => {
        mutate('Add', (draft) => {
            draft.elements.push(...Array.from({ length: 45 }, (_, i) => marker(`m${i}`, `M${i}`) as Element));
        });
        await sync();
        offline();
        mutate('Rename', (draft) => {
            draft.elements.forEach((e) => {
                if (e.id.startsWith('m')) {
                    e.label += ' ich';
                }
            });
        });
        await kim(...Array.from({ length: 45 }, (_, i) => ({ id: `m${i}`, data: { ...theirs(`m${i}`)!, label: `M${i} Kim` } })));
        await sync();
        expect(open()).toHaveLength(45);
        // One message, not forty-five.
        expect(useUi.getState().toasts.filter((x) => /45/.test(x.text))).toHaveLength(1);
        await reopen();
        await until(() => open().length === 45, 'listed after reload');
        await unlinkLive(projectId);
        await openKept(projectId);
        expect(open()).toHaveLength(45);
        expect(await decide(open()[0].id, 'mine')).toBe('ok');
        expect(plan().elements.filter((e) => e.label?.endsWith(' ich'))).toHaveLength(1);
    });

    it('6 · thirty objects after hours offline: other fields merge, same fields are listed', async () => {
        mutate('Add', (draft) => {
            draft.elements.push(...Array.from({ length: 30 }, (_, i) => marker(`m${i}`, `M${i}`) as Element));
        });
        await sync();
        offline();
        for (let i = 0; i < 30; i++) {
            edit(`m${i}`, (e) => {
                e.label = `M${i} ich`;
            });
        }
        await settled();
        await flushNow();
        await reopen();
        await kim(...Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, data: { ...theirs(`m${i}`)!, ...(i % 3 === 0 ? { label: `M${i} Kim` } : { pos: [9, 48] }) } })));
        await sync();
        for (let i = 0; i < 30; i++) {
            const listed = open().find((c) => c.entityId === `m${i}`);
            if (i % 3 === 0) {
                expect(theirs(`m${i}`)?.label).toBe(`M${i} Kim`);
                expect(listed?.clash).toMatchObject({ path: ['label'], mine: `M${i} ich` });
            } else {
                expect(theirs(`m${i}`)).toMatchObject({ label: `M${i} ich`, pos: [9, 48] });
                expect(listed).toBeUndefined();
            }
        }
    });

    it('7 · undo never takes a partner\'s work back and says so', async () => {
        edit('a', (e) => {
            e.label = 'Alpha 2';
            e.notes = 'meins';
        });
        await sync();
        await kimEdits('a', { label: 'Alpha K' });
        await sync();
        expect(useProject.getState().undo()).not.toBeNull();
        expect(mine('a')?.label).toBe('Alpha K');
        expect(mine('a')?.notes).toBeUndefined();
        expect(useUi.getState().toasts.some((x) => /teilweise/.test(x.text))).toBe(true);
        edit('b', (e) => {
            e.label = 'Bravo 2';
        });
        await sync();
        await kimEdits('b', { label: 'Bravo K' });
        await sync();
        expect(useProject.getState().undo()).toBeNull();
        expect(mine('b')?.label).toBe('Bravo K');
        expect(useUi.getState().toasts.some((x) => /nicht rückgängig/.test(x.text))).toBe(true);
    });

    it('8 · two reorderings are combined; the impossible one is listed', async () => {
        const [red, blue, green] = plan().teams.map((team) => team.id);
        const order = (ids: string[]) => mutate('Order', (draft) => {
            draft.teams.sort((x, y) => ids.indexOf(x.id) - ids.indexOf(y.id));
        });
        offline();
        order([blue, red, green]);
        const fourth = createTeam(3, 'Gelb');
        await kim({ collection: 'teams', id: fourth.id, data: fourth }, { collection: 'order', id: 'teams', data: [fourth.id, red, blue, green] });
        await sync();
        const now = row('order', 'teams')!.data as string[];
        expect(now.indexOf(blue)).toBeLessThan(now.indexOf(red));
        expect(plan().teams.map((team) => team.id)).toEqual(now);
        const before = plan().teams.map((team) => team.id);
        const pair = [red, blue, green];
        offline();
        order([...before.filter((id) => !pair.includes(id)), green, blue, red]);
        await kim({ collection: 'order', id: 'teams', data: [...before.filter((id) => !pair.includes(id)), red, green, blue] });
        await sync();
        const listed = open().filter((c) => c.collection === 'order');
        const final = row('order', 'teams')!.data as string[];
        // I put green in front, the partner put blue behind red: both, or mine is in the list.
        expect(listed.length === 1 || (final.indexOf(green) < final.indexOf(red) && final.indexOf(red) < final.indexOf(blue))).toBe(true);
    });

    it('9 · plan name and grid are separate decisions', async () => {
        offline();
        mutate('Name', (draft) => {
            draft.name = 'Plan Nord';
        });
        const meta = server.entities(planId, 0).find((e) => e.collection === 'meta')!;
        const data = meta.data as { settings: object };
        await kim({ collection: 'meta', id: meta.entityId, data: { ...data, settings: { ...data.settings, grid: '100m' } } });
        await sync();
        expect(open()).toEqual([]);
        expect(plan().name).toBe('Plan Nord');
        expect(plan().settings.grid).toBe('100m');
        expect(row('meta', meta.entityId)!.data).toMatchObject({ name: 'Plan Nord', settings: { grid: '100m' } });
        expect(open()).toEqual([]);
    });
});

it('random edits of both sides over many offline rounds: every value of mine is with everyone or in the list', async () => {
    let seed = 7;
    const random = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor((seed / 2147483648) * n);
    };
    let counter = 0;
    for (let round = 0; round < 25; round++) {
        offline();
        const wanted = new Map<string, { id: string; field: 'label' | 'pos' | 'notes'; value: unknown }>();
        for (let i = 0; i < 6; i++) {
            const id = ['a', 'b', 'c'][random(3)];
            const field = (['label', 'pos', 'notes'] as const)[random(3)];
            const value = field === 'pos' ? [8 + ++counter / 10000, 47] : `ich ${++counter}`;
            edit(id, (e) => void Object.assign(e, { [field]: value }));
            wanted.set(`${id}.${field}`, { id, field, value });
            if (random(3) === 0) {
                const other = ['a', 'b', 'c'][random(3)];
                const change = (['label', 'pos', 'notes'] as const)[random(3)];
                await kimEdits(other, { [change]: change === 'pos' ? [9 + ++counter / 10000, 48] : `kim ${++counter}` });
            }
            if (random(6) === 0) {
                await settled();
                await flushNow();
                await reopen();
            }
        }
        await sync();
        for (const { id, field, value } of wanted.values()) {
            const there = JSON.stringify(theirs(id)?.[field]) === JSON.stringify(value);
            const listed = open().some((c) => c.entityId === id && c.clash.path[0] === field && JSON.stringify(c.clash.mine) === JSON.stringify(value));
            expect(there || listed, `round ${round}: ${id}.${field} = ${JSON.stringify(value)}`).toBe(true);
            expect(JSON.stringify(mine(id)?.[field])).toBe(JSON.stringify(theirs(id)?.[field]));
        }
    }
    expect(open().length).toBeGreaterThan(0);
}, 60000);

describe('drags', () => {
    it('10 · a partner moves the object during my drag: mine is listed', async () => {
        const start = mine('a')!;
        await kimEdits('a', { pos: [8.5, 47.5], label: 'Alpha K' });
        await sync();
        commitDrop('Move', [{ start, dragged: { ...start, pos: [8.2, 47.2] } }]);
        await sync();
        expect(theirs('a')).toMatchObject({ pos: [8.5, 47.5], label: 'Alpha K' });
        expect(open().map((c) => c.clash)).toMatchObject([{ path: ['pos'], mine: [8.2, 47.2] }]);
        await until(() => keepDb.conflicts.count().then((n) => n === 1), 'stored');
    });

    it('11 · a partner changes another point of the route during my drag: both stay', async () => {
        const start = plan().elements.find((e) => e.id === 'r') as Route;
        await kim({ id: 'r', data: { ...start, points: [[8, 46.9], ...start.points.slice(1)] } });
        await sync();
        commitDrop('Move', [{ start, dragged: { ...start, points: [...start.points.slice(0, 3), [8.03, 47.9]] } }]);
        await sync();
        expect((row('elements', 'r')!.data as Route).points).toEqual([[8, 46.9], [8.01, 47], [8.02, 47], [8.03, 47.9]]);
        expect(open()).toEqual([]);
    });

    it('a partner deletes the object during my drag: it is listed and can be brought back', async () => {
        const start = mine('a')!;
        await kim({ id: 'a', data: null });
        await sync();
        commitDrop('Move', [{ start, dragged: { ...start, pos: [8.2, 47.2] } }]);
        expect(open()).toHaveLength(1);
        expect(await decide(open()[0].id, 'mine')).toBe('ok');
        await sync();
        expect(theirs('a')?.pos).toEqual([8.2, 47.2]);
    });

    it('an image alignment is one decision', () => {
        const corners = (d: number) => [[8 + d, 47], [8.1 + d, 47], [8.1 + d, 46.9], [8 + d, 46.9]] as [[number, number], [number, number], [number, number], [number, number]];
        const image = { id: 'i', name: 'Karte', asset: 'a'.repeat(64), mime: 'image/png' as const, width: 10, height: 10, corners: corners(0), opacity: 1, visible: true };
        mutate('Add', (draft) => void draft.images.push(image), { remote: true });
        mutate('x', (draft) => void Object.assign(draft.images[0], { corners: corners(0.2), opacity: 0.5 }), { remote: true });
        commitImageDrop('Move', image, { ...image, corners: corners(0.1), fit: { method: 'manual' } });
        expect(plan().images[0]).toMatchObject({ corners: corners(0.2), opacity: 0.5 });
        expect(open()).toHaveLength(1);
    });
});

describe('crashes and reloads', () => {
    it('12 · an edit that reached only the queue comes back into the plan before anything is sent', async () => {
        await flushNow();
        const stored = structuredClone((await db.projects.get(projectId))!.data) as Project;
        offline();
        edit('a', (e) => {
            e.label = 'Alpha offline';
        });
        mutate('Add', (draft) => void draft.elements.push(marker('n', 'Neu')));
        await settled();
        // Killed before the plan was saved: the disk has the old plan and the new queue.
        await reopen(stored);
        expect(mine('a')?.label).toBe('Alpha offline');
        expect(mine('n')?.label).toBe('Neu');
        // The next edit builds on it instead of erasing it.
        edit('a', (e) => {
            e.notes = 'danach';
        });
        await sync();
        expect(theirs('a')).toMatchObject({ label: 'Alpha offline', notes: 'danach' });
        expect(theirs('n')?.label).toBe('Neu');
        expect(ProjectSchema.safeParse(plan()).error?.issues ?? []).toEqual([]);
    });

    it('a normal reload with waiting edits changes nothing about them', async () => {
        offline();
        edit('a', (e) => {
            e.label = 'Alpha offline';
        });
        await settled();
        await flushNow();
        await reopen();
        expect(mine('a')?.label).toBe('Alpha offline');
        await sync();
        expect(theirs('a')?.label).toBe('Alpha offline');
        expect(open()).toEqual([]);
    });

    it('a write whose answer got lost is not a clash with myself', async () => {
        const apply = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementationOnce(async function (this: LoopbackBackend, ...args) {
            await this.apply(...args);
            throw new TypeError('Failed to fetch');
        });
        edit('a', (e) => {
            e.label = 'Alpha 2';
        });
        await until(() => theirs('a')?.label === 'Alpha 2', 'landed');
        edit('a', (e) => {
            e.label = 'Alpha 3';
        });
        apply.mockRestore();
        await sync();
        expect(theirs('a')?.label).toBe('Alpha 3');
        expect(open()).toEqual([]);
    });

    it('when the device cannot store the losing value, the edit stays queued', async () => {
        offline();
        edit('a', (e) => {
            e.pos = [8.1, 47.1];
        });
        await kimEdits('a', { pos: [8.5, 47.5] });
        const broken = vi.spyOn(keepDb.conflicts, 'put').mockRejectedValue(new Error('QuotaExceededError'));
        net(null);
        liveSession()!.retryNow();
        await until(() => broken.mock.calls.length > 0, 'tried');
        await sleep(50);
        expect(useLive.getState().queued).toBe(1);
        expect(mine('a')?.pos).toEqual([8.1, 47.1]);
        broken.mockRestore();
        await sync();
        expect(open()).toHaveLength(1);
    });
});

describe('roles', () => {
    it('13 · demoted with waiting edits: they are set aside, the plan shows the server, a copy has them', async () => {
        setMembers((members) => {
            Object.values(members).forEach((m) => {
                if (m.role === 'owner') {
                    m.role = 'admin';
                }
            });
        });
        await liveSession()!.checkRole();
        offline();
        edit('a', (e) => {
            e.label = 'Alpha offline';
        });
        mutate('Add', (draft) => void draft.elements.push(marker('n', 'Neu')));
        await settled();
        setMembers((members) => {
            Object.entries(members).forEach(([id, m]) => {
                m.role = id === 'kim' ? 'owner' : 'viewer';
            });
        });
        await sync();
        await until(() => useLive.getState().role === 'viewer' && mine('n') === undefined, 'server state');
        expect(useProject.getState().readOnly).toBe('viewer');
        expect(mine('a')?.label).toBe('Alpha');
        expect(theirs('n')).toBeNull();
        const [shelf] = useKept.getState().shelves;
        expect(shelf).toMatchObject({ reason: 'demoted', state: 'open' });
        const copy = await saveShelfAsPlan(shelf);
        expect(copy.id).not.toBe(projectId);
        expect(copy.elements.map((e) => e.label)).toEqual(expect.arrayContaining(['Alpha offline', 'Neu', 'Bravo']));
        // Promoted again: edits count again.
        setMembers((members) => {
            Object.values(members).forEach((m) => {
                m.role = 'admin';
            });
        });
        await liveSession()!.checkRole();
        expect(useProject.getState().readOnly).toBe(false);
        edit('a', (e) => {
            e.label = 'Alpha wieder';
        });
        await sync();
        expect(theirs('a')?.label).toBe('Alpha wieder');
    });

    it.each(['removed', 'ended'] as const)('14 · %s: told so, copy stays, syncing stops', async (reason) => {
        offline();
        edit('a', (e) => {
            e.label = 'Alpha offline';
        });
        await settled();
        if (reason === 'ended') {
            localStorage.removeItem(`as-tac-loopback:plan:${planId}`);
        } else {
            setMembers((members) => {
                Object.keys(members).filter((id) => id !== 'kim').forEach((id) => delete members[id]);
            });
        }
        net(null);
        await liveSession()!.checkRole();
        await until(() => useLive.getState().error === reason, 'told');
        expect(useLive.getState().status).toBe('off');
        expect(liveSession()).toBeNull();
        expect(await db.liveLinks.count()).toBe(0);
        expect(mine('a')?.label).toBe('Alpha offline');
        await openKept(projectId);
        expect(useKept.getState().shelves).toMatchObject([{ reason, rows: [{ entityId: 'a' }] }]);
    });

    it('a viewer copy changed by code follows the server again', async () => {
        mutate('Code', (draft) => void draft.elements.push(marker('x', 'Nur hier')), { remote: true });
        await db.liveLinks.update(projectId, { role: 'viewer' });
        setMembers((members) => {
            Object.entries(members).forEach(([id, m]) => {
                m.role = id === 'kim' ? 'owner' : 'viewer';
            });
        });
        await flushNow();
        await reopen();
        await requestFullResync(projectId);
        await until(() => mine('x') === undefined, 'removed');
        expect(mine('a')?.label).toBe('Alpha');
        await until(async () => (await db.kv.get(`live:resync:${projectId}`)) === undefined, 'done');
    });
});

describe('a server that takes nothing', () => {
    it.each([
        [{ status: 402, message: 'x' }, 'quota'], [{ status: 429, message: 'x' }, 'busy'], [{ status: 540, message: 'x' }, 'paused'],
        [{ code: '25006', message: 'cannot execute' }, 'quota'], [{ code: '53100', message: 'disk full limit' }, 'quota'],
    ] as const)('keeps edits through %o', async (error, trouble) => {
        net({ error });
        edit('a', (e) => {
            e.label = 'wartet';
        });
        await until(() => useLive.getState().trouble === trouble, 'message');
        const pushes = vi.spyOn(LoopbackBackend.prototype, 'apply');
        edit('b', (e) => {
            e.label = 'wartet auch';
        });
        await sleep(600);
        expect(pushes).not.toHaveBeenCalled();
        pushes.mockRestore();
        expect(useLive.getState().queued).toBe(2);
        expect(useKept.getState().shelves).toEqual([]);
        await sync();
        expect(useLive.getState().trouble).toBeNull();
        expect(theirs('a')?.label).toBe('wartet');
        expect(theirs('b')?.label).toBe('wartet auch');
    });

    it('sets a refused change aside instead of dropping it, and sends the others', async () => {
        const real = LoopbackBackend.prototype.apply;
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, id, user, ops, client) {
            if (ops.some((op) => op.entityId === 'a')) {
                throw Object.assign(new Error('AT001'), { code: 'AT001' });
            }
            return real.call(this, id, user, ops, client);
        });
        mutate('Both', (draft) => {
            draft.elements[0].label = 'zu gross';
            draft.elements[1].label = 'passt';
        });
        await until(() => useLive.getState().queued === 0, 'queue empty');
        spy.mockRestore();
        expect(theirs('b')?.label).toBe('passt');
        expect(useKept.getState().shelves).toMatchObject([{ reason: 'rejected', rows: [{ entityId: 'a' }] }]);
    });

    it('a full plan holds what grows it and lets the rest through', async () => {
        const real = LoopbackBackend.prototype.apply;
        let full = true;
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, id, user, ops, client) {
            if (full && ops.some((op) => op.entityId === 'n')) {
                throw Object.assign(new Error('AT002'), { code: 'AT002' });
            }
            return real.call(this, id, user, ops, client);
        });
        mutate('Both', (draft) => {
            draft.elements.push(marker('n', 'Neu'));
            draft.elements[1].label = 'passt';
        });
        await until(() => theirs('b')?.label === 'passt', 'other edit out');
        expect(useLive.getState()).toMatchObject({ trouble: 'planFull' });
        expect(useLive.getState().queued).toBeGreaterThan(0);
        full = false;
        mutate('Delete', (draft) => {
            draft.elements = draft.elements.filter((e) => e.id !== 'c');
        });
        await until(() => theirs('n')?.label === 'Neu', 'held edit goes after room was made');
        spy.mockRestore();
    });
});

it('keeps pictures named by set-aside changes', async () => {
    const hash = 'b'.repeat(64);
    await keepDb.shelves.put({ id: 's', projectId, planName: 'x', reason: 'unlinked', state: 'open', createdAt: '', rows: [{ id: '1', projectId, collection: 'images', entityId: 'i', data: { asset: hash }, prev: null, base: 0, order: 1, clientId: 'c', createdAt: '' }] as never });
    expect(await keptAssetRefs()).toEqual([hash]);
});

it('tells others what I am working on, throttled, and forgets nobody else\'s hint', async () => {
    const transport = liveSession()!.transport;
    const said = vi.spyOn(transport, 'announceEditing').mockImplementation(() => undefined);
    useUi.setState({ selection: ['a'] });
    await sleep(400);
    expect(said).not.toHaveBeenCalled();
    useLive.setState({ presence: [...useLive.getState().presence, { clientId: 'kim-device', name: 'Kim', role: 'admin', color: '#000000' }] });
    useUi.setState({ selection: ['b'] });
    useUi.setState({ selection: ['a', 'b'] });
    await sleep(400);
    expect(said).toHaveBeenCalledTimes(1);
    expect(said.mock.calls[0][0].ids).toEqual(['a', 'b']);
});

/** Cases an independent review reproduced: each lost or reverted an edit without an entry. */
describe('review: lost replies, crashes, order of arrival', () => {
    const real = LoopbackBackend.prototype.apply;
    afterEach(() => void vi.restoreAllMocks());
    const rename = (id: string, label: string) => edit(id, (e) => void (e.label = label));
    const remove = (id: string) => mutate('Delete', (draft) => {
        draft.elements = draft.elements.filter((e) => e.id !== id);
    });
    const layer = (id: string, name = id) => ({ id, name, visible: true, opacity: 1, locked: false });
    /** My next push lands on the server, its reply gets lost; then the network is gone. */
    async function lose(act: () => void) {
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementationOnce(async function (this: LoopbackBackend, ...args) {
            await real.apply(this, args);
            offline();
            throw new TypeError('Failed to fetch');
        });
        act();
        await until(() => spy.mock.results.length > 0 && useLive.getState().status === 'offline', 'reply lost');
        spy.mockRestore();
    }
    const both = (id: string) => ({ mine: mine(id) ?? null, theirs: theirs(id) });
    const everywhere = (id: string, value: Partial<Marker>) => expect(both(id)).toMatchObject({ mine: value, theirs: value });
    const disk = async () => ({
        project: structuredClone((await db.projects.get(projectId))!), link: (await db.liveLinks.get(projectId))!, kv: await db.kv.toArray(), outbox: structuredClone(await db.liveOutbox.toArray()),
    });
    /** The app was killed when the disk looked like this. */
    async function crashedAt(state: Awaited<ReturnType<typeof disk>>) {
        await disconnectLive();
        await db.projects.put(state.project);
        await db.liveLinks.put(state.link);
        await db.kv.clear();
        await db.kv.bulkPut(state.kv);
        await db.liveOutbox.clear();
        await db.liveOutbox.bulkPut(state.outbox);
        useKept.setState({ projectId: null, conflicts: [], shelves: [] });
        useProject.getState().load(structuredClone(state.project.data as Project));
        await connectLive(projectId);
    }

    it.each(['edit', 'undo'] as const)('R1 · a change that landed unseen and was taken back (%s) is taken back for everyone', async (how) => {
        await lose(() => rename('a', 'WRONG'));
        if (how === 'edit') {
            rename('a', 'Alpha');
        } else {
            useProject.getState().undo();
        }
        await sync();
        everywhere('a', { label: 'Alpha' });
        expect(open()).toEqual([]);
    });

    it('R1 · the same when a partner changed another field on top of it', async () => {
        await lose(() => rename('a', 'WRONG'));
        await kimEdits('a', { pos: [8.5, 47.5] });
        useProject.getState().undo();
        await sync();
        everywhere('a', { label: 'Alpha', pos: [8.5, 47.5] });
        expect(open()).toEqual([]);
    });

    it('R1 · a deletion that landed unseen and was undone: the object is back for everyone', async () => {
        await lose(() => remove('a'));
        useProject.getState().undo();
        await sync();
        everywhere('a', { label: 'Alpha' });
        expect(open()).toEqual([]);
    });

    it('R1 · an order that landed unseen and was taken back, with a partner\'s object placed meanwhile', async () => {
        const ids = plan().teams.map((team) => team.id);
        const sort = (list: string[]) => mutate('Order', (draft) => void draft.teams.sort((x, y) => list.indexOf(x.id) - list.indexOf(y.id)));
        await lose(() => sort([ids[2], ids[0], ids[1]]));
        const fourth = createTeam(3, 'Gelb');
        await kim({ collection: 'teams', id: fourth.id, data: fourth }, { collection: 'order', id: 'teams', data: [fourth.id, ids[2], ids[0], ids[1]] });
        sort(ids);
        await sync();
        expect(plan().teams.map((team) => team.id).filter((id) => ids.includes(id))).toEqual(ids);
        expect(row('order', 'teams')!.data).toEqual(plan().teams.map((team) => team.id));
    });

    it('R2 · killed before the reply: what was sent is on disk before it leaves', async () => {
        let killed: Awaited<ReturnType<typeof disk>> | null = null;
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementationOnce(async function (this: LoopbackBackend, ...args) {
            await flushNow();
            await real.apply(this, args);
            killed = await disk();
            offline();
            throw new TypeError('Failed to fetch');
        });
        rename('a', 'WRONG');
        await until(() => killed !== null, 'killed');
        spy.mockRestore();
        await crashedAt(killed!);
        rename('a', 'Alpha');
        await sync();
        everywhere('a', { label: 'Alpha' });
        expect(open()).toEqual([]);
    });

    it('R2 · edits made while a push is under way go out after it, in order, and leave nothing behind', async () => {
        const seen: string[] = [];
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, ...args) {
            seen.push(...args[2].map((op) => (op.data as Marker).label!));
            if (seen.length === 1) {
                rename('a', 'zwei');
            }
            return real.apply(this, args);
        });
        rename('a', 'eins');
        await until(() => seen.length === 2 && useLive.getState().queued === 0, 'both sent');
        spy.mockRestore();
        expect(seen).toEqual(['eins', 'zwei']);
        await until(async () => await db.liveOutbox.count() === 0, 'queue empty on disk');
        everywhere('a', { label: 'zwei' });
        expect(open()).toEqual([]);
    });

    /** Runs `act` once, after the whole server state was read and before it is applied. */
    function duringRestore(act: () => Promise<void>) {
        const { transport } = liveSession()!;
        const pull = transport.pull.bind(transport);
        let done = false;
        transport.pull = async (...args) => {
            const page = await pull(...args);
            if (args[0] === 0 && !done) {
                done = true;
                await act();
            }
            return page;
        };
        return () => done;
    }
    const arrive = (id: string) => (liveSession() as unknown as { onRemote: (entity: unknown) => void }).onRemote(row('elements', id));
    const restored = () => until(async () => await db.kv.get(`live:resync:${projectId}`) === undefined, 'restored');

    it('R4 · a newer change that arrives while the server state is restored stays', async () => {
        const read = duringRestore(async () => {
            await kimEdits('a', { label: 'NEWEST' });
            arrive('a');
        });
        await requestFullResync(projectId);
        await until(read, 'read');
        await restored();
        await liveSession()!.catchUp();
        everywhere('a', { label: 'NEWEST' });
        await reopen();
        await sync();
        everywhere('a', { label: 'NEWEST' });
    });

    it('R4 · an object that arrives while a viewer restores is not removed as unknown', async () => {
        await db.liveLinks.update(projectId, { role: 'viewer' });
        setMembers((members) => Object.entries(members).forEach(([id, m]) => void (m.role = id === 'kim' ? 'owner' : 'viewer')));
        await reopen();
        const read = duringRestore(async () => {
            await kim({ id: 'k', data: marker('k', 'Kim neu') });
            arrive('k');
        });
        await requestFullResync(projectId);
        await until(read, 'read');
        await restored();
        await liveSession()!.catchUp();
        everywhere('k', { label: 'Kim neu' });
    });

    it('R4 · versions that really went back on the server are taken over', async () => {
        await kimEdits('a', { label: 'v2' });
        await kimEdits('a', { label: 'v3' });
        await sync();
        const key = `as-tac-loopback:plan:${planId}`;
        const state = JSON.parse(localStorage.getItem(key)!);
        Object.assign(state.entities['elements:a'], { version: 1, data: { ...state.entities['elements:a'].data, label: 'Sicherung' } });
        localStorage.setItem(key, JSON.stringify(state));
        await requestFullResync(projectId);
        await restored();
        everywhere('a', { label: 'Sicherung' });
        rename('a', 'danach');
        await sync();
        everywhere('a', { label: 'danach' });
        expect(open()).toEqual([]);
    });

    it('R5 · killed between the merge and the plan\'s save: the partner\'s part stays', async () => {
        offline();
        rename('a', 'Mine');
        await sleep(5);
        rename('b', 'B2');
        await flushNow();
        await settled();
        const before = (await disk()).project;
        await kimEdits('a', { pos: [8.5, 47.5] });
        let pushes = 0;
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, ...args) {
            if (args[1] !== 'kim' && ++pushes > 1) {
                offline();
                throw new TypeError('Failed to fetch');
            }
            return real.apply(this, args);
        });
        net(null);
        liveSession()!.retryNow();
        await until(() => pushes > 1, 'merged, resend failed');
        await settled();
        spy.mockRestore();
        await crashedAt({ ...await disk(), project: before });
        expect(mine('a')).toMatchObject({ label: 'Mine', pos: [8.5, 47.5] });
        await sync();
        everywhere('a', { label: 'Mine', pos: [8.5, 47.5] });
        rename('a', 'Mine 2');
        await sync();
        everywhere('a', { label: 'Mine 2', pos: [8.5, 47.5] });
        expect(open()).toEqual([]);
    });

    it('R13 · the clock was set back before the edit and the app killed before the plan\'s save: the edit stays', async () => {
        await flushNow();
        const ahead = structuredClone((await db.projects.get(projectId))!.data as Project);
        ahead.updatedAt = new Date(Date.now() + 600_000).toISOString();
        await reopen(ahead);
        await sync();
        offline();
        const before = { ...(await disk()).project, data: ahead };
        rename('a', 'Queued');
        await settled();
        await crashedAt({ ...await disk(), project: before });
        expect(mine('a')?.label).toBe('Queued');
        edit('a', (e) => void (e.notes = 'n'));
        await sync();
        everywhere('a', { label: 'Queued', notes: 'n' });
    });

    it.each(['elements', 'drawings'] as const)('R3 · %s that arrive before their layer go there once it is here, also after a reload', async (collection) => {
        const item = collection === 'elements' ? marker('x', 'X') : { id: 'x', layerId: LAYER, points: [[8, 47], [8.01, 47]] as [number, number][], color: '#e8402a', width: 3, opacity: 1 };
        const local = () => (plan()[collection] as { id: string; layerId?: string }[]).find((e) => e.id === 'x');
        await kim({ collection, id: 'x', data: { ...item, layerId: 'L2' } });
        await liveSession()!.catchUp();
        expect(local()?.layerId).toBe(LAYER);
        await flushNow();
        await reopen();
        expect(local()?.layerId).toBe(LAYER);
        // Touched before the layer is here: the stand-in never reaches the server.
        mutate('Edit', (draft) => {
            const found = (draft[collection] as { id: string }[]).find((e) => e.id === 'x')!;
            Object.assign(found, collection === 'elements' ? { label: 'X2' } : { width: 5 });
        });
        await sync();
        expect(row(collection, 'x')!.data).toMatchObject({ layerId: 'L2', ...(collection === 'elements' ? { label: 'X2' } : { width: 5 }) });
        await kim({ collection: 'layers', id: 'L2', data: layer('L2') });
        await sync();
        expect(local()).toMatchObject({ layerId: 'L2', ...(collection === 'elements' ? { label: 'X2' } : { width: 5 }) });
        await flushNow();
        await reopen();
        await sync();
        expect(local()?.layerId).toBe('L2');
        expect(row(collection, 'x')!.data).toMatchObject({ layerId: 'L2' });
    });

    it('R3 · a layer edited after its object was placed (catch-up by sequence)', async () => {
        offline();
        await kim({ collection: 'layers', id: 'L2', data: layer('L2') });
        await kim({ id: 'x', data: { ...marker('x', 'X'), layerId: 'L2' } });
        await kim({ collection: 'layers', id: 'L2', data: layer('L2', 'neu') });
        await sync();
        everywhere('x', { layerId: 'L2' });
        // Moved on purpose afterwards: that counts.
        edit('x', (e) => void (e.layerId = LAYER));
        await sync();
        everywhere('x', { layerId: LAYER });
    });

    it('R7 · created, reply lost, deleted by the partner: listed, not created again', async () => {
        await lose(() => mutate('Add', (draft) => void draft.elements.push(marker('n', 'Neu'))));
        await kim({ id: 'n', data: null });
        await sync();
        expect(both('n')).toEqual({ mine: null, theirs: null });
        expect(open().map((c) => [c.entityId, c.clash.path, (c.clash.mine as Marker).label])).toEqual([['n', [], 'Neu']]);
        expect(await decide(open()[0].id, 'mine')).toBe('ok');
        await sync();
        everywhere('n', { label: 'Neu' });
    });

    it('R8 · a full server still gets the deletions that make room, at once and later', async () => {
        let full = true;
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, ...args) {
            if (full && args[1] !== 'kim' && args[2].some((op) => op.data !== null)) {
                throw Object.assign(new Error('AT003 server full'), { code: 'AT003' });
            }
            return real.apply(this, args);
        });
        mutate('Both', (draft) => {
            draft.elements = draft.elements.filter((e) => e.id !== 'b');
            draft.elements.push(marker('big', 'Big'));
        });
        await until(() => theirs('b') === null, 'deleted');
        await until(() => useLive.getState().trouble === 'quota', 'said');
        expect(useLive.getState().queued).toBe(1);
        remove('c');
        await until(() => theirs('c') === null, 'deleted later, without waiting');
        await until(() => useLive.getState().queued === 1, 'the other waits');
        const { length } = spy.mock.calls;
        await sleep(700);
        expect(spy.mock.calls.length).toBeLessThanOrEqual(length + 1);
        full = false;
        await sync();
        spy.mockRestore();
        everywhere('big', { label: 'Big' });
    });

    it('R8 · created and deleted before it was ever accepted: nothing is sent, other deletions are not held back', async () => {
        const sent: string[] = [];
        let full = false;
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, ...args) {
            if (args[1] !== 'kim') {
                sent.push(...args[2].map((op) => `${op.entityId}:${op.data === null ? 'weg' : 'da'}`));
                // As the server does it: a deletion of something unknown adds a row, too.
                if (full && args[2].some((op) => op.data !== null || op.base === 0)) {
                    throw Object.assign(new Error('AT003 server full'), { code: 'AT003' });
                }
            }
            return real.apply(this, args);
        });
        offline();
        mutate('Add', (draft) => void draft.elements.push(marker('n', 'Neu')));
        remove('n');
        expect(useLive.getState().queued).toBe(0);
        await until(async () => await db.liveOutbox.count() === 0, 'nothing on disk');
        await sync();
        expect(sent).toEqual([]);
        // Refused once (so it certainly never landed), then deleted together with a known object.
        full = true;
        mutate('Add', (draft) => void draft.elements.push(marker('m', 'Neu')));
        await until(() => useLive.getState().trouble === 'quota', 'refused');
        mutate('Delete', (draft) => {
            draft.elements = draft.elements.filter((e) => e.id !== 'm' && e.id !== 'b');
        });
        await until(() => theirs('b') === null, 'room made');
        await until(() => useLive.getState().queued === 0, 'queue empty');
        expect(sent).toEqual(['m:da', 'b:weg']);
        spy.mockRestore();
    });

    it('R8 · a deletion of something that landed without an answer is still sent', async () => {
        await lose(() => mutate('Add', (draft) => void draft.elements.push(marker('n', 'Neu'))));
        remove('n');
        await sync();
        expect(both('n')).toEqual({ mine: null, theirs: null });
        expect(open()).toEqual([]);
    });

    it('R9 · «use mine» on a whole object keeps what was done to it since, and can be taken back', async () => {
        offline();
        rename('b', 'Mine');
        const old = theirs('b')!;
        await kim({ id: 'b', data: null });
        await sync();
        await kim({ id: 'b', data: { ...old, pos: [9, 48], notes: 'Kim später' } });
        await sync();
        const { id } = open()[0];
        expect(await decide(id, 'mine')).toBe('ok');
        await sync();
        everywhere('b', { label: 'Mine', pos: [9, 48], notes: 'Kim später' });
        expect(await revert(id)).toBe('ok');
        await sync();
        everywhere('b', { label: 'Bravo', pos: [9, 48], notes: 'Kim später' });
    });

    it('R11 · killed right after a clash was settled: the partner\'s value is here after the restart', async () => {
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, ...args) {
            if (args[1] !== 'kim') {
                throw new TypeError('Failed to fetch');
            }
            return real.apply(this, args);
        });
        edit('a', (e) => void (e.pos = [8.1, 47.1]));
        await kimEdits('a', { pos: [8.5, 47.5] });
        await liveSession()!.catchUp();
        await sleep(1000);
        await flushNow();
        spy.mockRestore();
        liveSession()!.retryNow();
        await until(async () => useLive.getState().queued === 0 && await db.liveOutbox.count() === 0, 'settled');
        await crashedAt(await disk());
        await sync();
        everywhere('a', { pos: [8.5, 47.5] });
        expect(open()).toHaveLength(1);
    });

    it('R12 · my change is refused for good while a partner\'s change of the same object arrives', async () => {
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, ...args) {
            if (args[1] !== 'kim' && JSON.stringify(args[2]).includes('HUGE')) {
                await kimEdits('a', { pos: [9, 48] });
                arrive('a');
                throw Object.assign(new Error('AT001 limit'), { code: 'AT001' });
            }
            return real.apply(this, args);
        });
        edit('a', (e) => void (e.notes = 'HUGE'));
        await until(() => useKept.getState().shelves.length === 1, 'set aside');
        spy.mockRestore();
        await sync();
        expect(mine('a')?.pos).toEqual([9, 48]);
        edit('a', (e) => void (e.notes = 'klein'));
        await sync();
        everywhere('a', { pos: [9, 48], notes: 'klein' });
        expect(open()).toEqual([]);
    });

    it.each(['theirs first', 'mine first'] as const)('R14 · both add the last allowed layer (%s): mine is set aside and leaves the plan, theirs is here', async (order) => {
        mutate('Layers', (draft) => void draft.layers.push(...Array.from({ length: 62 }, (_, i) => layer(`y${i}`))));
        await sync();
        offline();
        mutate('Layer', (draft) => void draft.layers.push(layer('mine')));
        await kim({ collection: 'layers', id: 'kims', data: layer('kims') }, { id: 'x', data: { ...marker('x', 'X'), layerId: 'kims' } });
        await settled();
        if (order === 'mine first') {
            // The refusal comes before the partner's layer is known here.
            const { transport } = liveSession()!;
            const pull = transport.pull.bind(transport);
            transport.pull = async (...args) => (useLive.getState().queued > 0 ? [] : pull(...args));
        }
        await sync();
        await until(() => plan().layers.some((l) => l.id === 'kims'), 'theirs arrived');
        expect(plan().layers).toHaveLength(64);
        expect(plan().layers.some((l) => l.id === 'mine')).toBe(false);
        expect(useKept.getState().shelves).toMatchObject([{ reason: 'rejected', rows: [{ entityId: 'mine' }] }]);
        everywhere('x', { layerId: 'kims' });
        expect(ProjectSchema.safeParse(plan()).success).toBe(true);
        expect(projectFromEntities(server.entities(planId, 0), { name: 'x', areaId: null }).layers).toHaveLength(64);
        // No copy that could not be opened: the change stays in the list until there is room.
        await expect(saveShelfAsPlan(useKept.getState().shelves[0])).rejects.toThrow();
        // Swapping one for another in one call and editing at the limit still work.
        mutate('Swap', (draft) => {
            draft.layers = draft.layers.filter((l) => l.id !== 'y0');
            draft.layers.push(layer('neu'));
            draft.layers[1].name = 'umbenannt';
        });
        await sync();
        expect(row('layers', 'neu')?.data).toMatchObject({ id: 'neu' });
        expect(useKept.getState().shelves).toHaveLength(1);
        await flushNow();
        await reopen();
        expect(plan().layers).toHaveLength(64);
    });

    it('a picture removed on the server and brought back by undo is uploaded again', async () => {
        const hash = 'b'.repeat(64);
        await db.assets.put({ hash, blob: new Blob(['x'], { type: 'image/png' }), mime: 'image/png', size: 1, createdAt: new Date().toISOString() } as never);
        const stored = new Set<string>();
        const { transport } = liveSession()!;
        transport.hasAsset = async (name) => stored.has(name);
        transport.uploadAsset = async (name) => void stored.add(name);
        const image = { id: 'i', name: 'Karte', asset: hash, mime: 'image/png' as const, width: 10, height: 10, corners: [[8, 47], [8.1, 47], [8.1, 46.9], [8, 46.9]] as [[number, number], [number, number], [number, number], [number, number]], opacity: 1, visible: true };
        mutate('Add', (draft) => void draft.images.push(image));
        await until(() => stored.has(hash), 'uploaded');
        await sync();
        mutate('Delete', (draft) => void (draft.images = []));
        await sync();
        stored.clear();
        useProject.getState().undo();
        await sync();
        await until(() => stored.has(hash), 'uploaded again');
    });

    /* ---- second round ---- */

    /** Every push of mine goes through `fn`; the partner's go straight to the server. */
    const pushes = (fn: (self: LoopbackBackend, args: Parameters<typeof real>) => ReturnType<typeof real>) => vi.spyOn(LoopbackBackend.prototype, 'apply')
        .mockImplementation(function (this: LoopbackBackend, ...args) {
            return args[1] === 'kim' ? real.apply(this, args) : fn(this, args);
        });
    /** My next push never reaches the server; then the network is gone. */
    async function neverArrives(act: () => void) {
        let tried = false;
        const spy = pushes(async () => {
            tried = true;
            offline();
            throw new TypeError('Failed to fetch');
        });
        act();
        await until(() => tried && useLive.getState().status === 'offline', 'push failed');
        spy.mockRestore();
    }
    const stranger = (id = 'x', layerId = 'L2') => kim({ id, data: { ...marker(id, id.toUpperCase()), layerId } });
    const kimLayer = (id: string, there = true) => kim({ collection: 'layers', id, data: there ? layer(id) : null });
    const setHidden = (visible: boolean) => mutate('Layer', (draft) => void (draft.layers[0].visible = visible));
    const kimHides = () => kim({ collection: 'layers', id: LAYER, data: { ...(row('layers', LAYER)!.data as object), visible: false } });
    const visible = () => [plan().layers[0].visible, (row('layers', LAYER)!.data as { visible: boolean }).visible];

    it('S1 · landed unseen, the partner went on from it, I take mine back: listed (text and position)', async () => {
        await lose(() => rename('a', 'WRONG'));
        await kimEdits('a', { label: 'Kilo' });
        rename('a', 'Alpha');
        await sync();
        everywhere('a', { label: 'Kilo' });
        expect(open().map((c) => c.clash)).toMatchObject([{ path: ['label'], base: 'WRONG', mine: 'Alpha', theirs: 'Kilo' }]);
        await lose(() => edit('b', (e) => void (e.pos = [8.9, 47.9])));
        await kimEdits('b', { pos: [8.2, 47.2] });
        useProject.getState().undo();
        await sync();
        everywhere('b', { pos: [8.2, 47.2] });
        expect(open().find((c) => c.entityId === 'b')?.clash).toMatchObject({ path: ['pos'], mine: [8, 47], theirs: [8.2, 47.2] });
    });

    it('S1 · control: it never landed, so the partner\'s value applies without an entry', async () => {
        await neverArrives(() => rename('a', 'WRONG'));
        await kimEdits('a', { label: 'Kilo' });
        rename('a', 'Alpha');
        await sync();
        everywhere('a', { label: 'Kilo' });
        expect(open()).toEqual([]);
    });

    it('S2 · it never landed and the partner sets the same value: not mistaken for mine', async () => {
        await neverArrives(() => setHidden(false));
        setHidden(true);
        await kimHides();
        await sync();
        expect(visible()).toEqual([false, false]);
    });

    it('S2 · the same when the partner went on after that and this device saw it happen', async () => {
        await neverArrives(() => setHidden(false));
        setHidden(true);
        await kimHides();
        (liveSession() as unknown as { onRemote: (entity: unknown) => void }).onRemote(row('layers', LAYER));
        await kim({ collection: 'layers', id: LAYER, data: { ...(row('layers', LAYER)!.data as object), name: 'Kim' } });
        await sync();
        expect(visible()).toEqual([false, false]);
    });

    it.each([1, 2, 3])('S2 · sent from three sessions, landed in number %i: still recognised as mine', async (landing) => {
        for (const session of [1, 2, 3]) {
            let tried = false;
            const spy = pushes(async (self, args) => {
                if (session === landing && !tried) {
                    await real.apply(self, args);
                }
                tried = true;
                offline();
                throw new TypeError('Failed to fetch');
            });
            net(null);
            if (session === 1) {
                setHidden(false);
            } else {
                liveSession()!.retryNow();
            }
            await until(() => tried, 'tried');
            spy.mockRestore();
            await settled();
            await flushNow();
            if (session < 3) {
                await reopen();
            }
        }
        await reopen();
        setHidden(true);
        await sync();
        expect(visible()).toEqual([true, true]);
        expect(open()).toEqual([]);
    });

    it('S3 · a partner removes the layer under my object and brings it back: the object returns to it', async () => {
        await kimLayer('L2');
        await sync();
        mutate('Add', (draft) => void draft.elements.push({ ...marker('x', 'X'), layerId: 'L2' }));
        await sync();
        await kimLayer('L2', false);
        await sync();
        expect(mine('x')?.layerId).toBe(LAYER);
        rename('x', 'X2');
        await sync();
        expect(theirs('x')).toMatchObject({ label: 'X2', layerId: 'L2' });
        await flushNow();
        await reopen();
        await kimLayer('L2');
        await sync();
        everywhere('x', { label: 'X2', layerId: 'L2' });
    });

    it('S3 · deleted on the stand-in, the layer arrives, undo: it is back on its own layer', async () => {
        await stranger();
        await sync();
        remove('x');
        await sync();
        await kimLayer('L2');
        await sync();
        useProject.getState().undo();
        await sync();
        everywhere('x', { layerId: 'L2' });
    });

    it('S3 · the stand-in is removed before the layer arrives, by the partner or by me', async () => {
        await kimLayer('L3');
        await kimLayer('L4');
        await stranger();
        await sync();
        await kimLayer(LAYER, false);
        await sync();
        const { layerId } = mine('x')!;
        expect(['L3', 'L4']).toContain(layerId);
        rename('x', 'X2');
        // As the layers panel does it: what lies on the layer moves to another one.
        mutate('Delete', (draft) => {
            draft.layers = draft.layers.filter((l) => l.id !== layerId);
            draft.elements.filter((e) => e.layerId === layerId).forEach((e) => void (e.layerId = draft.layers[0].id));
        });
        await sync();
        expect(theirs('x')).toMatchObject({ label: 'X2', layerId: 'L2' });
        await kimLayer('L2');
        await sync();
        everywhere('x', { label: 'X2', layerId: 'L2' });
    });

    it('S3 · moved away from the stand-in on purpose counts, undoing that returns to the own layer', async () => {
        await kimLayer('L3');
        await stranger();
        await sync();
        edit('x', (e) => void (e.layerId = 'L3'));
        await sync();
        everywhere('x', { layerId: 'L3' });
        useProject.getState().undo();
        await sync();
        expect([mine('x')?.layerId, theirs('x')?.layerId]).toEqual([LAYER, 'L2']);
        await kimLayer('L2');
        await sync();
        everywhere('x', { layerId: 'L2' });
        edit('x', (e) => void (e.layerId = LAYER));
        await sync();
        everywhere('x', { layerId: LAYER });
    });

    it('S3 · «use mine» for an object whose layer is missing, and taking that back', async () => {
        await stranger();
        await sync();
        offline();
        rename('x', 'Mine');
        await kim({ id: 'x', data: null });
        await sync();
        const { id } = open()[0];
        expect(await decide(id, 'mine')).toBe('ok');
        await sync();
        expect([mine('x')?.layerId, theirs('x')?.layerId]).toEqual([LAYER, 'L2']);
        expect(await revert(id)).toBe('ok');
        expect(await decide(id, 'mine')).toBe('ok');
        await kimLayer('L2');
        await sync();
        everywhere('x', { label: 'Mine', layerId: 'L2' });
    });

    it('S3 · a partner moves an object to a layer that is not here, from the very layer it is then shown on', async () => {
        await kimEdits('a', { layerId: 'L2' });
        await sync();
        rename('a', 'A2');
        await sync();
        expect([mine('a')?.layerId, theirs('a')?.layerId]).toEqual([LAYER, 'L2']);
        await kimLayer('L2');
        await sync();
        everywhere('a', { label: 'A2', layerId: 'L2' });
    });

    it('S3 · a device that joined while the layer was missing', async () => {
        await stranger();
        await sync();
        const code = await server.open(planId).createInvite('viewer');
        await unlinkLive(projectId);
        const { project } = await joinLive(code, 'loopback');
        projectId = project.id;
        useProject.getState().load(structuredClone(project));
        await connectLive(projectId);
        expect(mine('x')?.layerId).toBe(LAYER);
        rename('x', 'X2');
        await sync();
        expect(theirs('x')).toMatchObject({ label: 'X2', layerId: 'L2' });
        await kimLayer('L2');
        await sync();
        everywhere('x', { label: 'X2', layerId: 'L2' });
    });

    it('S3 · my new object on my refused 65th layer: the same everywhere, also after a reload', async () => {
        mutate('Layers', (draft) => void draft.layers.push(...Array.from({ length: 62 }, (_, i) => layer(`y${i}`))));
        await sync();
        offline();
        mutate('Layer', (draft) => {
            draft.layers.push(layer('mine'));
            draft.elements.push({ ...marker('z', 'Z'), layerId: 'mine' });
        });
        await kimLayer('kims');
        await sync();
        await until(() => plan().layers.some((l) => l.id === 'kims'), 'theirs arrived');
        rename('z', 'Z2');
        await sync();
        await flushNow();
        await reopen();
        await sync();
        expect([mine('z')?.layerId, theirs('z')?.layerId, theirs('z')?.label]).toEqual([LAYER, 'mine', 'Z2']);
        expect(ProjectSchema.safeParse(plan()).success).toBe(true);
    });

    it('S4 · a waiting deletion next to a large edit on a full server does not make requests spin', async () => {
        let count = 0;
        pushes(async (self, args) => {
            count += 1;
            if (args[2].some((op) => !row('elements', op.entityId))) {
                throw Object.assign(new Error('AT002 plan full'), { code: 'AT002' });
            }
            if (JSON.stringify(args[2]).length > 2500) {
                throw Object.assign(new Error('AT003 server full'), { code: 'AT003' });
            }
            return real.apply(self, args);
        });
        const lost = vi.spyOn(liveSession()!.transport, 'push').mockRejectedValueOnce(new TypeError('Failed to fetch'));
        mutate('Add', (draft) => void draft.elements.push(marker('t', 'T')));
        await until(() => lost.mock.calls.length > 0, 'lost');
        await sleep(20);
        remove('t');
        liveSession()!.retryNow();
        await sleep(500);
        edit('b', (e) => void (e.notes = 'x'.repeat(3000)));
        await sleep(500);
        const before = count;
        await sleep(1000);
        expect(count - before).toBeLessThanOrEqual(1);
    });

    it('S4 · whatever the server answers, rounds without progress are spaced', async () => {
        let count = 0;
        const { transport } = liveSession()!;
        const spy = vi.spyOn(transport, 'push').mockImplementation(async (ops) => {
            count += 1;
            // Never satisfied: always a newer version with another value.
            return { applied: [], conflicts: ops.map((op) => ({ collection: op.collection, entityId: op.entityId, version: op.base + 1, data: { ...marker('a', 'Alpha'), notes: `n${count}` }, by: null })) };
        });
        rename('a', 'neu');
        await sleep(2500);
        expect(count).toBeGreaterThan(5);
        expect(count).toBeLessThan(20);
        spy.mockRestore();
        await sync();
    });

    it('S5 · «use mine» where both together break a limit: only what does not fit is left out, and said', async () => {
        const files = (p: string) => Array.from({ length: 30 }, (_, i) => ({ id: `${p}${i}`, name: `${p}${i}.png`, asset: String(i).padStart(64, p), mime: 'image/png' as const, addedAt: '2026-01-01T00:00:00.000Z' }));
        offline();
        edit('b', (e) => void Object.assign(e, { attachments: files('a'), label: 'Mine' }));
        const old = theirs('b')!;
        await kim({ id: 'b', data: null });
        await sync();
        const kims = { ...old, pos: [9, 48] as [number, number], notes: 'Kim später', attachments: files('b') };
        await kim({ id: 'b', data: kims });
        await sync();
        const { id } = open()[0];
        expect(await decide(id, 'mine')).toBe('partly');
        await sync();
        expect(theirs('b')).toEqual({ ...kims, label: 'Mine' });
        expect(await revert(id)).toBe('ok');
        await sync();
        expect(theirs('b')).toEqual(kims);
        // My value is still in the list.
        expect((open()[0].clash.mine as { attachments: unknown[] }).attachments).toHaveLength(30);
    });

    it('random rounds with lost requests, lost replies, changes taken back and crashes: both ends agree', async () => {
        let seed = 99;
        const random = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        pushes(async (self, args) => {
            if (random() < 0.2) {
                throw new TypeError('Failed to fetch');
            }
            const out = await real.apply(self, args);
            if (random() < 0.3) {
                throw new TypeError('Failed to fetch');
            }
            return out;
        });
        let notes = '';
        for (let round = 0; round < 25; round++) {
            const label = random() < 0.3 ? mine('a')!.label! : `m${round}`;
            rename('a', `tmp${round}`);
            if (random() < 0.6) {
                await sleep(270);
            }
            rename('a', label);
            if (random() < 0.5) {
                notes = `k${round}`;
                await kimEdits('a', { notes });
            }
            if (random() < 0.3) {
                await settled();
                await flushNow();
                await crashedAt(await disk());
            }
            await until(async () => {
                liveSession()!.retryNow();
                await sleep(15);
                return useLive.getState().queued === 0;
            }, 'queue');
            await liveSession()!.catchUp();
            await sleep(15);
            everywhere('a', { label, ...(notes ? { notes } : {}) });
        }
        expect(open()).toEqual([]);
    }, 40000);

    it.each([
        ['edited', true], ['deleted', true], ['edited', false],
    ] as const)('H1-H3 · a partner moved it to the very layer that stood in: undo after I %s it keeps it there (layer arrived: %s)', async (how, arrived) => {
        await stranger();
        await sync();
        if (arrived) {
            await kimLayer('L2');
            await sync();
        }
        await kimEdits('x', { layerId: LAYER });
        await sync();
        if (how === 'edited') {
            rename('x', 'X2');
        } else {
            remove('x');
        }
        await sync();
        useProject.getState().undo();
        await sync();
        everywhere('x', { label: 'X', layerId: LAYER });
        expect(open()).toEqual([]);
    });

    it('H4 · moved off the stand-in by me: undo sends the real layer, redo the chosen one', async () => {
        await kimLayer('L3');
        await stranger();
        await sync();
        edit('x', (e) => void (e.layerId = 'L3'));
        await sync();
        useProject.getState().undo();
        await sync();
        expect(theirs('x')).toMatchObject({ layerId: 'L2' });
        useProject.getState().redo();
        await sync();
        everywhere('x', { layerId: 'L3' });
    });

    it.each([1, 2, 10])('random rounds with layers that come and go, moves, undo and crashes (seed %i): nothing leaks, nothing is lost', async (start) => {
        let seed = start * 7919 + 13;
        const random = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        let landed: unknown[] = [];
        pushes(async (self, args) => {
            if (random() < 0.25) {
                throw new TypeError('Failed to fetch');
            }
            const out = await real.apply(self, args);
            if (out.result.applied.some((entry) => entry.entityId === 'x')) {
                landed.push(...args[2].filter((op) => op.entityId === 'x').map((op) => (op.data as Marker | null)?.label));
            }
            if (random() < 0.35) {
                throw new TypeError('Failed to fetch');
            }
            return out;
        });
        const emptied = () => until(async () => {
            liveSession()!.retryNow();
            await sleep(15);
            return useLive.getState().queued === 0;
        }, 'queue');
        const drain = async () => {
            net(null);
            await emptied();
            await liveSession()!.catchUp();
            await sleep(40);
            await emptied();
        };
        await kimLayer('L2');
        await kimLayer('L3');
        await stranger();
        await drain();
        const bad: unknown[] = [];
        let where = 'L2';
        for (let round = 0; round < 14; round++) {
            const before = theirs('x')!.label!;
            let notes = theirs('x')!.notes ?? '';
            let kims: string | null = null;
            const log: string[] = [];
            landed = [];
            rename('x', `tmp${round}`);
            if (random() < 0.7) {
                await sleep(280);
            }
            offline();
            await sleep(20);
            const actions = 1 + Math.floor(random() * 2);
            for (let n = 0; n < actions; n++) {
                const what = random();
                if (what < 0.35) {
                    kims = `k${round}-${n}`;
                    await kimEdits('x', { label: kims });
                    log.push('label');
                } else if (what < 0.6) {
                    notes = `n${round}-${n}`;
                    await kimEdits('x', { notes });
                    log.push('notes');
                } else if (what < 0.85) {
                    const here = Boolean(row('layers', 'L2')?.data);
                    await kimLayer('L2', !here);
                    log.push(here ? 'L2 off' : 'L2 on');
                } else {
                    where = [LAYER, 'L3', 'L2'][Math.floor(random() * 3)];
                    await kimEdits('x', { layerId: where });
                    log.push(`to ${where}`);
                }
            }
            const how = random();
            const final = how < 0.55 ? before : `m${round}`;
            if (how < 0.3) {
                useProject.getState().undo();
            } else {
                rename('x', final);
            }
            log.push(how < 0.3 ? 'undo' : how < 0.55 ? 'back' : 'new');
            const shown = mine('x')?.label;
            if (random() < 0.3) {
                await settled();
                await flushNow();
                await crashedAt(await disk());
                log.push('crash');
            }
            await drain();
            const server = theirs('x')!;
            const local = mine('x')!;
            const listed = open().some((c) => c.entityId === 'x' && (c.clash.mine === final || (c.clash.mine as { label?: string } | null)?.label === final));
            const problems = [
                shown !== final && 'local undo',
                server.label !== local.label && 'diverged',
                kims && server.label !== kims && 'partner label lost',
                !kims && server.label !== final && 'mine lost',
                kims && (final !== before || landed.includes(`tmp${round}`)) && !listed && 'mine not listed',
                (server.notes ?? '') !== notes && 'partner notes lost',
                (local.notes ?? '') !== notes && 'notes diverged',
                server.layerId !== where && 'layer leaked',
                plan().layers.some((l) => l.id === where) && local.layerId !== where && 'layer differs here',
            ].filter(Boolean);
            if (problems.length > 0) {
                bad.push({ round, problems, log });
                where = server.layerId!;
            }
        }
        expect(bad).toEqual([]);
    }, 55000);

    it('two clashes on one field: both listed, each decision counts', async () => {
        for (const n of [1, 2]) {
            offline();
            rename('a', `M${n}`);
            await kimEdits('a', { label: `K${n}` });
            await sync();
        }
        expect(open().map((c) => c.clash.mine)).toEqual(['M1', 'M2']);
        for (const conflict of open()) {
            expect(await decide(conflict.id, 'mine')).toBe('ok');
        }
        await sync();
        everywhere('a', { label: 'M2' });
    });

    it('a partner\'s unrounded coordinates cause no resend loop', async () => {
        offline();
        rename('a', 'L');
        await kimEdits('a', { pos: [8.123456789012345, 47.123456789012345] });
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply');
        await sync();
        await sleep(800);
        expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
        spy.mockRestore();
        expect(theirs('a')?.label).toBe('L');
    });

    it('random rounds with lost replies on both sides converge, nothing of mine is silently gone', async () => {
        let seed = 7;
        const random = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        const spy = vi.spyOn(LoopbackBackend.prototype, 'apply').mockImplementation(async function (this: LoopbackBackend, ...args) {
            const out = await real.apply(this, args);
            if (args[1] !== 'kim' && random() < 0.3) {
                throw new TypeError('Failed to fetch');
            }
            return out;
        });
        for (let round = 0; round < 25; round++) {
            const want = `m${round}`;
            rename('a', want);
            if (random() < 0.5) {
                await sleep(260);
            }
            if (random() < 0.5) {
                await kimEdits('a', { notes: `k${round}` });
            }
            const over = random() < 0.3;
            if (over) {
                await kimEdits('a', { label: `kl${round}` });
            }
            await until(async () => {
                liveSession()!.retryNow();
                await sleep(15);
                return useLive.getState().queued === 0;
            }, 'queue');
            await liveSession()!.catchUp();
            await sleep(15);
            expect(mine('a')).toMatchObject({ label: theirs('a')!.label, notes: theirs('a')!.notes });
            const listed = useKept.getState().conflicts.some((c) => c.clash.mine === want);
            // Over my landed value the partner may write: that is an ordinary later edit.
            expect(theirs('a')!.label === want || listed || over, `round ${round}`).toBe(true);
        }
        spy.mockRestore();
    }, 30000);
});
