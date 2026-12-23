import { bundledArea, ensureArea, hasArea } from '../areas/store';
import { duplicateProject, uid } from '../model/factory';
import { MAX, type Project } from '../model/schema';
import { assetState } from '../storage/assets';
import { db } from '../storage/db';
import { flushNow, saveProject } from '../storage/projects';
import { useProject } from '../store/project';
import { t } from '../../i18n';
import { openReceived, type Bundle, type Roster } from './bundle';
import { contentHash, mergePlans, summarize, takeOver, type ChangeSummary } from './content';
import { currentRoster, decide, type Decision } from './decide';
import { existingKey, sameBytes } from './keys';
import { findLocal, includes, knownBy, mergeSeen, pushHistory, rosterOf, writeRecord, type LocalPlan, type RelayRecord } from './records';

export interface Missing {
    /** Image maps this phone does not have. */
    maps: string[];
    /** Team logos and attachments, by number. */
    other: number;
    /** The plan's offline base map is not on this phone. */
    area: boolean;
}

/** Everything the result screen shows, worked out without changing anything. */
export interface Offer {
    bundle: Bundle;
    decision: Decision;
    projectId: string | null;
    /** Compared with my copy; `null` without one. */
    changes: ChangeSummary | null;
    /** Only for `merge`: number and names of places both sides changed. */
    clashes: { count: number; names: string[] };
    missing: Missing;
    /** The local plan syncs live and is closed: it has to be open so the changes reach the server too. */
    openFirst: boolean;
    /** The owner's key this phone remembers for the plan. */
    pinned: Uint8Array | null;
}

/** Whether the plan's map works here. A field that ships with the app (Mahlwinkel) is put in place at once, also offline. */
export async function areaThere(id: string): Promise<boolean> {
    if (await hasArea(id)) {
        return true;
    }
    const file = bundledArea(id)?.file;
    try {
        return Boolean(file && typeof caches !== 'undefined' && await caches.match(file, { ignoreSearch: true }) && await ensureArea(id));
    } catch (error) {
        console.warn('relay: map of the plan', error);
        return false;
    }
}

export async function missingParts(project: Project): Promise<Missing> {
    const maps: string[] = [];
    for (const image of project.images) {
        if (await assetState(image.asset) !== 'ok') {
            maps.push(image.name);
        }
    }
    const others = new Set([...project.teams.flatMap((team) => team.logoAsset ?? []), ...project.elements.flatMap((element) => element.attachments?.map((a) => a.asset) ?? [])]);
    let other = 0;
    for (const hash of others) {
        other += await assetState(hash) === 'ok' ? 0 : 1;
    }
    return { maps, other, area: project.areaId !== null && !(await areaThere(project.areaId)) };
}

async function merged(bundle: Bundle, base: Uint8Array, local: LocalPlan, keepMine: boolean) {
    const from = await openReceived(base);
    if (from.kind !== 'plan') {
        throw new Error('relay-merge');
    }
    return mergePlans(from.project, local.project, bundle.project, keepMine);
}

async function look(bundle: Bundle, keepMine: boolean) {
    const { record, local } = await findLocal(bundle.planId, bundle.live?.r);
    const decision = await decide(bundle, record, local);
    const result = local && decision.kind === 'merge' ? await merged(bundle, decision.base.bytes, local, keepMine) : null;
    return { record, local, decision, result };
}

export async function makeOffer(bundle: Bundle, keepMine = true): Promise<Offer> {
    const { record, local, decision, result } = await look(bundle, keepMine);
    // A newer list of admins counts even when the plan with it does not.
    const roster = record && bundle.seal && sameBytes(record.root, bundle.seal.root) ? await currentRoster(bundle, record) : null;
    if (record && roster && roster === bundle.roster) {
        await writeRecord({ ...record, roster: roster.block });
    }
    return {
        bundle, decision, projectId: local?.projectId ?? null,
        changes: local ? summarize(local.project, result?.project ?? bundle.project) : null,
        clashes: { count: result?.clashes ?? 0, names: result?.clashNames ?? [] },
        missing: await missingParts(bundle.project),
        openFirst: Boolean(local && !local.open && local.link && local.link.role !== 'viewer'),
        pinned: record?.root ?? null,
    };
}

/** Write a new state into my plan: into the open one as an ordinary change, else into the store. */
async function commit(local: LocalPlan, next: Project): Promise<void> {
    if (!local.open) {
        await saveProject(next);
        return;
    }
    const viewing = Boolean(useProject.getState().readOnly);
    useProject.getState().mutate(t('relay.historyLabel'), (draft) => {
        const target = draft as unknown as Record<string, unknown>;
        for (const [key, value] of Object.entries({ ...next, event: next.event })) {
            if (key !== 'tracks' && key !== 'view' && target[key] !== value) {
                target[key] = value;
            }
        }
    }, viewing ? { remote: true } : {});
    const now = useProject.getState().project;
    if (now?.id !== next.id || await contentHash(now) !== await contentHash(next)) {
        throw new Error('relay-apply');
    }
    if (!(await flushNow())) {
        throw new Error('relay-storage');
    }
    if (local.link?.role === 'viewer') {
        const { requestFullResync } = await import('../live/session');
        await requestFullResync(local.projectId);
    }
}

