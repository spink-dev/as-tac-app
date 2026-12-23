import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deflateSync } from 'fflate';
import { buildMahlwinkelProject } from '../../src/core/templates/mahlwinkel';
import { createFrames, FrameCollector, MAX_PAYLOAD } from '../../src/core/relay/fountain';
import { packEnvelope, readEnvelope } from '../../src/core/relay/envelope';
import { makeRoster, openReceived, packBundle, type Bundle } from '../../src/core/relay/bundle';
import { rounded, sendable, summarize, takeOver } from '../../src/core/relay/content';
import { claimPlan, addAdmin, myKeyCode, prepareSend, removeAdmin, sendState } from '../../src/core/relay/send';
import { acceptRoster, applyBundle, makeOffer } from '../../src/core/relay/receive';
import { deviceKey, toBase64 } from '../../src/core/relay/keys';
import { readRecord } from '../../src/core/relay/records';
import { installRelayGuard } from '../../src/core/relay/guard';
import { isRelayFile, relayFile } from '../../src/core/relay/file';
import { shareable } from '../../src/core/files/save';
import { db } from '../../src/core/storage/db';
import { loadProject, saveProject } from '../../src/core/storage/projects';
import { useProject } from '../../src/core/store/project';
import type { Marker, Project } from '../../src/core/model/schema';

const CAP = 412;

function random(seed: number) {
    return () => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) / 2 ** 24;
    };
}

function bytes(n: number, seed = 1): Uint8Array {
    const next = random(seed);
    return Uint8Array.from({ length: n }, () => Math.floor(next() * 256));
}

async function transfer(collector: FrameCollector, frames: Iterable<Uint8Array>): Promise<{ payload: Uint8Array | null; used: number }> {
    let used = 0;
    for (const frame of frames) {
        used += 1;
        const result = await collector.push(frame);
        if (result.state === 'done') {
            return { payload: result.payload, used };
        }
    }
    return { payload: null, used };
}

describe('relay codec', () => {
    it('survives loss, reordering and duplicates with little overhead', async () => {
        const payload = bytes(16_500);
        const source = await createFrames(payload, CAP);
        const overhead: number[] = [];
        for (let run = 0; run < 12; run++) {
            const next = random(run + 5);
            const start = Math.floor(next() * 3000);
            const frames: Uint8Array[] = [];
            for (let i = 0; frames.length < source.blocks * 3; i++) {
                if (next() < 0.35) {
                    continue;
                }
                frames.push(source.frame(start + i));
                if (next() < 0.2) {
                    frames.push(frames[Math.floor(next() * frames.length)]);
                }
                const swap = Math.floor(next() * frames.length);
                [frames[swap], frames[frames.length - 1]] = [frames[frames.length - 1], frames[swap]];
            }
            const unique = new Set<string>();
            const { payload: out, used } = await transfer(new FrameCollector(), frames);
            frames.slice(0, used).forEach((frame) => unique.add(String(new DataView(frame.buffer).getUint32(12))));
            expect(out).toEqual(payload);
            overhead.push(unique.size - source.blocks);
        }
        expect(Math.max(...overhead)).toBeLessThanOrEqual(12);
    });

    it('sends a small payload as one still code', async () => {
        const source = await createFrames(bytes(180), CAP);
        expect(source.blocks).toBe(1);
        expect(source.frame(0).length).toBe(16 + 32 + 180);
        expect((await transfer(new FrameCollector(), [source.frame(7)])).payload).toEqual(bytes(180));
    });

    it('throws a damaged transfer away as a whole and then succeeds', async () => {
        const payload = bytes(3000);
        const source = await createFrames(payload, CAP);
        const collector = new FrameCollector();
        const bad = source.frame(2);
        bad[40] ^= 1;
        const states: string[] = [];
        for (let i = 0; i < source.blocks; i++) {
            states.push((await collector.push(i === 2 ? bad : source.frame(i))).state);
        }
        expect(states.at(-1)).toBe('restart');
        expect((await transfer(collector, Array.from({ length: 60 }, (_, i) => source.frame(100 + i)))).payload).toEqual(payload);
    });

    it('follows the sender when another plan is shown, but not a single stray code', async () => {
        const first = await createFrames(bytes(4000, 1), CAP);
        const second = await createFrames(bytes(4000, 2), CAP);
        const collector = new FrameCollector();
        await collector.push(first.frame(0));
        await collector.push(second.frame(0));
        expect(await collector.push(first.frame(1))).toEqual({ state: 'progress', got: 2, blocks: first.blocks });
        expect((await transfer(collector, Array.from({ length: 40 }, (_, i) => second.frame(i)))).payload).toEqual(bytes(4000, 2));
    });

    it('refuses absurd headers and random codes without allocating for them', async () => {
        const collector = new FrameCollector();
        const frame = (await createFrames(bytes(4000), CAP)).frame(0);
        for (const total of [0, 32, MAX_PAYLOAD + 33, 0xffffffff]) {
            const copy = frame.slice();
            new DataView(copy.buffer).setUint32(8, total);
            expect(await collector.push(copy)).toEqual({ state: 'foreign' });
        }
        for (let i = 0; i < 400; i++) {
            const junk = bytes(1 + (i % 500), i);
            if (i % 2) {
                junk.set([0x41, 1, 0, 0].slice(0, junk.length));
            }
            await collector.push(junk);
        }
        await expect(createFrames(new Uint8Array(MAX_PAYLOAD + 1), CAP)).rejects.toThrow('relay-too-large');
    });
});

