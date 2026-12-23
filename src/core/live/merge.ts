import type { DiffCollection } from '../store/diff';

/**
 * Three-way merge of plan objects: what I changed plus what a partner changed since the state both
 * started from. Pure functions, no store, no network. Rule everywhere: when both changed the same
 * thing, the partner's value (already on the server) stays in `merged` and mine comes back as a
 * clash. A change of mine is therefore always in the result or in the list, never just gone.
 */

export type Path = string[];

export interface ClashPart {
    /** Field path from the object; items of lists with ids (attachments) are addressed by id. `[]` = the whole object. */
    path: Path;
    base: unknown;
    mine: unknown;
    theirs: unknown;
}

export interface FieldClash extends ClashPart {
    /** Fields that only make sense together with this one (an image map's corners and its alignment). */
    with?: ClashPart[];
}

export interface MergeResult {
    merged: unknown;
    clashes: FieldClash[];
}

export interface MergeOptions {
    collection?: DiffCollection | 'meta';
    /** Values I sent whose reply got lost: when the server holds one of them, that is my own older value, not a clash. */
    alts?: unknown[];
    /** The server is more than one version ahead: one of `alts` may have landed and a partner gone on from it. */
    wentOn?: boolean;
}

type Obj = Record<string, unknown>;

/** Taken whole or not at all: half of one position and half of another is a place nobody meant. */
const ATOMIC = new Set(['pos', 'start', 'end', 'center', 'labelPos', 'corners', 'controlPoints', 'fit', 'camera', 'event']);
/** Fields that belong together: any two-sided change is one clash (an alignment is one decision). */
const STRICT_GROUPS = [['corners', 'controlPoints', 'fit']];
/** Merged one by one, but once one of them clashes the others follow the same side. */
const LOOSE_GROUPS = [['start', 'end'], ['shape', 'labelPos']];

function isObject(value: unknown): value is Obj {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stable(value: unknown): string {
    return JSON.stringify(value ?? null, (_key, v) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
}

/** Same content, whatever the key order; absent and `null` count as the same. */
export function sameValue(a: unknown, b: unknown): boolean {
    return a === b || stable(a) === stable(b);
}

function itemsById(value: unknown): { id: string }[] | null {
    if (value === undefined || value === null) {
        return [];
    }
    return Array.isArray(value) && value.every((item) => isObject(item) && typeof item.id === 'string') ? value as { id: string }[] : null;
}

/* ---- point lists ---- */

interface Hunk {
    from: number;
    to: number;
    items: string[];
}

const LCS_LIMIT = 4_000_000;

/** Edits that turn `a` into `b`: stretches [from, to) of `a` replaced by `items`. `null`: too large to compare. */
function hunks(a: string[], b: string[]): Hunk[] | null {
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) {
        head += 1;
    }
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
        tail += 1;
    }
    const x = a.slice(head, a.length - tail);
    const y = b.slice(head, b.length - tail);
    if (x.length * y.length > LCS_LIMIT) {
        return null;
    }
    const width = y.length + 1;
    const table = new Uint16Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--) {
        for (let j = y.length - 1; j >= 0; j--) {
            table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
        }
    }
    const out: Hunk[] = [];
    let i = 0;
    let j = 0;
    let startI = 0;
    let startJ = 0;
    const close = () => {
        if (i > startI || j > startJ) {
            out.push({ from: head + startI, to: head + i, items: y.slice(startJ, j) });
        }
    };
    while (i < x.length && j < y.length) {
        if (x[i] === y[j]) {
            close();
            i += 1;
            j += 1;
            startI = i;
            startJ = j;
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
            i += 1;
        } else {
            j += 1;
        }
    }
    i = x.length;
    j = y.length;
    close();
    return out;
}

/** Three-way merge of a route or zone outline. `null`: both changed the same stretch. */
export function mergePoints<T>(base: T[], mine: T[], theirs: T[]): T[] | null {
    const keys = (list: T[]) => list.map((point) => JSON.stringify(point));
    const from = keys(base);
    const own = hunks(from, keys(mine));
    const other = hunks(from, keys(theirs));
    if (!own || !other) {
        return null;
    }
    const all = [...other];
    for (const hunk of own) {
        const hit = other.find((o) => (hunk.from < o.to && o.from < hunk.to) || hunk.from === o.from);
        if (!hit) {
            all.push(hunk);
        } else if (hit.from !== hunk.from || hit.to !== hunk.to || !sameValue(hit.items, hunk.items)) {
            return null;
        }
    }
    all.sort((a, b) => a.from - b.from || a.to - b.to);
    const out: string[] = [];
    let at = 0;
    for (const hunk of all) {
        out.push(...from.slice(at, hunk.from), ...hunk.items);
        at = hunk.to;
    }
    out.push(...from.slice(at));
    return out.map((key) => JSON.parse(key) as T);
}

