import { create } from 'zustand';
import { formatDateTime, t } from '../../i18n';
import { saveFile, shareFile, isIos } from '../../core/files/save';
import { usePrefs } from '../../core/store/prefs';
import { toast } from '../../core/store/ui';
import { requestPersistence } from '../../core/storage/db';
import { deleteOwnTrack, listOwnTracks, putOwnTrack, toGpx, type OwnTrack } from '../../core/storage/ownTracks';

/** Paths of the open plan that are kept on this device only (see core/storage/ownTracks.ts). */
interface OwnTracksState {
    projectId: string | null;
    tracks: OwnTrack[];
}

export const useOwnTracks = create<OwnTracksState>(() => ({ projectId: null, tracks: [] }));

const byStart = (tracks: OwnTrack[]) => [...tracks].sort((a, b) => a.startedAt.localeCompare(b.startedAt));

export async function openOwnTracks(projectId: string | null): Promise<void> {
    if (useOwnTracks.getState().projectId !== projectId) {
        useOwnTracks.setState({ projectId, tracks: [] });
    }
    if (!projectId) {
        return;
    }
    const stored = await listOwnTracks(projectId);
    useOwnTracks.setState((state) => {
        if (state.projectId !== projectId) {
            return state;
        }
        // One saved while reading stays.
        return { tracks: byStart([...stored, ...state.tracks.filter((track) => !stored.some((row) => row.id === track.id))]) };
    });
}

/** Resolves once the path is on disk. */
export async function keepOwnTrack(track: OwnTrack): Promise<void> {
    await putOwnTrack(track);
    // The browser should not clear away the only copy.
    void requestPersistence();
    useOwnTracks.setState((state) => (state.projectId === track.projectId && !state.tracks.some((row) => row.id === track.id) ? { tracks: byStart([...state.tracks, track]) } : state));
}

export async function removeOwnTrack(track: OwnTrack): Promise<void> {
    await deleteOwnTrack(track.id);
    useOwnTracks.setState((state) => ({ tracks: state.tracks.filter((row) => row.id !== track.id) }));
}

export const ownTrackName = (track: OwnTrack) => formatDateTime(track.startedAt, usePrefs.getState().locale);

export async function exportOwnTrack(track: OwnTrack): Promise<void> {
    const blob = new Blob([toGpx(track, ownTrackName(track))], { type: 'application/gpx+xml' });
    const filename = `AS-TAC-${track.startedAt.slice(0, 16).replace(/[:T]/g, '-')}.gpx`;
    if (!isIos()) {
        // Chrome's share sheet would only take it as .txt, which no map app opens.
        saveFile(blob, filename);
        toast(t('field.pathExported'), { tone: 'ok' });
        return;
    }
    if (await shareFile(blob, filename, t('field.pathsTitle')) !== 'cancelled') {
        toast(t('field.pathExported'), { tone: 'ok' });
    }
}
