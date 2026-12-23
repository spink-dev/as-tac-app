import { FORMAT_VERSION, LIMITS, type Project } from '../model/schema';
import { isJson, type Json } from '../model/migrations';
import { buildMahlwinkelProject, MAHLWINKEL_EVENTS } from '../templates/mahlwinkel';
import { tidyPlan } from './link';

/**
 * Compact form of a plan inside a `#plan=` link, for plans whose plain form is too long.
 * - `formatVersion` is far above every real plan format: versions that don't know this form answer
 *   'project-newer', which tells the user to update. `compact` is the version of this form.
 * - A plan built on an event template names the template and carries only what differs. `h` is a
 *   fingerprint of the template: with other event data the differences would make a wrong plan.
 * - Objects have no ids (they are numbered by their place), coordinates are steps of 0.00001°
 *   from the point before.
 * Changing anything here: raise COMPACT_VERSION and keep reading the old form.
 */
export const COMPACT_VERSION = 1;
const FUTURE_FORMAT = 9000;

/** Frozen with COMPACT_VERSION 1 (not the app's defaults, which may change): only other values are sent. */
const SETTINGS: Json = { returnToSelect: true, directManipulation: true, keepBriefingInk: false, legLabels: true, grid: 'off', basemapLabels: true, unitScale: 1 };
const NUMBERED = ['layers', 'teams', 'phases', 'elements', 'drawings', 'log'] as const;
const LISTS = [...NUMBERED, 'images', 'tracks'] as const;
/** Lists in which objects of the template are referred to. */
const SHARED = ['layers', 'elements'] as const;
const POINTS = new Set(['pos', 'points', 'center', 'start', 'end', 'labelPos']);
const UNIT = 1e5;

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function fingerprint(value: unknown): string {
    let hash = 0x811c9dc5;
    for (const char of JSON.stringify(value)) {
        hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
    }
    return (hash >>> 0).toString(36);
}

interface Template {
    fingerprint: string;
    plan: Record<typeof SHARED[number], Json[]> & { event?: unknown; view?: unknown; areaId: unknown };
}

/** The built-in template in the short form of links, or `null` when this version has no such event. */
function template(eventId: string): Template | null {
    if (!MAHLWINKEL_EVENTS.some((event) => event.id === eventId)) {
        return null;
    }
    const { layers, elements, event, view, areaId, formatVersion } = tidyPlan(buildMahlwinkelProject(eventId));
    return {
        fingerprint: fingerprint([formatVersion, layers, elements, event, view, areaId]),
        plan: { layers: layers as unknown as Json[], elements: elements as unknown as Json[], event, view, areaId },
    };
}

const withoutId = (item: Json): Json => {
    const copy = { ...item };
    delete copy.id;
    return copy;
};

/** Steps between points, in the order the points appear in the text. */
function steps() {
    let x = 0;
    let y = 0;
    const isPoint = (value: unknown[]) => value.length === 2 && typeof value[0] === 'number';
    const pack = (value: unknown[]): unknown[] => (isPoint(value) ? [value] : value as unknown[][]).flatMap((point) => {
        const [a, b] = (point as number[]).map((n) => Math.round(n * UNIT));
        const step = [a - x, b - y];
        x = a;
        y = b;
        return step;
    });
    const unpack = (value: unknown[], single: boolean): unknown => {
        if (value.length % 2 !== 0 || value.some((n) => typeof n !== 'number')) {
            throw new Error('link-invalid');
        }
        const points: number[][] = [];
        for (let i = 0; i < value.length; i += 2) {
            x += value[i] as number;
            y += value[i + 1] as number;
            points.push([x / UNIT, y / UNIT]);
        }
        return single ? points[0] : points;
    };
    const walk = (value: unknown, onPoints: (key: string, value: unknown[]) => unknown): unknown => {
        if (Array.isArray(value)) {
            return value.map((item) => walk(item, onPoints));
        }
        return isJson(value)
            ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, POINTS.has(key) && Array.isArray(v) ? onPoints(key, v) : walk(v, onPoints)]))
            : value;
    };
    return {
        pack: (value: unknown) => walk(value, (_key, v) => pack(v)),
        unpack: (value: unknown) => walk(value, (key, v) => unpack(v, key !== 'points')),
    };
}

/**
 * Objects as sent: a number n for "template object n as it is" (a run of them as [first, count]),
 * `{ $: n, …changed, $x: [removed] }` for a changed one, or the whole object.
 */
