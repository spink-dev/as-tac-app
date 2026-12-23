import Dexie, { type Table } from 'dexie';
import { z } from 'zod';
import { TrackPointSchema } from '../model/schema';

/**
 * Own paths recorded in a plan this device may not edit. They live in a database of their own, never
 * in the plan: nothing of them is synced, passed on or exported with it. They go with the plan when
 * it is deleted (`deleteProject`), because nobody could reach them any more.
 */
export const OwnTrackSchema = z.object({
    id: z.string().min(1).max(80),
    projectId: z.string().min(1).max(200),
    startedAt: z.string().max(40),
    endedAt: z.string().max(40),
    /** One list per stretch between two GPS gaps. */
    segments: z.array(z.array(TrackPointSchema).min(2).max(50000)).min(1).max(25000),
});

export type OwnTrack = z.infer<typeof OwnTrackSchema>;

class OwnTracksDatabase extends Dexie {
    tracks!: Table<OwnTrack, string>;

    constructor() {
        super('as-tac-own-tracks');
        this.version(1).stores({ tracks: 'id, projectId, [projectId+id]' });
    }
}

export const ownTracksDb = new OwnTracksDatabase();

export async function listOwnTracks(projectId: string): Promise<OwnTrack[]> {
    const rows = await ownTracksDb.tracks.where('projectId').equals(projectId).toArray();
    return rows.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export async function putOwnTrack(track: OwnTrack): Promise<void> {
    await ownTracksDb.tracks.put(track);
}

export async function deleteOwnTrack(id: string): Promise<void> {
    await ownTracksDb.tracks.delete(id);
}

/** Remove all paths of a plan and return them, for undo. */
export function takeOwnTracks(projectId: string): Promise<OwnTrack[]> {
    return ownTracksDb.transaction('rw', ownTracksDb.tracks, async () => {
        const rows = await listOwnTracks(projectId);
        await ownTracksDb.tracks.bulkDelete(rows.map((row) => row.id));
        return rows;
    });
}

/** Ids of the stored paths per plan, without loading a single point. */
export async function ownTrackIds(): Promise<Map<string, string[]>> {
    const keys = await ownTracksDb.tracks.orderBy('[projectId+id]').keys() as unknown as [string, string][];
    const byPlan = new Map<string, string[]>();
    for (const [projectId, id] of keys) {
        byPlan.set(projectId, [...(byPlan.get(projectId) ?? []), id]);
    }
    return byPlan;
}

const escapeXml = (text: string) => text.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** GPX 1.1 with one segment per stretch, so a GPS gap stays a gap in other apps. */
export function toGpx(track: OwnTrack, name: string): string {
    const segments = track.segments.map((points) => [
        '    <trkseg>',
        ...points.map((point) => `      <trkpt lat="${point.p[1].toFixed(7)}" lon="${point.p[0].toFixed(7)}"><time>${escapeXml(point.t)}</time></trkpt>`),
        '    </trkseg>',
    ].join('\n'));
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="AS-TAC" xmlns="http://www.topografix.com/GPX/1/1">',
        '  <trk>',
        `    <name>${escapeXml(name)}</name>`,
        ...segments,
        '  </trk>',
        '</gpx>',
        '',
    ].join('\n');
}