/* ------------------------------------------------------------------ several phones in one test */

const TABLES = ['projects', 'projectIndex', 'kv', 'liveLinks', 'liveOutbox', 'backups'] as const;
type Dump = Record<string, unknown[]>;
const phones = new Map<string, Dump>();
let active = '';

async function on(phone: string): Promise<void> {
    if (active) {
        phones.set(active, Object.fromEntries(await Promise.all(TABLES.map(async (name) => [name, await db.table(name).toArray()]))));
    }
    useProject.getState().close();
    for (const name of TABLES) {
        await db.table(name).clear();
        await db.table(name).bulkPut((phones.get(phone)?.[name] ?? []) as never[]);
    }
    active = phone;
}

function marker(id: string, label: string, pos: [number, number] = [11.7654321987, 52.3456789123]): Marker {
    return { kind: 'marker', id, label, pos, type: 'unit' };
}

async function edit(id: string, change: (project: Project) => Project): Promise<void> {
    const next = change(structuredClone(await loadProject(id)));
    await saveProject({ ...next, updatedAt: new Date().toISOString() });
}

const put = (item: Marker) => (project: Project): Project => ({ ...project, elements: [...project.elements.filter((e) => e.id !== item.id), item] });

async function received(data: Uint8Array): Promise<Bundle> {
    const result = await openReceived(data);
    if (result.kind !== 'plan') {
        throw new Error(result.kind);
    }
    return result;
}

const wait = () => new Promise((resolve) => setTimeout(resolve, 3));

async function send(id: string): Promise<Uint8Array> {
    await wait();
    return (await prepareSend(id)).bundle.bytes;
}

let planId = '';

async function adminWithPlan(): Promise<Uint8Array> {
    await on('admin');
    const project = put(marker('m1', 'Alpha'))(buildMahlwinkelProject('de'));
    planId = project.id;
    await saveProject({ ...project, tracks: [{ id: 't1', name: 'Mein Weg', startedAt: new Date().toISOString(), points: [] }] });
    expect((await sendState(planId)).role).toBe('claim');
    await claimPlan(planId);
    return send(planId);
}

beforeEach(() => {
    vi.stubGlobal('window', globalThis);
    phones.clear();
    active = '';
});

