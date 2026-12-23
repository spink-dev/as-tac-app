import { useProject } from '../store/project';
import { keptAssetRefs } from '../live/keep';
import { db } from './db';
import { UNUSED_KEY } from './assets';
import { openTabs } from './journal';
import { heldPictures, pruneBackups } from './projects';

/** An unused picture stays this long after it was first seen unused. */
export const PICTURE_GRACE_MS = 14 * 24 * 3600 * 1000;

function collect(value: unknown, into: Set<string>) {
    for (const hash of (JSON.stringify(value) ?? '').match(/[a-f0-9]{64}/g) ?? []) {
        into.add(hash);
    }
}

/**
 * Every picture something on this device may still need. Records are searched as text, not by field:
 * that also covers plans of a newer app, damaged ones and data of other features. Call it inside a
 * transaction over the tables it reads to decide a deletion.
 */
async function usedInDatabase(): Promise<Set<string>> {
    const used = new Set<string>();
    await db.projects.each((row) => collect(row.data, used));
    await db.backups.each((row) => collect(row.data, used));
    await db.liveOutbox.each((row) => collect(row, used));
    await db.kv.each((row) => {
        if (row.key !== UNUSED_KEY) {
            collect(row, used);
        }
    });
    return used;
}

/** Same for what is not in this database: the open plan, its undo history, undoable deletions, localStorage, live leftovers. */
async function usedElsewhere(): Promise<Set<string>> {
    const used = new Set<string>(heldPictures());
    const { project, past, future } = useProject.getState();
    collect([project, past, future], used);
    for (const storage of [typeof localStorage === 'undefined' ? null : localStorage, typeof sessionStorage === 'undefined' ? null : sessionStorage]) {
        for (let i = 0; i < (storage?.length ?? 0); i++) {
            collect(storage?.getItem(storage.key(i) ?? ''), used);
        }
    }
    (await keptAssetRefs()).forEach((hash) => used.add(hash));
    return used;
}

/**
 * Delete pictures nothing has used for two weeks. The first run that finds one unused only notes the
 * time; importing or using it again clears the note. Does nothing when in doubt: an unreadable
 * source, or another window of the app (its undo history is not visible here).
 */
export async function cleanPictures(now = Date.now(), tabsOpen: () => Promise<string[] | null> = openTabs): Promise<number> {
    const tabs = await tabsOpen();
    if (!tabs || tabs.length > 1) {
        return 0;
    }
    const elsewhere = await usedElsewhere();
    return db.transaction('rw', [db.projects, db.backups, db.liveOutbox, db.kv, db.assets], async () => {
        const used = await usedInDatabase();
        const before = ((await db.kv.get(UNUSED_KEY))?.value ?? {}) as Record<string, number>;
        const next: Record<string, number> = {};
        const remove: string[] = [];
        for (const hash of await db.assets.toCollection().primaryKeys()) {
            if (used.has(hash) || elsewhere.has(hash)) {
                continue;
            }
            const since = before[hash];
            if (typeof since !== 'number' || since > now) {
                next[hash] = now;
            } else if (now - since < PICTURE_GRACE_MS) {
                next[hash] = since;
            } else {
                remove.push(hash);
            }
        }
        await db.assets.bulkDelete(remove);
        await db.kv.put({ key: UNUSED_KEY, value: next });
        return remove.length;
    });
}

/** Housekeeping a while after the start. A failure only means it is tried again next time. */
export async function runMaintenance(): Promise<void> {
    await pruneBackups().catch((error: unknown) => console.warn('old backups could not be removed', error));
    await cleanPictures().catch((error: unknown) => console.warn('unused pictures could not be removed', error));
}
