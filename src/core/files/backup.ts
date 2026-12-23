import { zipSync, type Zippable } from 'fflate';
import { db, kvGet, kvSet } from '../storage/db';
import { putVerifiedAsset, sha256Hex } from '../storage/assets';
import { flushNow, listProjects, revisionOf, sameContent, saveProject } from '../storage/projects';
import { repairProject } from '../storage/repair';
import { ownTrackIds, OwnTrackSchema, ownTracksDb, type OwnTrack } from '../storage/ownTracks';
import { FORMAT_VERSION, MAX, type Project } from '../model/schema';
import { isJson, migrateProject, versionOf } from '../model/migrations';
import { duplicateProject } from '../model/factory';
import { importAreaPackage } from '../areas/files';
import { AREA_FORMAT_VERSION, type AreaPackage } from '../areas/types';
import { APP_VERSION } from '../../version';
import { t } from '../../i18n';
import { assetRefs } from './astac';
import { DEFAULT_ZIP_LIMITS, isZip, readJson, readZip } from './zip';

/**
 * Safety copy of everything a user made on this device (ZIP):
 *   manifest.json     { format: 'as-tac', kind: 'backup', formatVersion: 3, plans[], assets[], areas[] }, SHA-256 for every file
 *   plans/<n>.json    each stored plan record as it is (also damaged ones and ones of a newer app)
 *   assets/<sha256>   pictures, each once
 *   areas/<n>.json    optional offline base maps
 *   paths/<n>.json    own paths kept outside the plans (`paths[]`, optional; older versions ignore them)
 * `formatVersion` 3 is above the plan archive's 2, so versions without backups ask for an update.
 * The manifest is the first entry and not compressed: a look at the start of the file identifies it.
 */
const BACKUP_FORMAT_VERSION = 3;
const LAST_KEY = 'backup.last';
const MARK = '"kind":"backup"';

interface Entry {
    path: string;
    bytes: number;
    sha256: string;
}

interface Manifest {
    format: 'as-tac';
    kind: 'backup';
    formatVersion: number;
    app: string;
    createdAt: string;
    plans: (Entry & { id: string; name: string })[];
    assets: (Entry & { mime: string; name?: string })[];
    areas: (Entry & { id: string; name: string })[];
    paths?: Entry[];
}

export interface Backup {
    blob: Blob;
    filename: string;
    at: string;
    plans: number;
    pictures: number;
    missingPictures: number;
    areas: number;
    /** Own paths kept outside the plans. */
    paths: number;
    /** Stored revision of every plan in it, to tell later what changed since. */
    stamp: Record<string, string>;
}

const encoder = new TextEncoder();
const encodeJson = (value: unknown) => encoder.encode(JSON.stringify(value));

/** What a plan's stamp adds for its own paths, so a new path counts as not backed up yet. */
const pathMark = (ids: string[] | undefined) => (ids?.length ? `|${ids.join()}` : '');

function pathIds(): Promise<Map<string, string[]>> {
    return ownTrackIds().catch((error: unknown) => {
        console.warn('own paths could not be read', error);
        return new Map<string, string[]>();
    });
}

