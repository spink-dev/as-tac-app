import { mergeEntity, mergeOrder, sameValue, setPath, clashParts, type FieldClash } from '../live/merge';
import { metaOf, repairReferences } from '../store/diff';
import { ProjectSchema, SYNCED_COLLECTIONS, type Project, type SyncedCollection } from '../model/schema';
import { validEntity } from '../model/validate';
import { sha256Hex } from '../storage/assets';

/**
 * What of a plan is passed on, and how two states of it are compared and combined.
 * Coordinates travel with 6 decimals (about 10 cm), so comparisons round first: a rounding is not a change.
 */
const PLACES = 1e6;

export function rounded<T>(value: T): T {
    if (typeof value === 'number') {
        return (Number.isInteger(value) ? value : Math.round(value * PLACES) / PLACES) as T;
    }
    if (Array.isArray(value)) {
        return value.map(rounded) as T;
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, rounded(item)])) as T;
    }
    return value;
}

/** The plan as it is sent: own recorded paths stay on the device, pictures are named but not included. */
export function sendable(project: Project): Project {
    return rounded({ ...project, tracks: [] });
}

/** Equal content gives an equal hash, whatever was only viewed, recorded or saved. */
export async function contentHash(project: Project): Promise<string> {
    const content = { ...metaOf(project), ...Object.fromEntries(SYNCED_COLLECTIONS.map((name) => [name, project[name]])) };
    const sorted = JSON.stringify(rounded(content), (_key, v) => (v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v));
    return sha256Hex(sorted);
}

type Item = { id: string };
const listOf = (project: Project, collection: SyncedCollection) => project[collection] as Item[];

export interface ChangeSummary {
    added: number;
    changed: number;
    removed: number;
    /** Names of what changed, most relevant first, for a short list. */
    names: { kind: 'added' | 'changed' | 'removed'; name: string }[];
}

function nameOf(item: unknown): string {
    const value = item as { label?: string; name?: string; text?: string };
    return (value.label || value.name || value.text || '').slice(0, 60);
}

/** What `after` has that `before` does not, object by object (plan name and settings count as one). */
export function summarize(before: Project, after: Project): ChangeSummary {
    const out: ChangeSummary = { added: 0, changed: 0, removed: 0, names: [] };
    const note = (kind: 'added' | 'changed' | 'removed', item: unknown) => {
        out[kind] += 1;
        const name = nameOf(item);
        if (name) {
            out.names.push({ kind, name });
        }
    };
    for (const collection of ['elements', 'teams', 'phases', 'images', 'layers', 'drawings', 'log'] as const) {
        const old = new Map(listOf(before, collection).map((item) => [item.id, item]));
        for (const item of listOf(after, collection)) {
            const was = old.get(item.id);
            old.delete(item.id);
            if (!was) {
                note('added', item);
            } else if (was !== item && !sameValue(rounded(was), rounded(item))) {
                note('changed', item);
            }
        }
        old.forEach((item) => note('removed', item));
    }
    if (!sameValue(rounded(metaOf(before)), rounded(metaOf(after)))) {
        out.changed += 1;
    }
    return out;
}

/**
 * `theirs` as the new state of my copy: my recorded paths and map view stay, and what did not
 * change keeps its object, so the map only redraws what is new.
 */
export function takeOver(mine: Project, theirs: Project): Project {
    const next: Project = { ...theirs, id: mine.id, createdAt: mine.createdAt, tracks: mine.tracks, view: mine.view };
    for (const collection of SYNCED_COLLECTIONS) {
        const old = new Map(listOf(mine, collection).map((item) => [item.id, item]));
        (next as unknown as Record<string, Item[]>)[collection] = listOf(theirs, collection).map((item) => {
            const was = old.get(item.id);
            return was && sameValue(rounded(was), rounded(item)) ? was : item;
        });
    }
    if (sameValue(rounded(mine.settings), rounded(theirs.settings))) {
        next.settings = mine.settings;
    }
    if (mine.event && sameValue(mine.event, theirs.event)) {
        next.event = mine.event;
    }
    return next;
}

export interface PlanMerge {
    project: Project;
    /** Objects changed on both sides in ways that do not fit together. */
    clashes: number;
    clashNames: string[];
}

function settle(merged: unknown, clashes: FieldClash[], mine: unknown, keepMine: boolean, valid: (value: unknown) => boolean): unknown {
    if (!keepMine || clashes.length === 0) {
        return merged;
    }
    let out = merged;
    for (const part of clashes.flatMap(clashParts)) {
        out = setPath(out, part.path, part.mine ?? undefined) ?? null;
    }
    return out === null || valid(out) ? out : mine;
}

/**
 * My changes and theirs since `base`, combined. Where both changed the same thing, `keepMine`
 * decides; the number of such places is returned so nobody is surprised.
 */
export function mergePlans(base: Project, mine: Project, theirs: Project, keepMine: boolean): PlanMerge {
    const next: Project = { ...mine };
    let clashes = 0;
    const clashNames: string[] = [];
    for (const collection of SYNCED_COLLECTIONS) {
        const [from, own, other] = [base, mine, theirs].map((project) => new Map(listOf(project, collection).map((item) => [item.id, item])));
        const valid = (value: unknown) => validEntity(collection, value);
        const kept = new Map<string, Item>();
        for (const id of new Set([...other.keys(), ...own.keys()])) {
            const mineRaw = own.get(id);
            const mineNow = mineRaw ? rounded(mineRaw) : null;
            const result = mergeEntity(from.get(id) ?? null, mineNow, other.get(id) ?? null, valid, { collection });
            if (result.clashes.length > 0) {
                clashes += 1;
                clashNames.push(nameOf(mineRaw ?? other.get(id)) || id);
            }
            const settled = settle(result.merged, result.clashes, mineNow, keepMine, valid);
            if (settled) {
                kept.set(id, mineRaw && sameValue(settled, mineNow) ? mineRaw : settled as Item);
            }
        }
        const ids = (project: Project) => listOf(project, collection).map((item) => item.id);
        const order = mergeOrder(ids(base), ids(mine), ids(theirs));
        const listed = new Set(order.merged);
        (next as unknown as Record<string, Item[]>)[collection] = [...order.merged, ...[...kept.keys()].filter((id) => !listed.has(id))]
            .flatMap((id) => kept.get(id) ?? []);
    }
    const metaMine = rounded(metaOf(mine));
    const validMeta = (value: unknown) => validEntity('meta', value);
    const meta = mergeEntity(rounded(metaOf(base)), metaMine, rounded(metaOf(theirs)), validMeta, { collection: 'meta' });
    clashes += meta.clashes.length > 0 ? 1 : 0;
    const settled = (settle(meta.merged, meta.clashes, metaMine, keepMine, validMeta) ?? metaMine) as ReturnType<typeof metaOf>;
    if (!sameValue(settled, metaMine)) {
        next.name = settled.name;
        next.areaId = settled.areaId;
        next.event = settled.event ?? undefined;
        next.settings = settled.settings;
    }
    // Lists are new arrays here, so references can be repaired in place.
    repairReferences(next);
    const parsed = ProjectSchema.safeParse(next);
    if (!parsed.success) {
        console.warn('relay: merged plan is not valid', parsed.error.issues.slice(0, 5));
        throw new Error('relay-merge');
    }
    return { project: next, clashes, clashNames };
}