describe('relay between phones', () => {
    it('hands a plan on from person to person, unchanged and view only', async () => {
        const first = await adminWithPlan();
        expect(await send(planId)).toEqual(first);
        await on('viewer');
        const stop = installRelayGuard();
        let offer = await makeOffer(await received(first));
        expect(offer.decision).toEqual({ kind: 'new', known: false });
        await applyBundle(offer.bundle, 'accept');
        const stored = await loadProject(planId);
        expect(stored.tracks).toEqual([]);
        expect((stored.elements.find((e) => e.id === 'm1') as Marker).pos).toEqual([11.765432, 52.345679]);
        useProject.getState().load(stored);
        expect(useProject.getState().readOnly).toBe('viewer');
        stop();
        expect((await sendState(planId)).role).toBe('forward');
        expect(await send(planId)).toEqual(first);
        await on('third');
        offer = await makeOffer(await received(first));
        expect(offer.decision.kind).toBe('new');
    });

    it('updates an untouched copy in place, keeps own paths, and counts what changed', async () => {
        const first = await adminWithPlan();
        await on('viewer');
        await applyBundle(await received(first), 'accept');
        await saveProject({ ...await loadProject(planId), tracks: [{ id: 'mine', name: 'Weg', startedAt: new Date().toISOString(), points: [] }] });
        await on('admin');
        await edit(planId, (project) => put(marker('m2', 'Bravo'))(put(marker('m1', 'Alpha neu'))({ ...project, elements: project.elements.slice(1) })));
        const second = await send(planId);
        await on('viewer');
        const offer = await makeOffer(await received(second));
        expect(offer.decision.kind).toBe('update');
        expect(offer.changes).toMatchObject({ added: 1, changed: 1, removed: 1 });
        await applyBundle(offer.bundle, 'accept');
        const now = await loadProject(planId);
        expect(now.tracks.map((track) => track.id)).toEqual(['mine']);
        expect(now.elements.some((e) => e.id === 'm2')).toBe(true);
        expect((await makeOffer(await received(second))).decision.kind).toBe('same');
        const old = await makeOffer(await received(first));
        expect(old.decision).toMatchObject({ kind: 'older', because: 'state' });
        await expect(applyBundle(old.bundle, 'accept')).rejects.toThrow('relay-changed');
        expect((await loadProject(planId)).elements.some((e) => e.id === 'm2')).toBe(true);
    });

    it('updates an open plan without reopening it and leaves equal objects alone', async () => {
        const first = await adminWithPlan();
        await on('viewer');
        await applyBundle(await received(first), 'accept');
        await on('admin');
        await edit(planId, put(marker('m2', 'Bravo')));
        const second = await send(planId);
        await on('viewer');
        useProject.getState().load(await loadProject(planId), 'viewer');
        const before = useProject.getState().project!;
        await applyBundle(await received(second), 'accept');
        const after = useProject.getState().project!;
        expect(after.elements.length).toBe(before.elements.length + 1);
        expect(after.elements[0]).toBe(before.elements[0]);
        expect(useProject.getState().readOnly).toBe('viewer');
    });

    it('rejects tampering in every part', async () => {
        const first = await adminWithPlan();
        const envelope = readEnvelope(first);
        if (envelope.kind !== 'plan' || !envelope.seal) {
            throw new Error('unsigned');
        }
        const next = random(9);
        for (let i = 0; i < 60; i++) {
            const copy = first.slice();
            copy[Math.floor(next() * copy.length)] ^= 1 << Math.floor(next() * 8);
            await expect(received(copy)).rejects.toThrow(/^relay-/);
        }
        const other = await packBundle({ planId, revision: Date.now() + 5, signedAt: new Date().toISOString(), by: 'X', seen: {}, project: sendable(buildMahlwinkelProject('de')), signing: null });
        const body = readEnvelope(other.bytes);
        await expect(received(packEnvelope({ kind: 'plan', seal: envelope.seal, body: body.kind === 'plan' ? body.body : new Uint8Array() }))).rejects.toThrow('relay-signature');
    });

    it('never crashes on random data, bombs or wrong plans', async () => {
        for (let i = 0; i < 300; i++) {
            const junk = bytes(i * 3, i);
            if (i % 2) {
                junk.set([0x41, 0x53, 0x54, 0x52, 1, 1 + (i % 3)].slice(0, junk.length));
            }
            await expect(openReceived(junk)).rejects.toThrow(/^relay-/);
        }
        const wrap = (value: Uint8Array) => packEnvelope({ kind: 'plan', seal: null, body: deflateSync(value, { level: 9 }) });
        await expect(openReceived(wrap(new Uint8Array(60 * 1024 * 1024)))).rejects.toThrow('relay-too-large');
        await expect(openReceived(wrap(new TextEncoder().encode('{"p":1}')))).rejects.toThrow('relay-format');
        const good = { p: 'x', v: 5, t: new Date().toISOString(), by: '', seen: {} };
        await expect(openReceived(wrap(new TextEncoder().encode(JSON.stringify({ ...good, plan: { formatVersion: 99 } }))))).rejects.toThrow('project-newer');
        await expect(openReceived(wrap(new TextEncoder().encode(JSON.stringify({ ...good, plan: { formatVersion: 1, elements: 'no' } }))))).rejects.toThrow('project-invalid');
        await expect(openReceived(new Uint8Array(MAX_PAYLOAD + 1))).rejects.toThrow('relay-too-large');
    });

    it('opens unsigned plans and plans under another key only as a separate copy', async () => {
        const first = await adminWithPlan();
        await on('viewer');
        await applyBundle(await received(first), 'accept');
        const plan = sendable(await loadProject(planId));
        await on('stranger');
        await saveProject(plan);
        await claimPlan(planId);
        const forged = await send(planId);
        await on('viewer');
        const offer = await makeOffer(await received(forged));
        expect(offer.decision).toEqual({ kind: 'copy', because: 'other-key' });
        await expect(applyBundle(offer.bundle, 'accept')).rejects.toThrow('relay-changed');
        await expect(applyBundle(offer.bundle, 'replace')).rejects.toThrow('relay-changed');
        const copy = await applyBundle(offer.bundle, 'copy');
        expect(copy.projectId).not.toBe(planId);
        expect(await readRecord(copy.projectId)).toBeNull();
        const unsigned = await packBundle({ planId, revision: Date.now(), signedAt: new Date().toISOString(), by: '', seen: {}, project: plan, signing: null });
        expect((await makeOffer(await received(unsigned.bytes))).decision).toEqual({ kind: 'copy', because: 'unsigned' });
    });

    it('keeps the pinned key even after the plan was deleted', async () => {
        const first = await adminWithPlan();
        await on('viewer');
        await applyBundle(await received(first), 'accept');
        await db.projects.delete(planId);
        await db.projectIndex.delete(planId);
        expect((await makeOffer(await received(first))).decision).toEqual({ kind: 'new', known: true });
    });

    it('refuses a state from the future', async () => {
        await adminWithPlan();
        const key = await deviceKey();
        const late = await packBundle({ planId, revision: Date.now() + 40 * 3600_000, signedAt: new Date().toISOString(), by: '', seen: {}, project: sendable(await loadProject(planId)), signing: { key, root: key.publicKey, roster: null } });
        await on('viewer');
        expect((await makeOffer(await received(late.bytes))).decision).toEqual({ kind: 'copy', because: 'future' });
    });

    it('does not overwrite a plan that came from a file: replacing keeps the old one', async () => {
        const first = await adminWithPlan();
        await on('viewer');
        await saveProject(put(marker('own', 'Meins'))(buildMahlwinkelProject('de')));
        const mine = (await db.projects.toArray())[0].data;
        await saveProject({ ...mine, id: planId });
        await db.projects.delete(mine.id);
        await db.projectIndex.delete(mine.id);
        const offer = await makeOffer(await received(first));
        expect(offer.decision).toEqual({ kind: 'choose', because: 'no-base' });
        await expect(applyBundle(offer.bundle, 'accept')).rejects.toThrow('relay-changed');
        const done = await applyBundle(offer.bundle, 'replace');
        expect(done.backup).toContain('vor dem Empfang');
        const all = (await db.projects.toArray()).map((row) => row.data);
        expect(all.length).toBe(2);
        expect(all.find((p) => p.id !== planId)!.elements.some((e) => e.label === 'Meins')).toBe(true);
    });
});

