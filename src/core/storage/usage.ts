import { db, storageEstimate } from './db';

export interface StorageBreakdown {
    /** Bytes. Pictures are exact, plans and areas measured on their stored text, `app` is the rest of `usage`. */
    app: number;
    areas: number;
    pictures: number;
    plans: number;
    terrain: number;
    usage: number;
    quota: number;
    persisted: boolean;
}

type External = 'terrain';
const external = new Map<External, () => Promise<number>>();

/** For data kept in a database of its own: how many bytes it holds. */
export function registerStorageSize(name: External, size: () => Promise<number>) {
    external.set(name, size);
}

function textBytes(value: unknown): number {
    return JSON.stringify(value)?.length ?? 0;
}

/** Areas are megabytes of GeoJSON: measured once per id and state, not on every visit of the start screen. */
const areaSizes = new Map<string, number>();

async function measureAreas(): Promise<number> {
    let total = 0;
    for (const { id, meta } of await db.areaMeta.toArray()) {
        const known = (meta as { byteSize?: unknown }).byteSize;
        if (typeof known === 'number' && known > 0) {
            total += known;
            continue;
        }
        const key = `${id}|${meta.installedAt ?? ''}`;
        if (!areaSizes.has(key)) {
            areaSizes.set(key, textBytes((await db.areas.get(id))?.data));
        }
        total += areaSizes.get(key) ?? 0;
    }
    return total;
}

async function measurePlans(): Promise<number> {
    let total = 0;
    await db.projects.each((row) => {
        total += textBytes(row.data);
    });
    await db.backups.each((row) => {
        total += textBytes(row.data);
    });
    return total;
}

async function measurePictures(): Promise<number> {
    let total = 0;
    await db.assets.each((row) => {
        total += row.size;
    });
    return total;
}

/** What fills this device's storage, by kind. A part that can't be measured counts as 0. */
export async function storageBreakdown(): Promise<StorageBreakdown> {
    const part = (run: () => Promise<number>) => run().catch((error: unknown) => {
        console.warn('storage could not be measured', error);
        return 0;
    });
    const [estimate, areas, pictures, plans, terrain] = await Promise.all([
        storageEstimate(), part(measureAreas), part(measurePictures), part(measurePlans), part(external.get('terrain') ?? (async () => 0)),
    ]);
    // The browser compresses some records, so the parts can add up to more than it reports.
    const app = Math.max(0, estimate.usage - areas - pictures - plans - terrain);
    return { app, areas, pictures, plans, terrain, ...estimate };
}

/** Ask the browser to never clear this app's data on its own. Firefox asks the user; others decide by themselves. */
export async function ensurePersistence(): Promise<'granted' | 'refused' | 'unsupported'> {
    const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage?.persist) {
        return 'unsupported';
    }
    try {
        return (await storage.persisted()) || (await storage.persist()) ? 'granted' : 'refused';
    } catch {
        return 'refused';
    }
}
