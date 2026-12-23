import { describe, expect, it } from 'vitest';
import { OwnTrackSchema, toGpx, type OwnTrack } from '../../src/core/storage/ownTracks';

const point = (lng: number, lat: number, s: number) => ({ p: [lng, lat] as [number, number], t: `2026-12-23T20:00:${String(s).padStart(2, '0')}.000Z`, acc: 8 });
const track: OwnTrack = {
    id: 'path_1', projectId: 'plan_1', startedAt: '2026-12-23T20:00:00.000Z', endedAt: '2026-12-23T20:01:00.000Z',
    segments: [[point(11.8187, 52.3832, 0), point(11.819, 52.3834, 10)], [point(11.82, 52.384, 40), point(11.8203, 52.3842, 50)]],
};

describe('own paths outside the plan', () => {
    it('writes one GPX segment per stretch, latitude first by name, with times', () => {
        const gpx = toGpx(track, 'A & B <"x">');
        expect(gpx.match(/<trkseg>/g)).toHaveLength(2);
        expect(gpx.match(/<trkpt /g)).toHaveLength(4);
        expect(gpx).toContain('<trkpt lat="52.3832000" lon="11.8187000"><time>2026-12-23T20:00:00.000Z</time></trkpt>');
        expect(gpx).toContain('<name>A &#38; B &#60;&#34;x&#34;&#62;</name>');
    });

    it('refuses damaged rows from a file', () => {
        expect(OwnTrackSchema.safeParse(track).success).toBe(true);
        expect(OwnTrackSchema.safeParse({ ...track, segments: [] }).success).toBe(false);
        expect(OwnTrackSchema.safeParse({ ...track, segments: [[{ p: [999, 0], t: '' }, point(1, 1, 1)]] }).success).toBe(false);
    });
});