/* ---- objects ---- */

interface Context {
    collection?: MergeOptions['collection'];
    alts: unknown[];
    wentOn?: boolean;
}

function clash(path: Path, base: unknown, mine: unknown, theirs: unknown): MergeResult {
    return { merged: theirs, clashes: [{ path, base, mine, theirs }] };
}

function mergeValue(base: unknown, mine: unknown, theirs: unknown, path: Path, ctx: Context): MergeResult {
    if (sameValue(mine, theirs)) {
        return { merged: theirs, clashes: [] };
    }
    const sent = ctx.alts.filter((alt) => path.length === 0 || isObject(alt)).map((alt) => getPath(alt, path));
    // Before «mine is unchanged»: taking back what had already landed is a change, too.
    if (sameValue(theirs, base) || sent.some((value) => sameValue(value, theirs))) {
        return { merged: mine, clashes: [] };
    }
    const key = path[path.length - 1];
    if (sameValue(mine, base)) {
        // Taken back, and the partner went on from what I had sent: seen from there both are changes
        // (had it not landed, both sides would show the same one). Single values are simply theirs.
        const other = sent.filter((value) => !sameValue(value, mine));
        const landed = other[other.length - 1];
        const parts = landed && typeof landed === 'object' && !(key !== undefined && ATOMIC.has(key));
        if (!parts || theirs === null || theirs === undefined) {
            // They may have replaced (or deleted) what I had sent, and I took that back: two changes.
            const both = ctx.wentOn && other.length > 0 && (path.length > 0 || (Boolean(landed) && theirs === null));
            return both ? clash(path, landed, mine, theirs) : { merged: theirs, clashes: [] };
        }
        if (key === 'points' || key === 'phaseIds') {
            base = landed;
        } else if (!isObject(landed) && key !== 'attachments') {
            return { merged: theirs, clashes: [] };
        }
    }
    if (key !== undefined && ATOMIC.has(key)) {
        return clash(path, base, mine, theirs);
    }
    if (isObject(mine) && isObject(theirs) && (base === null || base === undefined || isObject(base))) {
        const from = (base ?? {}) as Obj;
        // Another kind of object (or a circle turned polygon) shares no fields worth combining.
        const tag = key === 'shape' ? 'type' : 'kind';
        const sameKind = mine[tag] === theirs[tag] && (from[tag] === undefined || from[tag] === mine[tag]);
        return sameKind ? mergeObject(from, mine, theirs, path, ctx) : clash(path, base, mine, theirs);
    }
    if (key === 'points' && ctx.collection !== 'drawings' && Array.isArray(base) && Array.isArray(mine) && Array.isArray(theirs)) {
        const merged = mergePoints(base, mine, theirs);
        const least = path[0] === 'shape' ? 3 : 2;
        return merged && merged.length >= least ? { merged, clashes: [] } : clash(path, base, mine, theirs);
    }
    if (key === 'phaseIds') {
        return mergeSet(base, mine, theirs, path);
    }
    if (key === 'attachments') {
        return mergeItems(base, mine, theirs, path, ctx);
    }
    return clash(path, base, mine, theirs);
}

function mergeObject(base: Obj, mine: Obj, theirs: Obj, path: Path, ctx: Context): MergeResult {
    const merged: Obj = {};
    const clashes = new Map<string, FieldClash[]>();
    for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine), ...Object.keys(base)])) {
        const result = mergeValue(base[key], mine[key], theirs[key], [...path, key], ctx);
        if (result.merged !== undefined) {
            merged[key] = result.merged;
        }
        if (result.clashes.length > 0) {
            clashes.set(key, result.clashes);
        }
    }
    const together = (keys: string[], strict: boolean) => {
        const changed = (side: Obj) => keys.some((key) => !sameValue(side[key], base[key]));
        const differ = keys.filter((key) => !sameValue(mine[key], theirs[key]));
        // `mixed`: a field of mine taken back next to a newer one of theirs.
        const mixed = differ.some((key) => sameValue(merged[key], mine[key])) && differ.some((key) => sameValue(merged[key], theirs[key]));
        const split = strict ? (changed(mine) || mixed) && changed(theirs) && differ.length > 0 : keys.some((key) => clashes.has(key));
        // Mine on top of my own earlier write is no clash (`alts`): the result is mine already.
        if (!split || (strict && differ.every((key) => sameValue(merged[key], mine[key])))) {
            return;
        }
        for (const key of keys) {
            clashes.delete(key);
            if (theirs[key] === undefined) {
                delete merged[key];
            } else {
                merged[key] = theirs[key];
            }
        }
        const [first, ...rest] = differ.map((key): ClashPart => ({ path: [...path, key], base: base[key], mine: mine[key], theirs: theirs[key] }));
        clashes.set(keys[0], [rest.length > 0 ? { ...first, with: rest } : first]);
    };
    if (path.length === 0) {
        STRICT_GROUPS.forEach((keys) => together(keys, true));
        LOOSE_GROUPS.forEach((keys) => together(keys, false));
    }
    return { merged, clashes: [...clashes.values()].flat() };
}

