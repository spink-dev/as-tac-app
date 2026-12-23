import { create } from 'zustand';
import { t } from '../../i18n';
import { createBackup, markBackupDelivered, type Backup } from '../../core/files/backup';
import { shareFile } from '../../core/files/save';
import { ensurePersistence } from '../../core/storage/usage';
import { isBundled } from '../../core/areas/store';
import type { AreaMeta } from '../../core/areas/types';
import { toast } from '../../core/store/ui';

const DAY = 24 * 3600 * 1000;
const ASKED_KEY = 'as-tac.persist-asked';
const LATER_KEY = 'as-tac.backup-later';
const SINCE_KEY = 'as-tac.backup-since';

const read = (key: string) => {
    try {
        return localStorage.getItem(key) ?? '';
    } catch {
        return '';
    }
};
const write = (key: string, value: string) => {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Private window: asked again next time.
    }
};

export const usePersistence = create<{ refused: boolean }>(() => ({ refused: false }));

/**
 * Once there is something to lose, ask the browser to keep it. Browsers that decide by themselves
 * may agree later, so the question is repeated, but at most weekly (Firefox shows it to the user).
 * Only a real «no» counts as refused: not an open question, and not a browser without the function.
 */
export async function protectStorage(persisted: boolean): Promise<void> {
    if (persisted) {
        usePersistence.setState({ refused: false });
        return;
    }
    const [at, outcome] = read(ASKED_KEY).split(':');
    if (Date.now() - Number(at) < 7 * DAY) {
        usePersistence.setState({ refused: outcome === 'refused' });
        return;
    }
    const now = Date.now();
    write(ASKED_KEY, `${now}:open`);
    const answer = await ensurePersistence();
    write(ASKED_KEY, `${now}:${answer}`);
    usePersistence.setState({ refused: answer === 'refused' });
}

export interface BackupState {
    lastAt: string | null;
    total: number;
    changed: number;
}

/** Since when there has been work without any backup; asked on every visit of the start screen. */
export function unsavedSince(state: BackupState, now = Date.now()): number {
    if (state.lastAt !== null || state.changed === 0) {
        return now;
    }
    const since = Number(read(SINCE_KEY)) || now;
    write(SINCE_KEY, String(since));
    return since;
}

/** Quiet: only with work that exists nowhere else, and not again for a week after «Später». */
export function backupDue(state: BackupState, since: number, now = Date.now(), later = Number(read(LATER_KEY))): boolean {
    if (state.changed === 0 || now - later < 7 * DAY) {
        return false;
    }
    // The very first plan is not greeted with a warning; from the next day on it is worth one.
    return state.lastAt === null ? state.total >= 3 || now - since > DAY : now - Date.parse(state.lastAt) > 7 * DAY;
}

export function remindLater() {
    write(LATER_KEY, String(Date.now()));
}

/** As complete as fits into one file: first without the base maps, then without the pictures; says what stayed out. */
export async function largestBackup(ownAreas: boolean, create: typeof createBackup = createBackup): Promise<{ backup: Backup; left: 'areas' | 'pictures' | null }> {
    const attempts: { options: { areas?: boolean; pictures?: boolean }; left: 'areas' | 'pictures' | null }[] = [
        ...(ownAreas ? [{ options: { areas: true }, left: null }] : []),
        { options: {}, left: ownAreas ? 'areas' : null },
        { options: { pictures: false }, left: 'pictures' },
    ];
    for (const { options, left } of attempts) {
        try {
            return { backup: await create(options), left };
        } catch (error) {
            if (!(error instanceof Error && error.message === 'backup-too-large')) {
                throw error;
            }
        }
    }
    throw new Error('backup-too-large');
}

/** «Alle Pläne sichern». Counts as backed up only when the file left the app. */
export async function backupAll(areas: readonly AreaMeta[]): Promise<void> {
    try {
        // Catalogue fields can be loaded again at any time; own downloads travel along.
        const { backup, left } = await largestBackup(areas.some((area) => !isBundled(area.id)));
        const result = await shareFile(backup.blob, backup.filename, t('backup.title'));
        if (result === 'cancelled') {
            return;
        }
        const paths = backup.paths > 0 ? ` ${t('field.pathsBackedUp', { n: backup.paths })}` : '';
        const counts = { n: backup.plans, missing: backup.missingPictures };
        if (left === 'pictures' && backup.missingPictures > 0) {
            // Pictures that exist here are not in the file: this is no complete backup and is not noted as one.
            toast(t('backup.doneWithout', counts) + paths, { tone: 'warn' });
            return;
        }
        await markBackupDelivered(backup);
        if (backup.missingPictures > 0) {
            toast(t('backup.doneLost', counts) + paths, { tone: 'warn' });
        } else if (left) {
            toast(t('backup.doneNoAreas', counts) + paths, { tone: 'warn' });
        } else {
            toast(t(result === 'shared' ? 'backup.done' : 'backup.doneFile', counts) + (paths && result === 'shared' ? `.${paths}` : paths), { tone: 'ok' });
        }
    } catch (error) {
        console.warn('backup failed', error);
        toast(t(error instanceof Error && error.message === 'backup-too-large' ? 'backup.tooLarge' : 'error.generic'), { tone: 'danger' });
    }
}
