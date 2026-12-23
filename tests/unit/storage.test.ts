import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import type { Marker, Project } from '../../src/core/model/schema';

/**
 * Several "windows" of the app: each is a fresh copy of the modules over the same IndexedDB,
 * localStorage and BroadcastChannel, with a sessionStorage of its own (kept across its reloads).
 */
function memoryStorage(): Storage & { limit: number } {
    const map = new Map<string, string>();
    return {
        limit: Infinity,
        get length() {
            return map.size;
        },
        key: (i: number) => [...map.keys()][i] ?? null,
        getItem: (key: string) => map.get(key) ?? null,
        setItem(key: string, value: string) {
            if (value.length > this.limit) {
                throw new DOMException('full', 'QuotaExceededError');
            }
            map.set(key, String(value));
        },
        removeItem: (key: string) => void map.delete(key),
        clear: () => map.clear(),
    } as Storage & { limit: number };
}

const local = memoryStorage();
const page = new EventTarget();
const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', documentElement: { lang: '', dataset: {}, setAttribute: () => undefined } });

async function openWindow(session = memoryStorage(), start = true) {
    vi.resetModules();
    vi.stubGlobal('sessionStorage', session);
    const projects = await import('../../src/core/storage/projects');
    const { useProject } = await import('../../src/core/store/project');
    const { db } = await import('../../src/core/storage/db');
    const stop = start ? projects.startAutosave() : () => undefined;
    const app = {
        projects,
        useProject,
        db,
        session,
        cleanup: await import('../../src/core/storage/cleanup'),
        backup: await import('../../src/core/files/backup'),
        assets: await import('../../src/core/storage/assets'),
        live: (await import('../../src/core/live/state')).useLive,
        async open(id: string) {
            const project = await projects.loadProject(id);
            projects.resetSaveState();
            projects.trackOpened(project);
            useProject.getState().load(project);
        },
        add(id: string) {
            useProject.getState().mutate('add', (draft) => {
                draft.elements.push(marker(id));
            });
        },
        ids: () => useProject.getState().project?.elements.map((element) => element.id) ?? [],
        /** The page is gone: nothing it started may still happen. */
        kill() {
            stop();
            projects.resetSaveState();
            projects.trackOpened(null);
        },
    };
    opened.push(app);
    return app;
}

const opened: { kill: () => void }[] = [];
const marker = (id: string): Marker => ({ kind: 'marker', id, type: 'poi', pos: [11.82, 52.38], label: id });
const factory = () => import('../../src/core/model/factory');
const newPlan = async (name = 'Plan'): Promise<Project> => (await factory()).createProject({ name, areaId: null });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = (check: () => boolean | Promise<boolean>) => vi.waitFor(async () => expect(await check()).toBe(true), { timeout: 2000 });

