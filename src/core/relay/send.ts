import { flushNow } from '../storage/projects';
import type { Project } from '../model/schema';
import { useProject } from '../store/project';
import { makeRoster, MAX_ADMINS, openReceived, packBundle, packKey, signerIdOf, withRoster, type Bundle, type Roster } from './bundle';
import { contentHash, sendable } from './content';
import { signerAllowed } from './decide';
import { deviceKey, existingKey, ownName, sameBytes, type SigningKey } from './keys';
import { knownBy, localPlan, mergeSeen, pushHistory, rosterOf, writeRecord, type LocalPlan, type RelayRecord } from './records';

/** What this device can pass on of a plan. */
export type SendRole =
    /** Signs as the owner. */
    | 'owner'
    /** Signs as an admin the owner confirmed. */
    | 'admin'
    /** Passes on a signed state exactly as received. */
    | 'forward'
    /** Never passed on from here: the user has to say first whether the plan is theirs. */
    | 'claim'
    /** Nobody vouches for it: receivers can only open it as a separate copy. */
    | 'unsigned';

export interface SendState {
    role: SendRole;
    /** An admin of the live plan whose key the owner has not confirmed yet. */
    needsConfirmation: boolean;
    /** Only a signed state can be passed on, and the plan here has moved on since (live, or own changes). */
    outdated: boolean;
    record: RelayRecord | null;
    roster: Roster | null;
    local: LocalPlan;
}

function openPlanId(): string {
    const project = useProject.getState().project;
    if (!project) {
        throw new Error('no-project');
    }
    return project.id;
}

export async function sendState(projectId = openPlanId()): Promise<SendState> {
    const local = await localPlan(projectId);
    if (!local) {
        throw new Error('missing');
    }
    const { record, link } = local;
    const roster = record ? await rosterOf(record) : null;
    const base = { record, roster, local, needsConfirmation: false, outdated: false };
    const key = await existingKey();
    if (record) {
        if (record.role === 'owner' && key && sameBytes(key.publicKey, record.root)) {
            return { ...base, role: 'owner' };
        }
        if (record.role === 'admin' && key && roster?.admins.some((admin) => sameBytes(admin.key, key.publicKey))) {
            return { ...base, role: 'admin' };
        }
        const waiting = record.role !== 'received' || link?.role === 'admin' || link?.role === 'owner';
        const forward = record.revision > 0;
        return { ...base, role: forward ? 'forward' : 'unsigned', needsConfirmation: waiting, outdated: forward && await contentHash(local.project) !== record.hash };
    }
    if (link && link.role !== 'owner') {
        return { ...base, role: 'unsigned', needsConfirmation: link.role === 'admin' };
    }
    return { ...base, role: 'claim' };
}

/** The user says this is their plan: this device's key becomes the plan's owner key. */
export async function claimPlan(projectId = openPlanId()): Promise<void> {
    const state = await sendState(projectId);
    if (state.role !== 'claim') {
        return;
    }
    const key = await deviceKey();
    await writeRecord({
        projectId, planId: projectId, remoteId: state.local.link?.remoteId, role: 'owner', root: key.publicKey, rootName: ownName(), pinnedAt: new Date().toISOString(),
        roster: null, revision: 0, signer: await signerIdOf(key.publicKey), signedAt: '', by: ownName(), seen: {}, hash: '', history: [],
    });
}

async function signNow(state: SendState, key: SigningKey, project: Project, hash: string): Promise<Bundle> {
    const record = state.record!;
    const signer = await signerIdOf(key.publicKey);
    const seen = knownBy(record);
    const now = Date.now();
    const bundle = await packBundle({
        planId: record.planId,
        revision: Math.max(now, ...Object.values(seen).map((revision) => revision + 1)),
        signedAt: new Date(now).toISOString(),
        by: ownName(),
        live: state.local.live ?? undefined,
        seen: mergeSeen(seen, {}),
        project: sendable(project),
        signing: { key, root: record.root, roster: state.roster },
    });
    await writeRecord({
        ...record, remoteId: state.local.link?.remoteId ?? record.remoteId, revision: bundle.revision, signer, signedAt: bundle.signedAt, by: bundle.by, live: bundle.live,
        seen: bundle.seen, hash, history: pushHistory(record.history, bundle),
    });
    return bundle;
}

/**
 * The bytes to show or save. An unchanged plan is not signed again: the same bytes keep a phone
 * that is scanning right now on track, and everybody holds the same state. `unsigned`: for a plan
 * the user does not lead.
 */
export async function prepareSend(projectId = openPlanId(), unsigned = false): Promise<{ bundle: Bundle; state: SendState }> {
    if (useProject.getState().project?.id === projectId) {
        await flushNow();
    }
    const state = await sendState(projectId);
    const { record, roster, local } = state;
    if (state.role === 'claim' && !unsigned) {
        throw new Error('relay-claim');
    }
    const stored = async (): Promise<Bundle | null> => {
        const bytes = record?.history[0]?.bytes;
        const bundle = bytes ? await openReceived(bytes) : null;
        return bundle?.kind === 'plan' ? bundle : null;
    };
    if (state.role === 'forward') {
        const bundle = await stored();
        if (bundle) {
            // The newest list of admins travels along, unless it no longer covers this signer.
            return { bundle: roster && signerAllowed(bundle, roster) ? withRoster(bundle, roster) : bundle, state };
        }
    }
    if (state.role === 'owner' || state.role === 'admin') {
        const hash = await contentHash(local.project);
        if (hash === record!.hash) {
            const bundle = await stored();
            if (bundle && signerAllowed(bundle, roster)) {
                return { bundle: roster ? withRoster(bundle, roster) : bundle, state };
            }
        }
        return { bundle: await signNow(state, await deviceKey(), local.project, hash), state };
    }
    const now = Date.now();
    return {
        bundle: await packBundle({
            planId: record?.planId ?? local.link?.remoteId ?? projectId, revision: now, signedAt: new Date(now).toISOString(), by: ownName(),
            live: local.live ?? undefined, seen: {}, project: sendable(local.project), signing: null,
        }),
        state,
    };
}

/* ------------------------------------------------------------------ admins */

/** Shown to the owner, who confirms it in person. */
export async function myKeyCode(): Promise<Uint8Array> {
    return packKey((await deviceKey()).publicKey, ownName());
}

async function changeRoster(projectId: string, change: (admins: Roster['admins']) => Roster['admins']): Promise<Roster> {
    const state = await sendState(projectId);
    if (state.role !== 'owner' || !state.record) {
        throw new Error('relay-not-owner');
    }
    const admins = change(state.roster?.admins ?? []);
    if (admins.length > MAX_ADMINS) {
        throw new Error('relay-too-many');
    }
    const roster = await makeRoster({
        planId: state.record.planId, remoteId: state.local.link?.remoteId ?? state.record.remoteId, epoch: (state.roster?.epoch ?? 0) + 1,
        planName: state.local.project.name, owner: ownName(), admins,
    }, await deviceKey());
    await writeRecord({ ...state.record, roster: roster.block });
    return roster;
}

export function addAdmin(projectId: string, key: Uint8Array, name: string): Promise<Roster> {
    return changeRoster(projectId, (admins) => [...admins.filter((admin) => !sameBytes(admin.key, key)), { key, name }]);
}

/** Takes effect on another phone once it receives anything signed after this. */
export function removeAdmin(projectId: string, key: Uint8Array): Promise<Roster> {
    return changeRoster(projectId, (admins) => admins.filter((admin) => !sameBytes(admin.key, key)));
}
