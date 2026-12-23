import { CameraSchema, EventRefSchema, FORMAT_VERSION, LIMITS, MAX, ProjectSchema, SettingsSchema, type Project } from '../model/schema';
import { isJson, migrateProjectRecord, versionOf, type Json } from '../model/migrations';
import { validEntity } from '../model/validate';
import { createLayer, DEFAULT_SETTINGS, nowIso, uid } from '../model/factory';
import { repairReferences } from '../store/diff';

const COLLECTIONS = ['layers', 'teams', 'images', 'phases', 'elements', 'drawings', 'log', 'tracks'] as const;
type Collection = typeof COLLECTIONS[number];

export interface Repaired {
    project: Project;
    /** Objects that had to be left out. */
    skipped: number;
    /** Objects and plan settings kept without an unreadable detail. */
    trimmed: number;
}

const text = (value: unknown, max: number): string | null => (typeof value === 'string' && value.trim() ? value.slice(0, max) : null);

/**
 * An entity without the one or two optional details that make it invalid (e.g. a broken colour), or
 * `null` when a required part (position, points, kind) is broken.
 */
function trim(collection: Collection, item: Json): Json | null {
    const keys = Object.keys(item).filter((key) => key !== 'id');
    const without = (...drop: string[]) => Object.fromEntries(Object.entries(item).filter(([key]) => !drop.includes(key)));
    for (const key of keys) {
        const rest = without(key);
        if (validEntity(collection, rest)) {
            return rest;
        }
    }
    for (const a of keys) {
        for (const b of keys) {
            const rest = without(a, b);
            if (a < b && validEntity(collection, rest)) {
                return rest;
            }
        }
    }
    return null;
}

/**
 * What can be saved of a damaged plan record: valid objects stay, objects with a broken optional
 * detail lose that detail, the rest is left out and counted. Throws 'newer' for a plan of a newer
 * app and 'invalid' when the record is no plan at all. The input is never changed.
 */
export function repairProject(input: unknown): Repaired {
    if (!isJson(input) || !COLLECTIONS.some((collection) => Array.isArray(input[collection]))) {
        throw new Error('invalid');
    }
    if (versionOf(input) > FORMAT_VERSION) {
        throw new Error('newer');
    }
    let raw: Json;
    try {
        raw = migrateProjectRecord(Number.isNaN(versionOf(input)) ? { ...input, formatVersion: FORMAT_VERSION } : input);
    } catch (error) {
        console.warn('repair: migration failed', error);
        throw new Error('invalid');
    }
    let skipped = 0;
    let trimmed = 0;
    const lists = {} as Record<Collection, unknown[]>;
    for (const collection of COLLECTIONS) {
        const seen = new Set<string>();
        const source = Array.isArray(raw[collection]) ? raw[collection] as unknown[] : [];
        lists[collection] = [];
        for (const item of source) {
            const intact = validEntity(collection, item);
            const entity = intact ? item as Json : isJson(item) ? trim(collection, item) : null;
            const id = String(entity?.id);
            if (!entity || seen.has(id) || seen.size >= LIMITS[collection]) {
                skipped += 1;
                continue;
            }
            trimmed += intact ? 0 : 1;
            seen.add(id);
            lists[collection].push(entity);
        }
    }
    if (lists.layers.length === 0) {
        lists.layers.push(createLayer('Plan'));
    }
    const settings = SettingsSchema.safeParse({ ...DEFAULT_SETTINGS, ...(isJson(raw.settings) ? raw.settings : {}) });
    const view = CameraSchema.safeParse(raw.view);
    const event = EventRefSchema.safeParse(raw.event);
    trimmed += [!settings.success, Boolean(raw.view) && !view.success, Boolean(raw.event) && !event.success].filter(Boolean).length;
    const project = structuredClone({
        id: text(raw.id, 80) ?? uid(),
        formatVersion: FORMAT_VERSION,
        name: text(raw.name, MAX.projectName) ?? 'Plan',
        createdAt: text(raw.createdAt, 40) ?? nowIso(),
        updatedAt: text(raw.updatedAt, 40) ?? nowIso(),
        areaId: text(raw.areaId, 120),
        ...(view.success ? { view: view.data } : {}),
        ...(event.success ? { event: event.data } : {}),
        ...lists,
        settings: settings.success ? settings.data : DEFAULT_SETTINGS,
    }) as unknown as Project;
    repairReferences(project);
    const parsed = ProjectSchema.safeParse(project);
    if (!parsed.success) {
        console.warn('repair: still invalid', parsed.error.issues.slice(0, 5));
        throw new Error('invalid');
    }
    return { project: parsed.data as Project, skipped, trimmed };
}