async function confirmSecondAdmin(first: Uint8Array): Promise<void> {
    await on('second');
    await applyBundle(await received(first), 'accept');
    const code = await openReceived(await myKeyCode());
    if (code.kind !== 'key') {
        throw new Error('key');
    }
    await on('admin');
    const roster = await addAdmin(planId, code.key, 'Bea');
    const root = (await deviceKey()).publicKey;
    await on('second');
    expect(await acceptRoster(root, roster)).toEqual({ projectId: planId, admin: true, firstKey: false });
    expect((await sendState(planId)).role).toBe('admin');
}

describe('relay with several admins', () => {
    it('combines changes both admins made offline, and lists real clashes', async () => {
        const first = await adminWithPlan();
        await confirmSecondAdmin(first);
        await edit(planId, (p) => put(marker('b', 'Von Bea'))(put(marker('m1', 'Alpha Bea'))(p)));
        const bea = await send(planId);
        await on('viewer');
        await applyBundle(await received(first), 'accept');
        expect((await makeOffer(await received(bea))).decision.kind).toBe('update');
        await on('admin');
        await edit(planId, (p) => put(marker('a', 'Von A'))(put(marker('m1', 'Alpha A'))(p)));
        const own = await send(planId);
        const offer = await makeOffer(await received(bea));
        expect(offer.decision.kind).toBe('merge');
        expect(offer.clashes).toEqual({ count: 1, names: ['Alpha A'] });
        await applyBundle(offer.bundle, 'accept', true);
        const merged = await loadProject(planId);
        expect(merged.elements.map((e) => e.label)).toEqual(expect.arrayContaining(['Von Bea', 'Von A', 'Alpha A']));
        expect((merged.elements.find((e) => e.id === 'm1') as Marker).pos[0]).toBe(11.7654321987);
        const both = await send(planId);
        await on('viewer');
        await applyBundle(await received(bea), 'accept');
        expect((await makeOffer(await received(own))).decision.kind).toBe('choose');
        expect((await makeOffer(await received(both))).decision.kind).toBe('update');
        await applyBundle(await received(both), 'accept');
        expect((await makeOffer(await received(bea))).decision.kind).toBe('older');
        await on('second');
        expect((await makeOffer(await received(both))).decision.kind).toBe('update');
    });

    it('stops trusting a removed admin once anything newer from the owner arrived', async () => {
        const first = await adminWithPlan();
        await confirmSecondAdmin(first);
        await edit(planId, put(marker('b', 'Von Bea')));
        const early = await send(planId);
        await on('admin');
        await removeAdmin(planId, (await (async () => {
            await on('second');
            const key = (await deviceKey()).publicKey;
            await on('admin');
            return key;
        })()));
        const after = await send(planId);
        await on('informed');
        await applyBundle(await received(after), 'accept');
        expect((await makeOffer(await received(early))).decision).toEqual({ kind: 'copy', because: 'not-admin' });
        await on('uninformed');
        await applyBundle(await received(first), 'accept');
        expect((await makeOffer(await received(early))).decision.kind).toBe('update');
    });

    it('remembers no key from a list of admins this device is not on', async () => {
        await on('stranger');
        const key = await deviceKey();
        await on('viewer');
        await saveProject(buildMahlwinkelProject('de'));
        const id = (await db.projects.toArray())[0].data.id;
        const roster = await makeRoster({ planId: id, epoch: 1, planName: 'x', owner: 'x', admins: [] }, key);
        expect(await acceptRoster(key.publicKey, roster)).toEqual({ projectId: id, admin: false, firstKey: false });
        expect(await readRecord(id)).toBeNull();
    });

    it('lets a removed admin only pass on what others signed', async () => {
        const first = await adminWithPlan();
        await confirmSecondAdmin(first);
        const key = (await deviceKey()).publicKey;
        await on('admin');
        await removeAdmin(planId, key);
        await edit(planId, put(marker('a', 'Von A')));
        const after = await send(planId);
        await on('second');
        const offer = await makeOffer(await received(after));
        expect(offer.decision.kind).toBe('update');
        await applyBundle(offer.bundle, 'accept');
        await edit(planId, put(marker('b', 'Eigenmächtig')));
        expect(await sendState(planId)).toMatchObject({ role: 'forward', needsConfirmation: true, outdated: true });
        expect(await send(planId)).toEqual(after);
    });

    it('accepts no list of admins signed by somebody else, and no foreign plan id', async () => {
        const first = await adminWithPlan();
        await on('stranger');
        const key = await deviceKey();
        const fake = await makeRoster({ planId, epoch: 99, planName: 'x', owner: 'x', admins: [{ key: key.publicKey, name: 'x' }] }, key);
        const root = (await received(first)).seal!.root;
        await expect(openReceived(packEnvelope({ kind: 'roster', root, roster: fake.block }))).rejects.toThrow('relay-signature');
        const bundle = await packBundle({ planId, revision: Date.now() + 10, signedAt: new Date().toISOString(), by: '', seen: {}, project: sendable(buildMahlwinkelProject('de')), signing: { key, root, roster: fake } });
        await expect(received(bundle.bytes)).rejects.toThrow('relay-signature');
        const alone = await packBundle({ planId, revision: Date.now() + 10, signedAt: new Date().toISOString(), by: '', seen: {}, project: sendable(buildMahlwinkelProject('de')), signing: { key, root, roster: null } });
        await on('viewer');
        await applyBundle(await received(first), 'accept');
        expect((await makeOffer(await received(alone.bytes))).decision).toEqual({ kind: 'copy', because: 'not-admin' });
    });
});