/** All plans of this device with their pictures in one file. Throws 'backup-empty' or 'backup-too-large'. */
export async function createBackup(options: { areas?: boolean; pictures?: boolean } = {}): Promise<Backup> {
    // What is on screen belongs in it; if saving fails, the stored state is still worth a backup.
    await flushNow();
    await listProjects();
    const rows = await db.transaction('r', db.projects, db.projectIndex, async () => {
        const index = new Map((await db.projectIndex.toArray()).map((row) => [row.id, row]));
        return (await db.projects.toArray()).map((row) => ({ row, index: index.get(row.id) }));
    });
    if (rows.length === 0) {
        throw new Error('backup-empty');
    }
    const at = new Date().toISOString();
    const manifest: Manifest = { format: 'as-tac', kind: 'backup', formatVersion: BACKUP_FORMAT_VERSION, app: APP_VERSION, createdAt: at, plans: [], assets: [], areas: [] };
    const files: Zippable = {};
    // Placeholder: the manifest must be the first entry, its content is known last.
    files['manifest.json'] = new Uint8Array();
    let total = 0;
    const add = async (path: string, bytes: Uint8Array, level: 0 | 6): Promise<Entry> => {
        total += bytes.length;
        if (bytes.length > DEFAULT_ZIP_LIMITS.maxEntry || total > DEFAULT_ZIP_LIMITS.maxTotal || Object.keys(files).length >= DEFAULT_ZIP_LIMITS.maxEntries) {
            throw new Error('backup-too-large');
        }
        files[path] = [bytes, { level }];
        return { path, bytes: bytes.length, sha256: await sha256Hex(bytes) };
    };
    const stamp: Record<string, string> = {};
    const paths = await pathIds();
    const wanted = new Set<string>();
    const expected = new Set<string>();
    for (const [i, { row, index }] of rows.entries()) {
        const bytes = encodeJson(row.data);
        const name = index?.name ?? String((row.data as { name?: unknown } | undefined)?.name ?? '');
        manifest.plans.push({ ...await add(`plans/${i}.json`, bytes, 6), id: row.id, name });
        if (index) {
            stamp[row.id] = revisionOf(index) + pathMark(paths.get(row.id));
        }
        // As text: also finds the pictures of plans this version can't read.
        for (const hash of new TextDecoder().decode(bytes).match(/[a-f0-9]{64}/g) ?? []) {
            wanted.add(hash);
        }
        try {
            assetRefs(row.data).forEach((hash) => expected.add(hash));
        } catch {
            // Damaged: its pictures are still in `wanted`.
        }
    }
    const ownPaths: Entry[] = [];
    for (const { row } of rows) {
        for (const id of paths.get(row.id) ?? []) {
            const track = await ownTracksDb.tracks.get(id);
            if (track) {
                ownPaths.push(await add(`paths/${ownPaths.length}.json`, encodeJson(track), 6));
            }
        }
    }
    if (ownPaths.length > 0) {
        manifest.paths = ownPaths;
    }
    let missingPictures = 0;
    if (options.pictures !== false) {
        for (const hash of wanted) {
            const asset = await db.assets.get(hash);
            const bytes = asset ? new Uint8Array(await asset.blob.arrayBuffer()) : null;
            if (!asset || !bytes || (await sha256Hex(bytes)) !== hash) {
                missingPictures += expected.has(hash) ? 1 : 0;
                continue;
            }
            manifest.assets.push({ ...await add(`assets/${hash}`, bytes, 0), mime: asset.mime, ...(asset.name ? { name: asset.name } : {}) });
        }
    } else {
        missingPictures = expected.size;
    }
    if (options.areas) {
        for (const [i, id] of (await db.areas.toCollection().primaryKeys()).entries()) {
            const area = await db.areas.get(id);
            if (area) {
                const pkg: AreaPackage = { ...area.meta, format: 'as-tac-map', formatVersion: AREA_FORMAT_VERSION, data: area.data };
                delete pkg.installedAt;
                // A prepared field keeps the checksum of the served file; a package is checked against its own data.
                const data = encodeJson(pkg.data);
                pkg.sha256 = await sha256Hex(data);
                pkg.byteSize = data.length;
                manifest.areas.push({ ...await add(`areas/${i}.json`, encodeJson(pkg), 6), id, name: area.meta.name });
            }
        }
    }
    files['manifest.json'] = [encodeJson(manifest), { level: 0 }];
    const zipped = zipSync(files);
    if (zipped.length > DEFAULT_ZIP_LIMITS.maxArchive) {
        throw new Error('backup-too-large');
    }
    return {
        blob: new Blob([zipped as Uint8Array<ArrayBuffer>], { type: 'application/x-astac' }),
        filename: `AS-TAC-Backup-${at.slice(0, 10)}.astac`,
        at,
        plans: manifest.plans.length,
        pictures: manifest.assets.length,
        missingPictures,
        areas: manifest.areas.length,
        paths: ownPaths.length,
        stamp,
    };
}

/** Call it once the file really reached the user (shared or downloaded, not cancelled). */
export async function markBackupDelivered(backup: Pick<Backup, 'at' | 'stamp'>): Promise<void> {
    await kvSet(LAST_KEY, { at: backup.at, plans: backup.stamp });
}

/** `changed`: plans that are new or were edited since the last delivered backup. */
export async function backupStatus(): Promise<{ lastAt: string | null; total: number; changed: number }> {
    const last = await kvGet<{ at: string; plans: Record<string, string> } | null>(LAST_KEY, null);
    const rows = await listProjects();
    const paths = await pathIds();
    return { lastAt: last?.at ?? null, total: rows.length, changed: rows.filter((row) => last?.plans[row.id] !== revisionOf(row) + pathMark(paths.get(row.id))).length };
}