/** Phases an object belongs to. Empty means «all phases», so only non-empty lists can be combined. */
function mergeSet(base: unknown, mine: unknown, theirs: unknown, path: Path): MergeResult {
    if (![base, mine, theirs].every((list) => Array.isArray(list) && list.length > 0)) {
        return clash(path, base, mine, theirs);
    }
    const from = new Set(base as string[]);
    const own = new Set(mine as string[]);
    const merged = (theirs as string[]).filter((id) => own.has(id) || !from.has(id));
    for (const id of own) {
        if (!from.has(id) && !merged.includes(id)) {
            merged.push(id);
        }
    }
    return merged.length > 0 ? { merged, clashes: [] } : clash(path, base, mine, theirs);
}

function mergeItems(base: unknown, mine: unknown, theirs: unknown, path: Path, ctx: Context): MergeResult {
    const lists = [base, mine, theirs].map(itemsById);
    if (lists.some((list) => list === null)) {
        return clash(path, base, mine, theirs);
    }
    const [from, own, other] = (lists as { id: string }[][]).map((list) => new Map(list.map((item) => [item.id, item])));
    const merged: unknown[] = [];
    const clashes: FieldClash[] = [];
    for (const id of new Set([...other.keys(), ...own.keys()])) {
        const result = mergeValue(from.get(id), own.get(id), other.get(id), [...path, id], ctx);
        clashes.push(...result.clashes);
        if (result.merged) {
            merged.push(result.merged);
        }
    }
    return { merged: merged.length === 0 && theirs === undefined ? undefined : merged, clashes };
}

/** Per-field merge of one object (`null` = deleted). A deletion against an edit is always a clash. */
export function merge3(base: unknown, mine: unknown, theirs: unknown, options: MergeOptions = {}): MergeResult {
    return mergeValue(base, mine, theirs, [], { collection: options.collection, alts: options.alts ?? [], wentOn: options.wentOn });
}

/** `merge3`, but a combination the plan format does not allow becomes one clash over the whole object. */
export function mergeEntity(base: unknown, mine: unknown, theirs: unknown, valid: (value: unknown) => boolean, options: MergeOptions = {}): MergeResult {
    const result = merge3(base, mine, theirs, options);
    if (result.merged === null || result.merged === undefined || sameValue(result.merged, theirs) || valid(result.merged)) {
        return { merged: result.merged ?? null, clashes: result.clashes };
    }
    return clash([], base, mine, theirs);
}

/* ---- drops ---- */

export interface DropResult<T> {
    /** What to write; `null` when a partner deleted the object during the gesture. */
    next: T | null;
    clashes: FieldClash[];
}

/**
 * The end of a drag: `start` is the object when the gesture began, `dragged` what the user let go
 * of, `current` the object in the plan now. Whatever a partner changed in between is kept.
 */
export function mergeDrop<T extends { id: string }>(start: T, dragged: T, current: T | undefined, collection: DiffCollection = 'elements'): DropResult<T> {
    if (current === start) {
        return { next: dragged, clashes: [] };
    }
    const result = merge3(start, dragged, current ?? null, { collection });
    return { next: result.merged as T | null, clashes: result.clashes };
}

/* ---- list orders ---- */

export interface OrderResult {
    merged: string[];
    /** The merged order differs from the partner's: it has to be sent. */
    changed: boolean;
    /** Both orders could not be satisfied: theirs applies, mine is to be listed. */
    clash: boolean;
}

/** Ids of `list` that left their place relative to `base` (the fewest that explain the difference). */
function movedIds(base: Map<string, number>, list: string[]): Set<string> {
    const common = list.filter((id) => base.has(id));
    const tails: number[] = [];
    const before = new Array<number>(common.length).fill(-1);
    common.forEach((id, i) => {
        const value = base.get(id)!;
        let low = 0;
        let high = tails.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (base.get(common[tails[mid]])! < value) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        before[i] = low > 0 ? tails[low - 1] : -1;
        tails[low] = i;
    });
    const moved = new Set(common);
    for (let i = tails.length > 0 ? tails[tails.length - 1] : -1; i >= 0; i = before[i]) {
        moved.delete(common[i]);
    }
    return moved;
}

const ORDER_LIMIT = 20_000_000;

/**
 * Combine two reorderings: each item I moved is put into the partner's order where it fits both.
 * Order lists on the server may lack objects added later; those count as last, as when applied.
 */