beforeEach(() => {
    vi.stubGlobal('window', Object.assign(page, { setTimeout, clearTimeout, setInterval, clearInterval, addEventListener: page.addEventListener.bind(page), removeEventListener: page.removeEventListener.bind(page), dispatchEvent: page.dispatchEvent.bind(page) }));
    vi.stubGlobal('document', doc);
    vi.stubGlobal('localStorage', local);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
    opened.splice(0).forEach((app) => app.kill());
    const { db } = await import('../../src/core/storage/db');
    await Promise.all([db.projects, db.projectIndex, db.assets, db.kv, db.backups, db.liveLinks, db.liveOutbox].map((table) => table.clear()));
    local.clear();
    local.limit = Infinity;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('two windows on one plan', () => {
    it('a clean window takes over what the other one saved, and keeps its undo', async () => {
        const a = await openWindow();
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        await a.open(plan.id);
        a.add('mine');
        await a.projects.flushNow();
        const b = await openWindow();
        await b.open(plan.id);
        b.add('theirs');
        expect(await b.projects.flushNow()).toBe(true);
        await until(() => a.ids().includes('theirs'));
        expect(a.projects.useSaveState.getState().copy).toBeNull();
        // Taken over, not edited: nothing to save, and undo only takes back what was done here.
        a.useProject.getState().undo();
        expect(a.ids()).toEqual(['theirs']);
        expect(await a.projects.flushNow()).toBe(true);
        await until(() => b.ids().join() === 'theirs');
        expect(await a.db.projects.count()).toBe(1);
    });

    it('a window with unsaved edits keeps them in a copy; the other state stays', async () => {
        const a = await openWindow();
        const plan = await newPlan('Angriff');
        await a.projects.saveProject(plan);
        await a.open(plan.id);
        const b = await openWindow();
        await b.open(plan.id);
        a.add('a1');
        b.add('b1');
        await a.projects.flushNow();
        await b.projects.flushNow();
        const copy = b.projects.useSaveState.getState().copy;
        expect(copy).toMatchObject({ reason: 'other-window', name: 'Angriff (Kopie)' });
        expect((await a.db.projects.get(plan.id))?.data.elements.map((e) => e.id)).toEqual(['a1']);
        expect((await a.db.projects.get(copy!.id))?.data.elements.map((e) => e.id)).toEqual(['b1']);
        // More edits here go to the same copy.
        b.add('b2');
        await b.projects.flushNow();
        expect(await a.db.projects.count()).toBe(2);
        expect((await a.db.projects.get(copy!.id))?.data.elements).toHaveLength(2);
        // Opening the original again means the original, not the copy.
        await b.open(plan.id);
        b.add('b3');
        await b.projects.flushNow();
        expect((await a.db.projects.get(plan.id))?.data.elements.map((e) => e.id)).toEqual(['a1', 'b3']);
        expect((await a.db.projects.get(copy!.id))?.data.elements).toHaveLength(2);
    });

    it('windows in the same live session save over each other without copies', async () => {
        const a = await openWindow();
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        await a.db.liveLinks.put({ projectId: plan.id, remoteId: 'r', role: 'owner', backend: 'loopback', lastSeq: 0, name: 'x', userId: 'u' });
        await a.open(plan.id);
        a.live.setState({ status: 'online', remoteId: 'r' });
        const b = await openWindow();
        await b.open(plan.id);
        b.live.setState({ status: 'online', remoteId: 'r' });
        a.add('a1');
        b.add('b1');
        await a.projects.flushNow();
        await b.projects.flushNow();
        expect(b.projects.useSaveState.getState().copy).toBeNull();
        expect(await a.db.projects.count()).toBe(1);
    });

    it('own paths kept outside the plan go with it and come back with undo', async () => {
        const a = await openWindow();
        const { ownTracksDb, listOwnTracks } = await import('../../src/core/storage/ownTracks');
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        const point = { p: [11.82, 52.38] as [number, number], t: '2026-12-23T20:00:00.000Z' };
        const path = { id: 'path_a', projectId: plan.id, startedAt: '2026-12-23T20:00:00.000Z', endedAt: '2026-12-23T20:01:00.000Z', segments: [[point, point]] };
        await ownTracksDb.tracks.bulkPut([path, { ...path, id: 'path_other', projectId: 'plan_other' }]);
        const removed = await a.projects.deleteProject(plan.id);
        expect(removed.ownTracks).toEqual([path]);
        expect(await listOwnTracks(plan.id)).toEqual([]);
        expect(await listOwnTracks('plan_other')).toHaveLength(1);
        await a.projects.restoreDeleted(removed);
        expect(await listOwnTracks(plan.id)).toEqual([path]);
    });

    it('undoing a deletion does not replace what another window saved since', async () => {
        const a = await openWindow();
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        const b = await openWindow();
        await b.open(plan.id);
        const removed = await a.projects.deleteProject(plan.id);
        b.add('later');
        await b.projects.flushNow();
        await a.projects.restoreDeleted(removed);
        expect((await a.db.projects.get(plan.id))?.data.elements).toHaveLength(1);
    });
});

/** Edit, then lose the page before the debounce ran and with its last write dropped. */
async function cutOff(prepare?: (app: Awaited<ReturnType<typeof openWindow>>, plan: Project) => Promise<void> | void) {
    const a = await openWindow();
    const plan = await newPlan();
    await a.projects.saveProject(plan);
    await a.open(plan.id);
    await prepare?.(a, plan);
    a.add('fresh');
    const put = vi.spyOn(a.db.projects, 'put').mockImplementation(() => {
        throw new Error('page is gone');
    });
    window.dispatchEvent(new Event('pagehide'));
    // Its last write has failed for good: nothing of this page is still running.
    expect(await a.projects.flushNow()).toBe(false);
    a.kill();
    put.mockRestore();
    return { a, plan };
}

describe('edits cut off by a reload', () => {
    it('come back at the next start', async () => {
        const { a, plan } = await cutOff();
        expect((await a.db.projects.get(plan.id))?.data.elements).toHaveLength(0);
        const next = await openWindow(a.session);
        await next.open(plan.id);
        expect(next.ids()).toEqual(['fresh']);
        expect(local.length).toBe(0);
    });

    it('come back from the changes alone when the plan is too large for localStorage', async () => {
        const { a, plan } = await cutOff(async (app) => {
            app.useProject.getState().mutate('many', (draft) => {
                draft.elements.push(...Array.from({ length: 200 }, (_, i) => marker(`m${i}`)));
            });
            await app.projects.flushNow();
            local.limit = 2000;
        });
        expect(local.length).toBe(1);
        const next = await openWindow(a.session);
        await next.open(plan.id);
        expect(next.ids()).toHaveLength(201);
        expect(next.ids()).toContain('fresh');
    });

    it('go to a copy when the plan was saved by somebody else since', async () => {
        const { a, plan } = await cutOff();
        const other = { ...plan, elements: [marker('other')], updatedAt: new Date().toISOString() };
        await a.projects.saveProject(other);
        const next = await openWindow(a.session);
        const rows = await next.projects.listProjects();
        expect(rows).toHaveLength(2);
        const copy = rows.find((row) => row.id !== plan.id);
        expect((await next.projects.loadProject(copy!.id)).elements.map((e) => e.id)).toEqual(['fresh']);
        expect((await next.projects.loadProject(plan.id)).elements.map((e) => e.id)).toEqual(['other']);
    });

    it('come back although the closed window still counted as open at the start', async () => {
        const { a, plan } = await cutOff();
        const entry = JSON.parse(local.getItem(local.key(0)!)!) as { tab: string };
        let held = [{ name: `as-tac.tab.${entry.tab}` }];
        vi.stubGlobal('navigator', { locks: { query: async () => ({ held }), request: async (_name: string, ...rest: unknown[]) => (rest.at(-1) as () => unknown)() } });
        // Another window (its own session): the entry is not its own.
        const next = await openWindow();
        expect((await next.projects.loadProject(plan.id)).elements).toHaveLength(0);
        expect(local.length).toBe(1);
        held = [];
        expect((await next.projects.loadProject(plan.id)).elements.map((e) => e.id)).toEqual(['fresh']);
        expect(local.length).toBe(0);
        expect(a).toBeDefined();
    });

    it('make no copy when the last write landed after all', async () => {
        const a = await openWindow();
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        await a.open(plan.id);
        a.add('fresh');
        window.dispatchEvent(new Event('pagehide'));
        const kept = local.getItem(local.key(0)!)!;
        await a.projects.flushNow();
        expect(local.length).toBe(0);
        // The page died before it could tidy up.
        local.setItem('as-tac.journal.gone.x', kept);
        a.kill();
        const next = await openWindow(a.session);
        expect(await next.projects.listProjects()).toHaveLength(1);
        expect(local.length).toBe(0);
    });

    it('of a live plan are merged into it and reported for sending', async () => {
        const { a, plan } = await cutOff((app, p) => void app.db.liveLinks.put({ projectId: p.id, remoteId: 'r', role: 'owner', backend: 'supabase', lastSeq: 0, name: 'x', userId: 'u' }));
        await a.projects.saveProject({ ...plan, elements: [marker('peer')] });
        const next = await openWindow(a.session);
        expect((await next.projects.loadProject(plan.id)).elements.map((e) => e.id)).toEqual(['peer', 'fresh']);
        expect(await next.projects.takeReplayedOps(plan.id)).toEqual([{ collection: 'elements', entityId: 'fresh', data: marker('fresh'), prev: null }]);
        expect(await next.projects.takeReplayedOps(plan.id)).toEqual([]);
    });
});

describe('plans saved by the released version', () => {
    it('without a revision open, save and clash like any other', async () => {
        const a = await openWindow();
        const plan = await newPlan();
        await a.db.projects.put({ id: plan.id, data: plan });
        await a.db.projectIndex.put({ id: plan.id, name: plan.name, updatedAt: plan.updatedAt, areaId: null, elementCount: 0, formatVersion: 1 });
        await a.open(plan.id);
        const b = await openWindow();
        await b.open(plan.id);
        a.add('a1');
        b.add('b1');
        expect(await a.projects.flushNow()).toBe(true);
        await b.projects.flushNow();
        expect((await a.db.projects.get(plan.id))?.data.elements.map((e) => e.id)).toEqual(['a1']);
        expect(b.projects.useSaveState.getState().copy).not.toBeNull();
    });
});

describe('opening another plan', () => {
    async function recording() {
        const a = await openWindow();
        const route = await import('../../src/core/store/route');
        const [first, second] = [await newPlan('Eins'), await newPlan('Zwei')];
        await a.projects.saveProject(first);
        await a.projects.saveProject(second);
        await route.openProject(first.id);
        route.onBeforeClose(() => {
            a.useProject.getState().mutate('track', (draft) => {
                draft.tracks.push({ id: 't', name: 'Weg', startedAt: '2026-12-23T10:00:00Z', points: [{ p: [11.8, 52.3], t: '2026-12-23T10:00:00Z' }] });
            });
        });
        return { a, route, first, second };
    }

    it('first ends and saves what runs in the open one', async () => {
        const { a, route, first, second } = await recording();
        // The same plan again is no reason to end a recording.
        expect(await route.openProject(first.id)).toBe(true);
        expect(a.useProject.getState().project?.tracks).toHaveLength(0);
        expect(await route.openProject(second.id)).toBe(true);
        expect(a.useProject.getState().project?.id).toBe(second.id);
        expect((await a.db.projects.get(first.id))?.data.tracks).toHaveLength(1);
        expect((await a.db.projects.get(second.id))?.data.tracks).toHaveLength(0);
    });

    it('is refused while the open one cannot be saved', async () => {
        const { a, route, first, second } = await recording();
        const put = vi.spyOn(a.db.projects, 'put').mockImplementation(() => {
            throw new DOMException('full', 'QuotaExceededError');
        });
        expect(await route.openProject(second.id)).toBe(false);
        expect(a.useProject.getState().project).toMatchObject({ id: first.id, tracks: [{ id: 't' }] });
        put.mockRestore();
        expect(await route.showProject(second)).toBe(true);
        expect((await a.db.projects.get(first.id))?.data.tracks.length).toBeGreaterThan(0);
    });
});

describe('on a slow device', () => {
    /** The next save or replay of this window stalls at its first database read; `during` runs meanwhile. */
    function stall(app: Awaited<ReturnType<typeof openWindow>>, during: () => void, ms = 60) {
        const get = app.db.liveLinks.get.bind(app.db.liveLinks) as (key: string) => Promise<unknown>;
        vi.spyOn(app.db.liveLinks, 'get').mockImplementationOnce((async (key: string) => {
            // As from outside: not part of a transaction that is open here, which is kept alive meanwhile.
            Dexie.ignoreTransaction(during);
            await Dexie.waitFor(pause(ms));
            return get(key);
        }) as never);
    }
    const everything = async (app: Awaited<ReturnType<typeof openWindow>>) =>
        (await app.db.projects.toArray()).flatMap((row) => row.data.elements.map((e) => e.id)).sort();

    it('a replay does not overwrite what another window saves at that moment', async () => {
        let b!: Awaited<ReturnType<typeof openWindow>>;
        const { a, plan } = await cutOff(async (_app, p) => {
            b = await openWindow();
            await b.open(p.id);
        });
        const next = await openWindow(a.session, false);
        let other!: Promise<boolean>;
        stall(next, () => {
            b.add('b1');
            other = b.projects.flushNow();
        });
        await next.projects.replayJournal();
        await other;
        expect(await everything(next)).toEqual(['b1', 'fresh']);
        expect((await next.db.projects.get(plan.id))?.data.elements).toHaveLength(1);
    });

    it('a replay keeps a journal entry that was rewritten meanwhile', async () => {
        const { a } = await cutOff();
        const key = local.key(0)!;
        const next = await openWindow(a.session, false);
        const newer = JSON.stringify({ ...JSON.parse(local.getItem(key)!), at: Date.now() + 5 });
        stall(next, () => local.setItem(key, newer));
        await next.projects.replayJournal();
        expect(local.getItem(key)).toBe(newer);
    });

    it('an edit made while the plan is being saved for leaving is saved too', async () => {
        const a = await openWindow();
        const route = await import('../../src/core/store/route');
        const [first, second] = [await newPlan('Eins'), await newPlan('Zwei')];
        await a.projects.saveProject(first);
        await a.projects.saveProject(second);
        await route.openProject(first.id);
        a.add('early');
        stall(a, () => a.add('late'));
        expect(await route.openProject(second.id)).toBe(true);
        expect((await a.db.projects.get(first.id))?.data.elements.map((e) => e.id)).toEqual(['early', 'late']);
    });

    it('a journal older than what is stored does not stay behind', async () => {
        const a = await openWindow();
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        await a.open(plan.id);
        a.add('one');
        stall(a, () => a.add('two'));
        // The page ends right after the first write: the second one never lands.
        const put = a.db.projects.put.bind(a.db.projects);
        vi.spyOn(a.db.projects, 'put').mockImplementationOnce(put).mockImplementation(() => {
            throw new Error('page is gone');
        });
        window.dispatchEvent(new Event('pagehide'));
        expect(local.length).toBe(1);
        expect(await a.projects.flushNow()).toBe(false);
        expect(await everything(a)).toEqual(['one']);
        expect(local.length).toBe(0);
    });
});

describe('failed saves', () => {
    it('stay visible, keep the edits and are retried until they work', async () => {
        const a = await openWindow();
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        await a.open(plan.id);
        const put = vi.spyOn(a.db.projects, 'put').mockImplementation(() => {
            throw new DOMException('full', 'QuotaExceededError');
        });
        a.add('x');
        expect(await a.projects.flushNow()).toBe(false);
        expect(a.projects.useSaveState.getState()).toMatchObject({ state: 'error', failing: true });
        expect(a.projects.unsavedPlan()?.elements).toHaveLength(1);
        const leaving = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(leaving);
        expect(leaving.defaultPrevented).toBe(true);
        put.mockRestore();
        await vi.waitFor(() => expect(a.projects.useSaveState.getState().failing).toBe(false), { timeout: 4000 });
        expect((await a.db.projects.get(plan.id))?.data.elements).toHaveLength(1);
        const later = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(later);
        expect(later.defaultPrevented).toBe(false);
    });
});

describe('damaged plans', () => {
    it('open as a repaired copy without the invalid parts; the original stays', async () => {
        const a = await openWindow();
        const plan = await newPlan('Kaputt');
        const bad = {
            ...plan,
            settings: { ...plan.settings, unitScale: 99 },
            elements: [marker('good'), { ...marker('gone'), pos: [999, 1] }, { ...marker('colour'), color: 'red' }, { ...marker('lost'), layerId: 'nowhere' }, marker('good'), null],
        } as unknown as Project;
        await a.db.projects.put({ id: plan.id, data: bad });
        await a.db.projectIndex.put({ id: plan.id, name: 'Kaputt', updatedAt: plan.updatedAt, areaId: null, elementCount: 6, formatVersion: 1 });
        await expect(a.projects.loadProject(plan.id)).rejects.toThrow('invalid');
        const { project, skipped, trimmed } = await a.projects.repairStored(plan.id);
        expect(project.elements.map((e) => e.id)).toEqual(['good', 'colour', 'lost']);
        expect(project.elements[2].layerId).toBe(project.layers[0].id);
        expect({ skipped, trimmed }).toEqual({ skipped: 3, trimmed: 2 });
        expect((await a.projects.loadProject(project.id)).name).toBe('Kaputt (repariert)');
        expect((await a.db.projects.get(plan.id))?.data).toEqual(bad);
        expect(JSON.parse(await (await a.projects.exportRaw(plan.id)).blob.text())).toEqual(bad);
    });

    it('say so when nothing can be read', async () => {
        const { repairProject } = await import('../../src/core/storage/repair');
        expect(() => repairProject({ hello: 1 })).toThrow('invalid');
        expect(() => repairProject({ formatVersion: 99, elements: [] })).toThrow('newer');
    });
});

const PNG = () => {
    const bytes = new Uint8Array(40);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    bytes.set([0, 0, 0, 4, 0, 0, 0, 4], 16);
    crypto.getRandomValues(bytes.subarray(30));
    return new Blob([bytes], { type: 'image/png' });
};

async function planWithLogo(app: Awaited<ReturnType<typeof openWindow>>, name = 'Mit Logo') {
    const plan = await newPlan(name);
    const asset = await app.assets.putAsset(PNG(), 'logo.png');
    plan.teams = [{ ...(await factory()).createTeam(0), logoAsset: asset.hash }];
    await app.projects.saveProject(plan);
    return { plan, hash: asset.hash };
}

describe('unused pictures', () => {
    const DAY = 24 * 3600 * 1000;
    const alone = async () => ['me'];

    it('are removed only after two weeks unused', async () => {
        const a = await openWindow();
        const { hash } = await planWithLogo(a);
        const orphan = (await a.assets.putAsset(PNG())).hash;
        const again = (await a.assets.putAsset(PNG())).hash;
        const now = Date.now();
        expect(await a.cleanup.cleanPictures(now, alone)).toBe(0);
        expect(await a.cleanup.cleanPictures(now + 13 * DAY, alone)).toBe(0);
        // Imported again: counts from anew, before any plan uses it.
        const row = await a.db.assets.get(again);
        await a.assets.putVerifiedAsset(again, new Uint8Array(await row!.blob.arrayBuffer()), 'image/png');
        expect(await a.cleanup.cleanPictures(now + 15 * DAY, async () => ['me', 'other'])).toBe(0);
        expect(await a.cleanup.cleanPictures(now + 15 * DAY, async () => null)).toBe(0);
        expect(await a.cleanup.cleanPictures(now + 15 * DAY, alone)).toBe(1);
        expect(await a.db.assets.get(orphan)).toBeUndefined();
        expect(await a.db.assets.get(again)).toBeDefined();
        expect(await a.db.assets.get(hash)).toBeDefined();
    });

    it('stay while undo, a deleted plan, a backup or a queued live change may need them', async () => {
        const a = await openWindow();
        const { plan, hash: inUndo } = await planWithLogo(a, 'Undo');
        const { plan: deleted, hash: inTrash } = await planWithLogo(a, 'Weg');
        const [inBackup, inQueue] = [(await a.assets.putAsset(PNG())).hash, (await a.assets.putAsset(PNG())).hash];
        await a.db.backups.put({ id: 'x@1', projectId: 'x', formatVersion: 1, appVersion: '1', createdAt: '', data: { asset: inBackup } });
        await a.db.liveOutbox.put({ id: 'x', projectId: 'x', collection: 'teams', entityId: 't', data: null, prev: { logoAsset: inQueue }, base: 0, order: 1, clientId: 'c', createdAt: '' });
        await a.open(plan.id);
        a.useProject.getState().mutate('remove', (draft) => {
            draft.teams = [];
        });
        await a.projects.flushNow();
        await a.projects.deleteProject(deleted.id);
        const now = Date.now();
        await a.cleanup.cleanPictures(now, alone);
        expect(await a.cleanup.cleanPictures(now + 30 * DAY, alone)).toBe(0);
        for (const hash of [inUndo, inTrash, inBackup, inQueue]) {
            expect(await a.db.assets.get(hash)).toBeDefined();
        }
    });
});

describe('storage split', () => {
    it('counts pictures, plans, areas and what other modules report', async () => {
        const a = await openWindow();
        await planWithLogo(a);
        const { registerStorageSize, storageBreakdown } = await import('../../src/core/storage/usage');
        registerStorageSize('terrain', async () => 1234);
        const split = await storageBreakdown();
        expect(split.terrain).toBe(1234);
        expect(split.pictures).toBeGreaterThanOrEqual(40);
        expect(split.plans).toBeGreaterThan(100);
        expect(split.areas).toBe(0);
    });
});

describe('backup of all plans', () => {
    it('carries a prepared field, whose checksum is that of the served file', async () => {
        const a = await openWindow();
        const { installBundled } = await import('../../src/core/areas/store');
        const { bundledArea } = await import('../../src/core/areas/catalog');
        const { readFile } = await import('node:fs/promises');
        const preset = bundledArea('mahlwinkel')!;
        vi.stubGlobal('fetch', async () => new Response(await readFile(`public/${preset.file.replace(/^\//, '')}`)));
        await installBundled(preset.id);
        await a.projects.saveProject({ ...await newPlan(), areaId: preset.id });
        const backup = await a.backup.createBackup({ areas: true });
        await Promise.all([a.db.projects, a.db.projectIndex, a.db.areas, a.db.areaMeta].map((table) => table.clear()));
        expect(await a.backup.restoreBackupFile(await a.backup.readBackup(backup.blob))).toMatchObject({ areas: 1, failedAreas: 0, failed: 0 });
        const [stored] = await a.db.projects.toArray();
        expect(await a.db.areas.get(stored.data.areaId!)).toBeDefined();
        await Promise.all([a.db.areas, a.db.areaMeta].map((table) => table.clear()));
    });

    it('round-trips plans, recorded paths and pictures onto an empty device', async () => {
        const a = await openWindow();
        const { plan, hash } = await planWithLogo(a);
        plan.tracks = [{ id: 't', name: 'Weg', startedAt: '2026-12-23T10:00:00Z', points: [{ p: [11.8, 52.3], t: '2026-12-23T10:00:00Z' }] }];
        await a.projects.saveProject(plan);
        const second = await newPlan('Zwei');
        await a.projects.saveProject(second);
        expect(await a.backup.backupStatus()).toEqual({ lastAt: null, total: 2, changed: 2 });
        const backup = await a.backup.createBackup({ areas: true });
        expect(backup).toMatchObject({ plans: 2, pictures: 1, missingPictures: 0, areas: 0 });
        expect(await a.backup.isBackupFile(backup.blob)).toBe(true);
        await a.backup.markBackupDelivered(backup);
        await a.projects.saveProject({ ...second, name: 'Zwei B' });
        expect(await a.backup.backupStatus()).toEqual({ lastAt: backup.at, total: 2, changed: 1 });

        await a.db.projects.clear();
        await a.db.projectIndex.clear();
        await a.db.assets.clear();
        const content = await a.backup.readBackup(backup.blob);
        expect(await a.db.assets.count()).toBe(0);
        expect(content.summary).toMatchObject({ pictures: 1, missingPictures: 0 });
        expect(content.summary.plans.map((p) => [p.name, p.state, p.exists]).sort()).toEqual([['Mit Logo', 'ok', 'no'], ['Zwei', 'ok', 'no']]);
        expect(await a.backup.restoreBackupFile(content)).toMatchObject({ copies: 0, same: 0, failed: 0, stored: [{}, {}] });
        expect((await a.projects.loadProject(plan.id)).tracks).toHaveLength(1);
        expect(await a.db.assets.get(hash)).toBeDefined();
    });

    it('never replaces a plan, and carries on past damaged and newer ones', async () => {
        const a = await openWindow();
        const [same, changed, broken, newer] = [await newPlan('Gleich'), await newPlan('Anders'), await newPlan('Kaputt'), await newPlan('Neuer')];
        await a.projects.saveProject(same);
        await a.projects.saveProject(changed);
        await a.db.projects.put({ id: broken.id, data: { ...broken, elements: [{ id: 'x' }, marker('ok')] } as unknown as Project });
        await a.db.projects.put({ id: newer.id, data: { ...newer, formatVersion: 7 } as unknown as Project });
        const backup = await a.backup.createBackup();
        expect(backup.plans).toBe(4);
        // Still here as it was, also the damaged one: nothing to add.
        expect(await a.backup.restoreBackupFile(await a.backup.readBackup(backup.blob))).toMatchObject({ copies: 0, same: 3, failed: 1, stored: [] });
        await a.projects.saveProject({ ...changed, name: 'Anders 2' });
        await a.db.projects.delete(broken.id);
        const content = await a.backup.readBackup(backup.blob);
        expect(Object.fromEntries(content.summary.plans.map((p) => [p.name, `${p.state} ${p.exists} ${p.skipped}`]))).toEqual({ Gleich: 'ok same 0', Anders: 'ok different 0', Kaputt: 'repaired no 1', Neuer: 'newer same 0' });
        const restored = await a.backup.restoreBackupFile(content);
        expect(restored).toMatchObject({ copies: 1, same: 1, failed: 1 });
        // The database returns plans by their random id.
        expect(restored.stored.map((plan) => plan.name).sort()).toEqual(['Anders (Kopie)', 'Kaputt']);
        expect((await a.projects.loadProject(changed.id)).name).toBe('Anders 2');
    });

    it('carries an offline map to another device, and the plan finds it', async () => {
        const a = await openWindow();
        const { importAreaPackage } = await import('../../src/core/areas/files');
        const data = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { highway: 'track' }, geometry: { type: 'LineString', coordinates: [[8.1, 47.1], [8.2, 47.2]] } }] };
        const text = JSON.stringify(data);
        const area = await importAreaPackage({ format: 'as-tac-map', formatVersion: 1, id: 'wald', name: 'Wald', bounds: [8, 47, 8.3, 47.3], dataTimestamp: '2026-11-01T00:00:00Z', source: 'OSM', attribution: '© OpenStreetMap contributors', license: 'ODbL 1.0', byteSize: text.length, sha256: await a.assets.sha256Hex(new TextEncoder().encode(text)), data });
        const plan = { ...await newPlan(), areaId: area.id };
        await a.projects.saveProject(plan);
        const backup = await a.backup.createBackup({ areas: true });
        expect(backup.areas).toBe(1);
        await Promise.all([a.db.projects, a.db.projectIndex, a.db.areas, a.db.areaMeta].map((table) => table.clear()));
        expect(await a.backup.restoreBackupFile(await a.backup.readBackup(backup.blob))).toMatchObject({ areas: 1, failed: 0, stored: [{}] });
        expect(await a.db.areas.get((await a.projects.loadProject(plan.id)).areaId!)).toBeDefined();
        await Promise.all([a.db.areas, a.db.areaMeta].map((table) => table.clear()));
    });

    it('carries own paths kept outside a plan, and reads a backup without any', async () => {
        const a = await openWindow();
        const { ownTracksDb, listOwnTracks } = await import('../../src/core/storage/ownTracks');
        const plan = await newPlan();
        await a.projects.saveProject(plan);
        const before = await a.backup.createBackup();
        await a.backup.markBackupDelivered(before);
        expect((await a.backup.readBackup(before.blob)).paths).toEqual([]);
        const changed = (await a.backup.backupStatus()).changed;
        const point = (lng: number) => ({ p: [lng, 52.38] as [number, number], t: '2026-12-23T20:00:00.000Z', acc: 8 });
        const path = { id: 'path_b', projectId: plan.id, startedAt: '2026-12-23T20:00:00.000Z', endedAt: '2026-12-23T20:01:00.000Z', segments: [[point(11.81), point(11.82)]] };
        await ownTracksDb.tracks.put(path);
        // A new path is not backed up yet, although the plan itself is unchanged.
        expect((await a.backup.backupStatus()).changed).toBe(changed + 1);
        const backup = await a.backup.createBackup();
        expect(backup.paths).toBe(1);
        await a.projects.deleteProject(plan.id);
        expect(await listOwnTracks(plan.id)).toEqual([]);
        await a.backup.restoreBackupFile(await a.backup.readBackup(backup.blob));
        expect(await listOwnTracks(plan.id)).toEqual([path]);
    });

    it('refuses a changed file', async () => {
        const a = await openWindow();
        await planWithLogo(a);
        const backup = await a.backup.createBackup();
        const bytes = new Uint8Array(await backup.blob.arrayBuffer());
        const at = Buffer.from(bytes).lastIndexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        bytes[at + 34] ^= 0xff;
        await expect(a.backup.readBackup(new Blob([bytes]))).rejects.toThrow('archive-checksum');
        await expect(a.backup.readBackup(new Blob(['nope']))).rejects.toThrow('archive');
        expect(await a.backup.isBackupFile(new Blob(['nope']))).toBe(false);
    });
});