function recordFor(bundle: Bundle, projectId: string, old: RelayRecord | null, roster: Roster | null, hash: string, how: 'replaced' | 'combined'): RelayRecord {
    const contains = (item: { signer: string; revision: number }) => how === 'combined' || includes(bundle, item);
    return {
        projectId,
        planId: bundle.planId,
        remoteId: bundle.live?.r ?? old?.remoteId,
        role: old?.role ?? 'received',
        root: old?.root ?? bundle.seal!.root,
        rootName: old?.rootName || (sameBytes(bundle.seal!.root, bundle.seal!.signer) ? bundle.by : roster?.owner ?? ''),
        pinnedAt: old?.pinnedAt ?? new Date().toISOString(),
        roster: roster?.block ?? null,
        revision: bundle.revision,
        signer: bundle.signer!,
        signedAt: bundle.signedAt,
        by: bundle.by,
        live: bundle.live,
        // After replacing, only what the new state contains is known; what was dropped may come again.
        seen: how === 'combined' && old ? mergeSeen(bundle.seen, knownBy(old)) : bundle.seen,
        hash,
        history: pushHistory(old?.history ?? [], bundle, contains),
    };
}

export type ApplyMode =
    /** As offered: new plan, update, or merge. */
    | 'accept'
    /** Replace my version; it is kept as a separate plan. */
    | 'replace'
    /** Open next to mine, without any tie to it. */
    | 'copy';

export interface Applied {
    projectId: string;
    changes: ChangeSummary | null;
    /** Name of the plan that keeps my previous version. */
    backup: string | null;
    copy: boolean;
}

const suffixed = (name: string, suffix: string) => `${name.slice(0, MAX.projectName - suffix.length - 1)} ${suffix}`;

/** Take a received plan over. Decided anew at this moment: my plan may have changed since the scan. */
export async function applyBundle(bundle: Bundle, mode: ApplyMode, keepMine = true): Promise<Applied> {
    const { record, local, decision, result } = await look(bundle, keepMine);
    if (mode === 'copy') {
        const copy = duplicateProject(bundle.project, suffixed(bundle.project.name, t('relay.copySuffix')));
        await saveProject(copy);
        return { projectId: copy.id, changes: null, backup: null, copy: true };
    }
    const allowed = mode === 'replace' ? decision.kind === 'choose' : decision.kind === 'new' || decision.kind === 'update' || decision.kind === 'merge';
    if (!allowed) {
        throw new Error('relay-changed');
    }
    const roster = await currentRoster(bundle, record);
    if (!local) {
        const wanted = record?.projectId ?? bundle.project.id;
        const project = { ...bundle.project, id: await db.projects.get(wanted) ? uid('plan_') : wanted };
        await saveProject(project);
        // A plan this device once owned stays its own.
        await writeRecord(recordFor(bundle, project.id, record, roster, await contentHash(project), 'replaced'));
        return { projectId: project.id, changes: null, backup: null, copy: false };
    }
    if (!local.open && local.link && local.link.role !== 'viewer') {
        throw new Error('relay-open-first');
    }
    let backup: string | null = null;
    if (mode === 'replace') {
        const kept = duplicateProject(local.project, suffixed(local.project.name, t('relay.backupSuffix')));
        await saveProject(kept);
        backup = kept.name;
    }
    const next = result ? result.project : takeOver(local.project, bundle.project);
    const changes = summarize(local.project, next);
    await commit(local, next);
    const own = record ?? (local.link?.role === 'admin' || local.link?.role === 'owner' ? { role: 'admin' as const } : null);
    const saved = recordFor(bundle, local.projectId, record, roster, await contentHash(result ? bundle.project : next), result ? 'combined' : 'replaced');
    await writeRecord({ ...saved, role: own?.role ?? 'received' });
    if (!own && local.open && !useProject.getState().readOnly) {
        useProject.getState().setReadOnly('viewer');
    }
    return { projectId: local.projectId, changes, backup, copy: false };
}

/** The owner's answer to my key: from now on this device signs the plan as an admin. */
export async function acceptRoster(root: Uint8Array, roster: Roster): Promise<{ projectId: string; admin: boolean; firstKey: boolean }> {
    const { record, local } = await findLocal(roster.planId, roster.remoteId);
    if (!local) {
        throw new Error('relay-no-plan');
    }
    if (record && !sameBytes(record.root, root)) {
        throw new Error('relay-other-key');
    }
    const known = record ? await rosterOf(record) : null;
    if (known && known.epoch > roster.epoch) {
        throw new Error('relay-old-roster');
    }
    const key = await existingKey();
    const admin = Boolean(key && roster.admins.some((item) => sameBytes(item.key, key.publicKey)));
    if (!record && !admin) {
        // Nothing here concerns this device: do not remember a key because of it.
        return { projectId: local.projectId, admin, firstKey: false };
    }
    const base: RelayRecord = record ?? {
        projectId: local.projectId, planId: roster.planId, remoteId: roster.remoteId, role: 'received', root, rootName: roster.owner, pinnedAt: new Date().toISOString(),
        roster: null, revision: 0, signer: '', signedAt: '', by: '', seen: {}, hash: '', history: [],
    };
    await writeRecord({ ...base, roster: roster.block, role: base.role === 'owner' ? 'owner' : admin ? 'admin' : base.role });
    if (admin && local.open && local.link?.role !== 'viewer' && useProject.getState().readOnly === 'viewer') {
        useProject.getState().setReadOnly(false);
    }
    return { projectId: local.projectId, admin, firstKey: record === null };
}