describe('relay and live', () => {
    it('tells a live viewer when the signed state they pass on is older than their plan', async () => {
        const first = await adminWithPlan();
        await on('viewer');
        await applyBundle(await received(first), 'accept');
        await db.liveLinks.put({ projectId: planId, remoteId: 'remote', role: 'viewer', backend: 'loopback', lastSeq: 5, name: 'x', userId: 'u' });
        expect(await sendState(planId)).toMatchObject({ role: 'forward', outdated: false });
        // What the network brings after the scan.
        await edit(planId, put(marker('net', 'Aus dem Netz')));
        expect(await sendState(planId)).toMatchObject({ role: 'forward', outdated: true });
        expect(await send(planId)).toEqual(first);
    });

    it('refuses a code that is behind what the network already brought', async () => {
        await adminWithPlan();
        const key = await deviceKey();
        const plan = await loadProject(planId);
        const make = (seq: number, q: number) => packBundle({ planId, revision: Date.now(), signedAt: new Date().toISOString(), by: '', live: { r: 'remote', seq, q }, seen: {}, project: sendable(put(marker('n', 'Neu'))(plan)), signing: { key, root: key.publicKey, roster: null } });
        const behind = await make(10, 0);
        const ahead = await make(30, 2);
        await on('viewer');
        await saveProject({ ...plan, id: 'local' });
        await db.liveLinks.put({ projectId: 'local', remoteId: 'remote', role: 'viewer', backend: 'loopback', lastSeq: 20, name: 'x', userId: 'u' });
        expect((await makeOffer(await received(behind.bytes))).decision).toEqual({ kind: 'older', because: 'live', since: null });
        const offer = await makeOffer(await received(ahead.bytes));
        expect(offer.projectId).toBe('local');
        // No key is remembered yet: the dialog has to say that this one will be.
        expect(offer.pinned).toBeNull();
        expect(offer.decision.kind).toBe('update');
    });
});

