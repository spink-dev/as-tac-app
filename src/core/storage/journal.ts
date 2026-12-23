import type { Project } from '../model/schema';
import { uid } from '../model/factory';
import { diffProjects, HISTORY_COLLECTIONS, type EntityOp } from '../store/diff';

/**
 * Edits that were not yet on disk when the page went away. IndexedDB writes started while a page
 * unloads are often dropped, localStorage writes are synchronous: the pending plan goes there and is
 * replayed at the next start (`replayJournal` in projects.ts).
 */
export const JOURNAL_PREFIX = 'as-tac.journal.';
/** Above this only the changes go into localStorage, not the whole plan (all of it holds about 5 million characters). */
const MAX_PLAN_CHARS = 1_500_000;

export interface JournalEntry {
    v: 1;
    /** Id the plan is stored under. */
    id: string;
    at: number;
    tab: string;
    /** Stored revisions these edits may be written over (empty = unknown). */
    bases: string[];
    /** Plan-level fields that are not entity operations. */
    head: { name: string; updatedAt: string; view: Project['view'] | null };
    ops: EntityOp[];
    /** The whole plan, unless it is too large. */
    project?: Project;
}

/** Stable across reloads of this tab, so a reloaded page knows its own journal at once. */
export const TAB_ID: string = (() => {
    try {
        const known = sessionStorage.getItem('as-tac.tab');
        if (known) {
            return known;
        }
        const id = uid();
        sessionStorage.setItem('as-tac.tab', id);
        return id;
    } catch {
        return uid();
    }
})();

const TAB_LOCK = 'as-tac.tab.';

function locks(): LockManager | undefined {
    return typeof navigator === 'undefined' ? undefined : navigator.locks;
}

/** Held as long as this page lives: other tabs leave its journal alone, and the picture cleanup waits. */
export function holdTabLock() {
    void locks()?.request(`${TAB_LOCK}${TAB_ID}`, { mode: 'shared' }, () => new Promise<void>(() => undefined)).catch(() => undefined);
}

/** Tabs of this app that are open right now, or `null` when the browser can't tell. */
export async function openTabs(): Promise<string[] | null> {
    const state = await locks()?.query().catch(() => null);
    return state ? (state.held ?? []).flatMap((lock) => (lock.name?.startsWith(TAB_LOCK) ? [lock.name.slice(TAB_LOCK.length)] : [])) : null;
}

/** Only one tab at a time replays the journal. */
export async function withReplayLock<T>(run: () => Promise<T>): Promise<T> {
    const manager = locks();
    return manager ? await manager.request('as-tac.replay', run) as T : run();
}

function keyOf(id: string): string {
    return `${JOURNAL_PREFIX}${TAB_ID}.${id}`;
}

/** Write the edits synchronously. False when localStorage refused even the changes alone. */
export function writeJournal(project: Project, saved: Project | null, bases: string[]): boolean {
    const entry: JournalEntry = {
        v: 1,
        id: project.id,
        at: Date.now(),
        tab: TAB_ID,
        bases,
        head: { name: project.name, updatedAt: project.updatedAt, view: project.view ?? null },
        ops: saved ? diffProjects(saved, project, HISTORY_COLLECTIONS) : [],
    };
    const store = (value: JournalEntry, max: number) => {
        const text = JSON.stringify(value);
        if (text.length > max) {
            return false;
        }
        try {
            localStorage.setItem(keyOf(project.id), text);
            return true;
        } catch {
            return false;
        }
    };
    return store({ ...entry, project }, MAX_PLAN_CHARS) || (saved !== null && store(entry, Infinity));
}

export function clearJournal(id: string) {
    try {
        localStorage.removeItem(keyOf(id));
    } catch {
        // No storage: nothing was written either.
    }
}

/** All journal entries on this device with their keys, oldest first; unreadable ones are removed. */
export function readJournal(): { key: string; entry: JournalEntry }[] {
    const found: { key: string; entry: JournalEntry }[] = [];
    try {
        for (const key of Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))) {
            if (!key?.startsWith(JOURNAL_PREFIX)) {
                continue;
            }
            try {
                const entry = JSON.parse(localStorage.getItem(key) ?? 'null') as JournalEntry | null;
                if (entry?.v === 1 && typeof entry.id === 'string' && Array.isArray(entry.bases) && Array.isArray(entry.ops) && entry.head) {
                    found.push({ key, entry });
                }
            } catch (error) {
                console.warn('unreadable journal entry', error);
                localStorage.removeItem(key);
            }
        }
    } catch {
        // No localStorage (blocked): nothing to replay.
    }
    return found.sort((a, b) => a.entry.at - b.entry.at);
}

/** Remove a replayed entry, unless its window has written a newer one meanwhile. */
export function dropJournal(key: string, at: number) {
    try {
        const now = JSON.parse(localStorage.getItem(key) ?? 'null') as JournalEntry | null;
        if (now?.at === at) {
            localStorage.removeItem(key);
        }
    } catch {
        // Blocked meanwhile: it is replayed again, which finds the plan already up to date.
    }
}