export function mergeOrder(base: string[], mine: string[], theirs: string[]): OrderResult {
    const unique = (list: string[]) => [...new Set(list)];
    const own = unique(mine);
    const from = unique(base);
    const at = (list: string[]) => new Map(list.map((id, i) => [id, i]));
    const B = at(from);
    const M = at(own);
    const listed = new Set(theirs);
    // Ids I no longer have are my deletions; an order may name absent objects, but needn't.
    const other = unique([...theirs, ...from.filter((id) => !listed.has(id))]).filter((id) => M.has(id) || !B.has(id));
    const T = at(other);
    const added = own.filter((id) => !B.has(id) && !T.has(id));
    const movedByMe = movedIds(B, own);
    const movedByThem = movedIds(B, other);
    const place = [...movedByMe, ...added].sort((a, b) => M.get(a)! - M.get(b)!);
    if (place.length === 0) {
        return { merged: other, changed: false, clash: false };
    }
    if ((place.length + movedByThem.size) * (other.length + place.length) > ORDER_LIMIT) {
        return movedByThem.size === 0
            ? { merged: [...own, ...other.filter((id) => !M.has(id))], changed: true, clash: false }
            : { merged: other, changed: false, clash: true };
    }
    const order = (index: Map<string, number>, a: string, b: string): number => {
        const x = index.get(a);
        const y = index.get(b);
        return x === undefined || y === undefined ? 0 : x < y ? -1 : 1;
    };
    /** Whether `a` belongs before (-1) or after (1) `b`: whoever changed that relation decides. */
    const wanted = (a: string, b: string): number => {
        const was = order(B, a, b);
        const m = order(M, a, b);
        const o = order(T, a, b);
        if (was !== 0 && m !== 0 && m !== was) {
            return m;
        }
        if (was !== 0 && o !== 0 && o !== was) {
            return o;
        }
        return m || o;
    };
    const taken = new Set(place);
    const merged = other.filter((id) => !taken.has(id));
    for (const id of place) {
        const wants = merged.map((item) => wanted(id, item));
        const index = at(merged);
        let near = 0;
        for (let i = M.get(id)! - 1; i >= 0; i--) {
            const found = index.get(own[i]);
            if (found !== undefined) {
                near = found + 1;
                break;
            }
        }
        // `want` 1: the moved item goes after that one. Cost = relations a place would break.
        let cost = wants.filter((want) => want === 1).length;
        let best = 0;
        let bestCost = cost;
        for (let i = 0; i < merged.length; i++) {
            cost -= wants[i];
            if (cost < bestCost || (cost === bestCost && Math.abs(i + 1 - near) < Math.abs(best - near))) {
                best = i + 1;
                bestCost = cost;
            }
        }
        merged.splice(best, 0, id);
    }
    const R = at(merged);
    const broken = (index: Map<string, number>, ids: Iterable<string>) => {
        for (const id of ids) {
            for (const item of merged) {
                const was = order(B, id, item);
                const wish = order(index, id, item);
                if (was !== 0 && wish !== 0 && wish !== was && order(R, id, item) !== wish) {
                    return true;
                }
            }
        }
        return false;
    };
    if (broken(M, movedByMe) || broken(T, movedByThem)) {
        return { merged: other, changed: false, clash: true };
    }
    return { merged, changed: !sameValue(merged, other), clash: false };
}

/* ---- single fields ---- */

export function getPath(value: unknown, path: Path): unknown {
    let at: unknown = value;
    for (const key of path) {
        if (Array.isArray(at)) {
            at = at.find((item) => isObject(item) && item.id === key);
        } else if (isObject(at)) {
            at = at[key];
        } else {
            return undefined;
        }
    }
    return at;
}

/** A copy of `value` with one field replaced (`undefined` removes it); everything else is untouched. */
export function setPath(value: unknown, path: Path, next: unknown): unknown {
    if (path.length === 0) {
        return next;
    }
    const [key, ...rest] = path;
    if (Array.isArray(value)) {
        const index = value.findIndex((item) => isObject(item) && item.id === key);
        const item = setPath(index >= 0 ? value[index] : undefined, rest, next);
        if (index < 0) {
            return item === undefined ? value : [...value, item];
        }
        return item === undefined ? value.filter((_, i) => i !== index) : value.map((old, i) => (i === index ? item : old));
    }
    const out: Obj = { ...(isObject(value) ? value : {}) };
    // A list of items with ids may be gone altogether: it starts anew.
    const inner = out[key] === undefined && key === 'attachments' && rest.length > 0 ? [] : out[key];
    const item = setPath(inner, rest, next);
    if (item === undefined) {
        delete out[key];
    } else {
        out[key] = item;
    }
    return out;
}

/** All fields of a clash (it can cover several that belong together). */
export function clashParts(item: FieldClash): ClashPart[] {
    return [{ path: item.path, base: item.base, mine: item.mine, theirs: item.theirs }, ...(item.with ?? [])];
}