function packShared(items: Json[], known: Json[]): unknown[] {
    const bySource = new Map(known.map((item, i) => [item.sourceId ?? `#${i}`, i]));
    const out: unknown[] = [];
    items.forEach((full, position) => {
        const item = withoutId(full);
        const at = bySource.get(item.sourceId ?? `#${position}`);
        const original = at === undefined ? null : withoutId(known[at]);
        if (at === undefined || !original) {
            out.push(item);
            return;
        }
        const changed = Object.fromEntries(Object.entries(item).filter(([key, value]) => !equal(value, original[key])));
        const removed = Object.keys(original).filter((key) => !(key in item));
        if (Object.keys(changed).length === 0 && removed.length === 0) {
            const last = out[out.length - 1];
            if (Array.isArray(last) && last[0] + last[1] === at) {
                last[1] += 1;
            } else {
                out.push([at, 1]);
            }
            return;
        }
        const difference = { $: at, ...changed, ...(removed.length > 0 ? { $x: removed } : {}) };
        out.push(JSON.stringify(difference).length < JSON.stringify(item).length ? difference : item);
    });
    return out;
}

function unpackShared(entries: unknown[], known: Json[], limit: number): Json[] {
    const out: Json[] = [];
    const original = (n: unknown) => {
        const item = typeof n === 'number' ? known[n] : undefined;
        if (!item || out.length >= limit) {
            throw new Error('link-invalid');
        }
        return withoutId(item);
    };
    for (const entry of entries) {
        if (Array.isArray(entry)) {
            const [first, count] = entry as unknown[];
            if (typeof first !== 'number' || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > known.length) {
                throw new Error('link-invalid');
            }
            for (let i = 0; i < count; i++) {
                out.push(original(first + i));
            }
        } else if (isJson(entry) && '$' in entry) {
            const { $: at, $x: removed, ...changed } = entry;
            const item = { ...original(at), ...changed };
            for (const key of Array.isArray(removed) ? removed : []) {
                delete item[String(key)];
            }
            out.push(item);
        } else if (isJson(entry)) {
            out.push({ ...entry });
        } else {
            throw new Error('link-invalid');
        }
    }
    return out;
}

/** `tidy`: a plan from `tidyPlan`. */
export function packCompact(tidy: Project): Json {
    const plan = tidy as unknown as Json;
    const base = tidy.event ? template(tidy.event.eventId) : null;
    const { id, name, createdAt, updatedAt, formatVersion, settings, event, view, areaId } = plan;
    const lists: Json = {};
    for (const list of LISTS) {
        const items = plan[list] as Json[];
        const packed = base && (SHARED as readonly string[]).includes(list)
            ? packShared(items, base.plan[list as typeof SHARED[number]])
            : items.map((item) => ((NUMBERED as readonly string[]).includes(list) ? withoutId(item) : item));
        if (packed.length > 0) {
            lists[list] = packed;
        }
    }
    const other = Object.fromEntries(Object.entries(settings as Json).filter(([key, value]) => !equal(value, SETTINGS[key])));
    return {
        formatVersion: FUTURE_FORMAT,
        compact: COMPACT_VERSION,
        ...(base ? { t: tidy.event?.eventId, h: base.fingerprint } : {}),
        v: formatVersion,
        id,
        name,
        at: [createdAt, updatedAt],
        ...(Object.keys(other).length > 0 ? { set: other } : {}),
        ...(base && equal(areaId, base.plan.areaId) ? {} : { areaId }),
        // `null`: the template has one, this plan does not.
        ...(base && equal(event, base.plan.event) ? {} : { event: event ?? null }),
        ...(base && equal(view, base.plan.view) ? {} : { view: view ?? null }),
        ...steps().pack(lists) as Json,
    };
}

/** Back to a plan record of format `v` (unvalidated: the caller migrates and validates it like any other). */
export function expandCompact(value: Json): Json {
    if (typeof value.compact !== 'number' || value.compact > COMPACT_VERSION || typeof value.v !== 'number' || value.v > FORMAT_VERSION) {
        throw new Error('project-newer');
    }
    const base = typeof value.t === 'string' ? template(value.t) : null;
    if (value.t !== undefined && base?.fingerprint !== value.h) {
        throw new Error('link-template');
    }
    const lists = steps().unpack(Object.fromEntries(Object.entries(value).filter(([key]) => (LISTS as readonly string[]).includes(key)))) as Json;
    let count = 0;
    const out: Json = {};
    for (const list of LISTS) {
        const entries = Array.isArray(lists[list]) ? lists[list] as unknown[] : [];
        const items = unpackShared(entries, base && (SHARED as readonly string[]).includes(list) ? base.plan[list as typeof SHARED[number]] : [], LIMITS[list]);
        out[list] = (NUMBERED as readonly string[]).includes(list) ? items.map((item) => ({ ...item, id: (count++).toString(36) })) : items;
    }
    const [createdAt, updatedAt] = Array.isArray(value.at) ? value.at as unknown[] : [];
    const event = 'event' in value ? value.event : base?.plan.event;
    const view = 'view' in value ? value.view : base?.plan.view;
    return {
        ...out,
        id: value.id,
        name: value.name,
        formatVersion: value.v,
        createdAt,
        updatedAt,
        areaId: 'areaId' in value ? value.areaId : base?.plan.areaId ?? null,
        settings: { ...SETTINGS, ...(isJson(value.set) ? value.set : {}) },
        ...(event ? { event } : {}),
        ...(view ? { view } : {}),
    };
}
