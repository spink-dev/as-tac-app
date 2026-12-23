import { create } from 'zustand';
import { t } from '../../i18n';
import { bundledArea, installBundled, saveArea } from '../../core/areas/store';
import { cachedTiles, downloadArea, resumeBounds, slugId, tileBounds, type DownloadPhase } from '../../core/areas/overpass';
import type { AreaMeta } from '../../core/areas/types';
import type { Bounds } from '../../core/geo/geo';
import { toast } from '../../core/store/ui';
import { areaErrorText } from './areaErrors';

/** What a half-filled «Neuer Plan» holds while its user fetches an area. */
export interface PlanDraft {
    name: string;
    template: string;
    areaId: string;
}

export interface DownloadJob {
    name: string;
    bounds: Bounds;
    state: 'running' | 'failed' | 'done';
    phase: DownloadPhase;
    bytes: number;
    part?: { done: number; total: number };
    /** Why it stopped, in words. */
    error?: string;
    /** Parts already on the device after a failure: «Fortsetzen» loads only the rest. */
    kept: number;
    /** From «Neuer Plan»: what was typed there (null = nothing). Undefined: started elsewhere. */
    draft?: PlanDraft | null;
    /** The saved area, once done. */
    area?: AreaMeta;
}

interface Downloads {
    /** The one download from OpenStreetMap; it runs on when its dialog is closed. */
    job: DownloadJob | null;
    /** Catalogue fields being saved right now, with their progress (0…1). */
    installs: Record<string, number>;
}

export const useDownloads = create<Downloads>(() => ({ job: null, installs: {} }));

let controller: AbortController | null = null;

const libraryChanged = () => window.dispatchEvent(new Event('as-tac:library-changed'));

/** Download an area; resolves when it is saved, failed or cancelled (see `job`). */
export async function startAreaDownload(name: string, bounds: Bounds, draft?: PlanDraft | null): Promise<void> {
    if (useDownloads.getState().job?.state === 'running') {
        return;
    }
    const own = new AbortController();
    controller = own;
    const patch = (change: Partial<DownloadJob>) => {
        if (!own.signal.aborted) {
            useDownloads.setState((state) => (state.job ? { job: { ...state.job, ...change } } : state));
        }
    };
    useDownloads.setState({ job: { name, bounds, state: 'running', phase: 'download', bytes: 0, kept: 0, draft } });
    try {
        const pkg = await downloadArea({
            id: slugId(name),
            name,
            bounds,
            signal: own.signal,
            onProgress: (phase, bytes, part) => patch(part ? { phase, bytes, part } : { phase, bytes }),
        });
        own.signal.throwIfAborted();
        const area = await saveArea(pkg);
        libraryChanged();
        patch({ state: 'done', area });
    } catch (error) {
        if (own.signal.aborted) {
            return;
        }
        const kept = cachedTiles(bounds);
        patch({ state: 'failed', kept, error: areaErrorText(error, kept, tileBounds(resumeBounds(bounds)).length) });
    }
}

/** Stop the download. Finished parts stay, so the same frame continues where it stopped. */
export function cancelAreaDownload() {
    controller?.abort();
    controller = null;
    useDownloads.setState({ job: null });
}

/** Forget a finished or failed download (its message was read). */
export function dismissDownload() {
    if (useDownloads.getState().job?.state !== 'running') {
        useDownloads.setState({ job: null });
    }
}

/** Overall progress 0…1 where it can be known: finished parts of all parts. */
export function downloadFraction(job: DownloadJob): number | null {
    if (job.phase === 'convert') {
        return 1;
    }
    return job.part && job.part.total > 1 ? job.part.done / job.part.total : null;
}

/** Save a catalogue field on the device. Resolves to whether it is there now. */
export async function installField(id: string): Promise<boolean> {
    if (useDownloads.getState().installs[id] !== undefined) {
        return false;
    }
    const progress = (value: number | undefined) => useDownloads.setState((state) => {
        const installs = { ...state.installs };
        if (value === undefined) {
            delete installs[id];
        } else {
            installs[id] = value;
        }
        return { installs };
    });
    progress(0);
    try {
        await installBundled(id, (fraction) => progress(fraction ?? useDownloads.getState().installs[id] ?? 0));
        toast(t('area.saved', { name: bundledArea(id)?.name ?? id }), { tone: 'ok' });
        return true;
    } catch (error) {
        toast(areaErrorText(error), { tone: 'danger' });
        return false;
    } finally {
        progress(undefined);
        libraryChanged();
    }
}