/* ----------------------------------------------------------------- restore */

/** Whether a file is a backup, from its first bytes only. */
export async function isBackupFile(file: Blob): Promise<boolean> {
    const start = new Uint8Array(await file.slice(0, 256).arrayBuffer());
    if (!isZip(start)) {
        return false;
    }
    const text = new TextDecoder('latin1').decode(start);
    return text.includes('manifest.json') && text.includes(MARK);
}

export interface BackupPlan {
    id: string;
    name: string;
    updatedAt: string;
    elements: number;
    /** `repaired`: opens without its damaged parts. `newer`: needs an update. `damaged`: nothing can be read. */
    state: 'ok' | 'repaired' | 'newer' | 'damaged';
    /** Objects left out by the repair. */
    skipped: number;
    /** On this device: no plan with this id, the very same plan, or another state of it. */
    exists: 'no' | 'same' | 'different';
}

export interface BackupContent {
    summary: {
        createdAt: string;
        app: string;
        plans: BackupPlan[];
        pictures: number;
        missingPictures: number;
        areas: { id: string; name: string }[];
    };
    projects: Map<string, Project>;
    /** The records as they were stored, to recognise a plan that is still here unchanged. */
    raw: Map<string, unknown>;
    assets: Map<string, { bytes: Uint8Array; mime: string; name?: string }>;
    areas: Map<string, unknown>;
    paths: OwnTrack[];
}

async function verified(files: Map<string, Uint8Array>, entry: unknown): Promise<Uint8Array> {
    const e = entry as Partial<Entry> | null;
    if (typeof e?.path !== 'string' || typeof e.sha256 !== 'string') {
        throw new Error('archive-manifest');
    }
    const bytes = files.get(e.path);
    if (!bytes || bytes.length !== e.bytes || (await sha256Hex(bytes)) !== e.sha256) {
        throw new Error('archive-checksum');
    }
    return bytes;
}

const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isJson) : []);
const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
const parse = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

function readPlan(data: unknown): { project: Project | null; state: BackupPlan['state']; skipped: number } {
    if (versionOf(data) > FORMAT_VERSION) {
        return { project: null, state: 'newer', skipped: 0 };
    }
    try {
        return { project: migrateProject(data), state: 'ok', skipped: 0 };
    } catch {
        try {
            const { project, skipped } = repairProject(data);
            return { project, state: 'repaired', skipped };
        } catch {
            return { project: null, state: 'damaged', skipped: 0 };
        }
    }
}

/** Check a backup completely (limits, checksums, every plan) and say what is in it. Stores nothing. */
export async function readBackup(file: Blob, signal?: AbortSignal): Promise<BackupContent> {
    if (file.size > DEFAULT_ZIP_LIMITS.maxArchive) {
        throw new Error('archive-too-large');
    }
    const files = await readZip(new Uint8Array(await file.arrayBuffer()), DEFAULT_ZIP_LIMITS, signal);
    const manifest = readJson(files, 'manifest.json');
    if (!isJson(manifest) || manifest.format !== 'as-tac' || manifest.kind !== 'backup' || typeof manifest.formatVersion !== 'number') {
        throw new Error('format-unknown');
    }
    if (manifest.formatVersion > BACKUP_FORMAT_VERSION) {
        throw new Error('project-newer');
    }
    const content: BackupContent = {
        summary: { createdAt: text(manifest.createdAt), app: text(manifest.app), plans: [], pictures: 0, missingPictures: 0, areas: [] },
        projects: new Map(), raw: new Map(), assets: new Map(), areas: new Map(), paths: [],
    };
    for (const entry of list(manifest.assets)) {
        signal?.throwIfAborted();
        const bytes = await verified(files, entry);
        content.assets.set(text(entry.sha256), { bytes, mime: text(entry.mime), ...(entry.name ? { name: text(entry.name).slice(0, 200) } : {}) });
    }
    const missing = new Set<string>();
    for (const entry of list(manifest.plans)) {
        signal?.throwIfAborted();
        const bytes = await verified(files, entry);
        let data: unknown = null;
        try {
            data = parse(bytes);
        } catch {
            // Reported as damaged below.
        }
        const { project, state, skipped } = readPlan(data);
        const id = project?.id ?? text(entry.id);
        if (!id || content.summary.plans.some((plan) => plan.id === id)) {
            throw new Error('archive-manifest');
        }
        content.raw.set(id, data);
        const here = await db.projects.get(id);
        content.summary.plans.push({
            id,
            name: (project?.name ?? text(entry.name)).slice(0, MAX.projectName) || 'Plan',
            updatedAt: project?.updatedAt ?? '',
            elements: project?.elements.length ?? 0,
            state,
            skipped,
            exists: !here ? 'no' : sameContent(here.data, data) ? 'same' : 'different',
        });
        if (project) {
            content.projects.set(id, project);
            for (const hash of assetRefs(project)) {
                if (!content.assets.has(hash) && !(await db.assets.get(hash))) {
                    missing.add(hash);
                }
            }
        }
    }
    for (const entry of list(manifest.areas)) {
        signal?.throwIfAborted();
        const pkg = parse(await verified(files, entry));
        content.areas.set(text(entry.id), pkg);
        content.summary.areas.push({ id: text(entry.id), name: text(entry.name) || text(entry.id) });
    }
    for (const entry of list(manifest.paths)) {
        signal?.throwIfAborted();
        const parsed = OwnTrackSchema.safeParse(parse(await verified(files, entry)));
        if (parsed.success) {
            content.paths.push(parsed.data);
        } else {
            console.warn('own path of the backup not readable', parsed.error);
        }
    }
    content.summary.pictures = content.assets.size;
    content.summary.missingPictures = missing.size;
    return content;
}

