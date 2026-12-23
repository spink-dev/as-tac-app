import type { Bundle, Roster } from './bundle';
import { sameBytes } from './keys';
import { contentHash } from './content';
import { highest, includes, knownBy, rosterOf, type HistoryItem, type LocalPlan, type RelayRecord } from './records';

/** A state dated further ahead than this comes from a phone with a wrong clock (or a trick). */
const MAX_AHEAD = 24 * 3600 * 1000;

export type Decision =
    /** No such plan here. `known`: the key was pinned before (the plan had been deleted). */
    | { kind: 'new'; known: boolean }
    | { kind: 'same' }
    | { kind: 'older'; because: 'state' | 'live'; since: string | null }
    /** Mine is untouched: the newer state replaces it. */
    | { kind: 'update' }
    /** I changed something since `base`: both sides are combined. */
    | { kind: 'merge'; base: HistoryItem }
    /** Combining is not possible: replace (mine is kept as a copy) or open separately. */
    | { kind: 'choose'; because: 'no-base' | 'diverged' }
    /** Never touches my plan. */
    | { kind: 'copy'; because: 'unsigned' | 'other-key' | 'not-admin' | 'future' };

/** Whether the key that signed counts for this plan, by the newest list of admins known here. */
export function signerAllowed(bundle: Bundle, roster: Roster | null): boolean {
    const { seal } = bundle;
    return Boolean(seal) && (sameBytes(seal!.signer, seal!.root) || Boolean(roster?.admins.some((admin) => sameBytes(admin.key, seal!.signer))));
}

export async function currentRoster(bundle: Bundle, record: RelayRecord | null): Promise<Roster | null> {
    const known = record && sameBytes(record.root, bundle.seal?.root) ? await rosterOf(record) : null;
    return highest(known, bundle.roster);
}

export type Relation = 'same' | 'newer' | 'older' | 'diverged';

/**
 * How a received state relates to the one held. Not by clock alone: a state is newer when it
 * contains the other one (its signer had seen it, or the server had). Two states made independently
 * of each other are `diverged`.
 */
export function relate(bundle: Bundle, record: RelayRecord): Relation {
    const mine = knownBy(record);
    if (bundle.signer === record.signer) {
        return bundle.revision === record.revision ? 'same' : bundle.revision > record.revision ? 'newer' : 'older';
    }
    if (includes(bundle, record)) {
        return 'newer';
    }
    if ((mine[bundle.signer ?? ''] ?? 0) >= bundle.revision) {
        return 'older';
    }
    if (bundle.live && record.live && bundle.live.r === record.live.r && bundle.live.seq !== record.live.seq) {
        const ahead = bundle.live.seq > record.live.seq;
        // The one behind on the server is contained in the other, unless it holds unsent changes.
        if ((ahead ? record.live.q : bundle.live.q) === 0) {
            return ahead ? 'newer' : 'older';
        }
    }
    return 'diverged';
}

/** What may happen with a received plan. Changes nothing. */
export async function decide(bundle: Bundle, record: RelayRecord | null, local: LocalPlan | null, now = Date.now()): Promise<Decision> {
    if (!bundle.seal) {
        return { kind: 'copy', because: 'unsigned' };
    }
    if (record && !sameBytes(record.root, bundle.seal.root)) {
        return { kind: 'copy', because: 'other-key' };
    }
    if (!signerAllowed(bundle, await currentRoster(bundle, record))) {
        return { kind: 'copy', because: 'not-admin' };
    }
    if (bundle.revision > now + MAX_AHEAD) {
        return { kind: 'copy', because: 'future' };
    }
    if (!local) {
        return { kind: 'new', known: Boolean(record) };
    }
    const mine = await contentHash(local.project);
    // A live viewer's copy only ever holds what the server sent.
    const liveViewer = local.link?.role === 'viewer';
    const sameLive = local.live && bundle.live?.r === local.live.r ? local.live : null;
    const behindLive = sameLive !== null && sameLive.seq > bundle.live!.seq;
    if (!record || record.revision === 0) {
        if (mine === await contentHash(bundle.project)) {
            return { kind: 'update' };
        }
        if (behindLive && bundle.live!.q === 0) {
            return { kind: 'older', because: 'live', since: null };
        }
        if (sameLive && !behindLive && sameLive.q === 0) {
            return { kind: 'update' };
        }
        return { kind: 'choose', because: behindLive ? 'diverged' : 'no-base' };
    }
    const relation = relate(bundle, record);
    if (relation === 'same') {
        return { kind: 'same' };
    }
    if (relation === 'older') {
        return { kind: 'older', because: 'state', since: record.signedAt };
    }
    if (behindLive && bundle.live!.q === 0) {
        return { kind: 'older', because: 'live', since: record.signedAt };
    }
    if ((mine === record.hash || liveViewer) && relation === 'newer' && !behindLive) {
        return { kind: 'update' };
    }
    if (record.role !== 'received' && !liveViewer) {
        const base = record.history.find((item) => includes(bundle, item));
        if (base) {
            return { kind: 'merge', base };
        }
    }
    if (relation === 'diverged' && bundle.revision < record.revision) {
        return { kind: 'older', because: 'state', since: record.signedAt };
    }
    return { kind: 'choose', because: 'diverged' };
}