describe('relay without a signature or without pictures', () => {
    it('shows a plan the user does not lead unsigned and remembers nothing about it', async () => {
        await on('someone');
        const project = buildMahlwinkelProject('de');
        await saveProject(project);
        const { bundle } = await prepareSend(project.id, true);
        expect(bundle.seal).toBeNull();
        expect(await readRecord(project.id)).toBeNull();
        await expect(prepareSend(project.id)).rejects.toThrow('relay-claim');
        await on('viewer');
        expect((await makeOffer(await received(bundle.bytes))).decision).toEqual({ kind: 'copy', because: 'unsigned' });
    });

    it('names the image maps that did not travel and still takes the plan over', async () => {
        await on('admin');
        const project = buildMahlwinkelProject('de');
        planId = project.id;
        const corners: [[number, number], [number, number], [number, number], [number, number]] = [[11.8, 52.4], [11.81, 52.4], [11.81, 52.39], [11.8, 52.39]];
        await saveProject({ ...project, images: [{ id: 'img1', name: 'Luftbild Kaserne', asset: 'a'.repeat(64), mime: 'image/png', width: 800, height: 600, corners, opacity: 1, visible: true }] as unknown as Project['images'] });
        await claimPlan(planId);
        const bytes = await send(planId);
        await on('viewer');
        const offer = await makeOffer(await received(bytes));
        expect(offer.missing.maps).toEqual(['Luftbild Kaserne']);
        await applyBundle(offer.bundle, 'accept');
        expect((await loadProject(planId)).images.map((image) => image.name)).toEqual(['Luftbild Kaserne']);
    });
});

describe('relay content', () => {
    it('does not count rounding as a change and keeps objects', () => {
        const plan = put(marker('m', 'x'))(buildMahlwinkelProject('de'));
        const sent = JSON.parse(JSON.stringify(sendable(plan))) as Project;
        expect(summarize(plan, sent)).toMatchObject({ added: 0, changed: 0, removed: 0 });
        expect(takeOver(plan, sent).elements.every((e, i) => e === plan.elements[i])).toBe(true);
        expect(rounded(1.23456789)).toBe(1.234568);
    });

    it('names files so that Chrome shares them, and recognises them again', async () => {
        const { blob, filename } = relayFile(packEnvelope({ kind: 'key', json: new TextEncoder().encode(toBase64(bytes(20))) }), { name: 'Düsterwald 24' });
        expect(filename).toBe('Dusterwald-24-stand.astac.txt');
        expect(await isRelayFile(blob)).toBe(true);
        expect(await isRelayFile(new Blob(['PK\u0003\u0004 something else']))).toBe(false);
        const chrome = 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
        const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1';
        const plan = new File(['x'], 'plan.astac', { type: 'application/x-astac' });
        expect([shareable(plan, chrome).name, shareable(plan, chrome).type]).toEqual(['plan.astac.txt', 'text/plain']);
        expect(shareable(plan, safari)).toBe(plan);
        const picture = new File(['x'], 'karte.png', { type: 'image/png' });
        expect(shareable(picture, chrome)).toBe(picture);
    });
});