export interface RestoreResult {
    stored: { id: string; name: string }[];
    /** Of `stored`: added next to another state of the same plan. */
    copies: number;
    /** Already on this device exactly like this. */
    same: number;
    /** Not readable by this version, or refused by the storage. */
    failed: number;
    areas: number;
    /** Offline base maps that were refused. */
    failedAreas: number;
}

async function restorePaths(content: BackupContent, projectId: string): Promise<void> {
    try {
        for (const track of content.paths.filter((path) => path.projectId === projectId)) {
            if (!(await ownTracksDb.tracks.get(track.id))) {
                await ownTracksDb.tracks.put(track);
            }
        }
    } catch (error) {
        console.warn('own paths of the backup not stored', error);
    }
}

/**
 * Put plans of a checked backup on this device. An existing plan is never replaced: the same state
 * is skipped, another state is added as a copy. One plan that fails doesn't stop the others.
 */
export async function restoreBackupFile(content: BackupContent, options: { ids?: string[]; areas?: boolean } = {}): Promise<RestoreResult> {
    const result: RestoreResult = { stored: [], copies: 0, same: 0, failed: 0, areas: 0, failedAreas: 0 };
    const areaIds = new Map<string, string>();
    if (options.areas !== false) {
        for (const [id, pkg] of content.areas) {
            try {
                areaIds.set(id, (await importAreaPackage(pkg)).id);
                result.areas += 1;
            } catch (error) {
                console.warn('area of the backup not stored', error);
                result.failedAreas += 1;
            }
        }
    }
    for (const plan of content.summary.plans) {
        if (options.ids && !options.ids.includes(plan.id)) {
            continue;
        }
        const project = content.projects.get(plan.id);
        if (!project) {
            result.failed += 1;
            continue;
        }
        try {
            // The pictures come first, also for a plan that is already here: it may have lost them.
            for (const hash of assetRefs(project)) {
                const asset = content.assets.get(hash);
                if (asset) {
                    await putVerifiedAsset(hash, asset.bytes, asset.mime, asset.name);
                }
            }
            const here = await db.projects.get(plan.id);
            const areaId = project.areaId === null ? null : areaIds.get(project.areaId) ?? project.areaId;
            const placed = { ...project, areaId };
            if (here && [content.raw.get(plan.id), project, placed].some((state) => sameContent(here.data, state))) {
                result.same += 1;
                await restorePaths(content, plan.id);
                continue;
            }
            const stored = here ? duplicateProject(placed, t('save.copyName', { name: project.name.slice(0, MAX.projectName - 20) })) : placed;
            await saveProject(stored);
            result.stored.push({ id: stored.id, name: stored.name });
            result.copies += here ? 1 : 0;
            // They belong to the plan itself, which is on this device also when its other state became a copy.
            await restorePaths(content, plan.id);
        } catch (error) {
            console.warn('plan of the backup not stored', error);
            result.failed += 1;
        }
    }
    return result;
}
