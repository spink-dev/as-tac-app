import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { BUNDLED_AREAS } from '../../src/core/areas/catalog';
import { areaUsers, removeArea, restoreArea } from '../../src/core/areas/store';
import { db, type ProjectIndexRow } from '../../src/core/storage/db';
import { ElementSchema } from '../../src/core/model/schema';
import { tileBounds } from '../../src/core/areas/overpass';
import { backupDue, largestBackup } from '../../src/features/library/backup';
import { defaultPlanName, freeName, mapState, searchFields, sortPlans } from '../../src/features/library/model';
import { FRAME_SIZES, frameMeters, frameZoom, sizeCovering } from '../../src/features/areas/frame';
import { toElements } from '../../src/features/share/geoFiles';
import type { Bounds } from '../../src/core/geo/geo';

const row = (id: string, name: string, updatedAt: string, areaId: string | null = null): ProjectIndexRow => ({ id, name, updatedAt, areaId, elementCount: 0 });

describe('finding and ordering', () => {
    it('finds every catalogue field by its name and by its place', () => {
        for (const area of BUNDLED_AREAS) {
            expect(searchFields(area.name, 'de')).toContain(area);
            expect(searchFields(area.place, 'de')).toContain(area);
        }
    });

    it('ignores accents and case, and finds a country in the display language', () => {
        expect(searchFields('BARENKOPF', 'de').map((area) => area.name)[0]).toMatch(/^Bärenkopf/);
        expect(searchFields('Schweiz', 'de').every((area) => area.country === 'CH')).toBe(true);
        expect(searchFields('Switzerland', 'en').length).toBe(searchFields('Schweiz', 'de').length);
        expect(searchFields('  ', 'de')).toEqual([]);
        expect(searchFields('gibtesnicht', 'de')).toEqual([]);
    });

    it('sorts by change, name or field, pinned plans first', () => {
        const rows = [row('1', 'Zug 10', '2026-01-01', 'b'), row('2', 'Zug 9', '2026-01-03', 'c'), row('3', 'Ärzte', '2026-01-02', 'a')];
        const ids = (sort: 'changed' | 'name' | 'field', pins: string[] = []) => sortPlans(rows, sort, new Set(pins), (r) => r.areaId ?? '', 'de').map((r) => r.id).join('');
        expect(ids('changed')).toBe('231');
        expect(ids('name')).toBe('321');
        expect(ids('field')).toBe('312');
        expect(ids('changed', ['1'])).toBe('123');
    });

    it('names a new plan after field and day, never twice the same', () => {
        const now = new Date(2026, 11, 23);
        const first = defaultPlanName('Bärenkopf · Fort', 'Plan', 'de', new Set(), now);
        expect(first).toBe('Bärenkopf 23.12.2026');
        expect(defaultPlanName('Bärenkopf · Fort', 'Plan', 'de', new Set([first]), now)).toBe(`${first} (2)`);
        expect(defaultPlanName(null, 'Plan', 'de', new Set(), now)).toBe('Plan 23.12.2026');
    });

    it('numbers a copy onwards instead of adding brackets to brackets', () => {
        expect(freeName('Zug 2', new Set())).toBe('Zug 2');
        expect(freeName('Zug 2', new Set(['Zug 2']))).toBe('Zug 2 (2)');
        expect(freeName('Zug 2 (2)', new Set(['Zug 2', 'Zug 2 (2)']))).toBe('Zug 2 (3)');
        expect(freeName('x'.repeat(500), new Set()).length).toBe(500);
    });

    it('reminds of a backup only with something to lose, and not again within a week', () => {
        const now = Date.parse('2026-12-23T12:00:00Z');
        const ago = (days: number) => new Date(now - days * 86400000).toISOString();
        const twoDays = now - 2 * 86400000;
        expect(backupDue({ lastAt: null, total: 1, changed: 1 }, now, now, 0)).toBe(false);
        expect(backupDue({ lastAt: null, total: 1, changed: 1 }, twoDays, now, 0)).toBe(true);
        expect(backupDue({ lastAt: null, total: 3, changed: 3 }, now, now, 0)).toBe(true);
        expect(backupDue({ lastAt: ago(8), total: 3, changed: 1 }, now, now, 0)).toBe(true);
        expect(backupDue({ lastAt: ago(2), total: 3, changed: 1 }, now, now, 0)).toBe(false);
        expect(backupDue({ lastAt: ago(30), total: 3, changed: 0 }, now, now, 0)).toBe(false);
        expect(backupDue({ lastAt: null, total: 9, changed: 9 }, twoDays, now, now - 86400000)).toBe(false);
    });

    it('says what did not fit into a backup', async () => {
        type Create = NonNullable<Parameters<typeof largestBackup>[1]>;
        const fits = (accept: (options: { areas?: boolean; pictures?: boolean }) => boolean): Create => async (options = {}) => {
            if (!accept(options)) {
                throw new Error('backup-too-large');
            }
            return { plans: 1 } as Awaited<ReturnType<Create>>;
        };
        expect((await largestBackup(true, fits(() => true))).left).toBeNull();
        expect((await largestBackup(true, fits((options) => !options.areas))).left).toBe('areas');
        expect((await largestBackup(false, fits(() => true))).left).toBeNull();
        expect((await largestBackup(true, fits((options) => options.pictures === false))).left).toBe('pictures');
        await expect(largestBackup(true, fits(() => false))).rejects.toThrow('backup-too-large');
        await expect(largestBackup(false, async () => Promise.reject(new Error('backup-empty')))).rejects.toThrow('backup-empty');
    });

    it('tells apart: map here, still to load, missing, none', () => {
        expect(mapState(null, [], true).kind).toBe('none');
        expect(mapState('mahlwinkel', [], true).kind).toBe('here');
        expect(mapState('mahlwinkel', [], false).kind).toBe('loadable');
        expect(mapState('eigenes', [], true).kind).toBe('missing');
    });
});

describe('download frame', () => {
    const square = (meters: number, lat: number): Bounds => {
        const dLat = meters / 2 / 111320;
        const dLng = dLat / Math.cos((lat * Math.PI) / 180);
        return [8 - dLng, lat - dLat, 8 + dLng, lat + dLat];
    };

    it('asks the public service for no more parts than the size needs', () => {
        for (const lat of [38, 47, 60]) {
            expect(FRAME_SIZES.map((size) => tileBounds(square(frameMeters(size), lat)).length)).toEqual([1, 1, 4, 9]);
        }
    });

    it('zooms so that the frame covers its size', () => {
        const zoom = frameZoom(1980, 400, 47);
        const metersPerPixel = (40075016.686 * Math.cos((47 * Math.PI) / 180)) / (512 * 2 ** zoom);
        expect(metersPerPixel * 400).toBeCloseTo(1980, 3);
    });

    it('covers a found place, and stays small for a region', () => {
        expect(sizeCovering(square(300, 47))).toBe(2);
        expect(sizeCovering(square(3000, 47))).toBe(4);
        expect(sizeCovering(square(80000, 47))).toBe(2);
    });
});

describe('GPX and KML content', () => {
    it('becomes valid plan elements, with recorded and planned lines apart', () => {
        const result = toElements({
            points: [{ name: 'Treff <b>1</b>\u0007', note: '', pos: [8, 47] }],
            lines: [{ name: 'Lauf', recorded: true, points: [[8, 47], [8.01, 47.01]] }, { name: '', recorded: false, points: [[8, 47], [8.02, 47]] }],
            areas: [{ name: 'Feld', points: [[8, 47], [8.01, 47], [8.01, 47.01], [8, 47]] }],
        });
        expect(result.elements.every((element) => ElementSchema.safeParse(element).success)).toBe(true);
        expect(result).toMatchObject({ points: 1, lines: 2, areas: 1, skipped: 0 });
        expect(result.elements.flatMap((element) => (element.kind === 'route' ? [element.style] : []))).toEqual(['actual', 'planned']);
        expect(result.elements.find((element) => element.kind === 'marker')?.label).toBe('Treff 1');
    });

    it('skips broken positions and lines without length, and says so', () => {
        const result = toElements({
            points: [{ name: 'gut', note: '', pos: [8, 47] }, { name: 'NaN', note: '', pos: [NaN, 47] }, { name: 'weit', note: '', pos: [999, 47] }],
            lines: [{ name: 'Punkt', recorded: true, points: [[8, 47], [8, 47]] }],
            areas: [],
        });
        expect(result.elements).toHaveLength(1);
        expect(result.skipped).toBe(3);
        expect(() => toElements({ points: [], lines: [], areas: [] })).toThrow('geo-empty');
    });

    it('thins a very long recording and respects the room in the plan', () => {
        const points = Array.from({ length: 60000 }, (_, i): [number, number] => [8 + i * 1e-5, 47 + Math.sin(i / 3) * 1e-3]);
        const [route] = toElements({ points: [], lines: [{ name: 'lang', recorded: true, points }], areas: [] }).elements;
        expect(route.kind === 'route' ? route.points.length : Infinity).toBeLessThanOrEqual(2000);
        expect(ElementSchema.safeParse(route).success).toBe(true);
        const many = Array.from({ length: 10 }, () => ({ name: '', note: '', pos: [8, 47] as [number, number] }));
        expect(toElements({ points: many, lines: [], areas: [] }, 4)).toMatchObject({ points: 4, skipped: 6 });
    });
});

describe('removing an area', () => {
    beforeEach(async () => {
        await Promise.all([db.areas.clear(), db.areaMeta.clear(), db.projectIndex.clear()]);
    });

    it('can be undone and names its plans', async () => {
        const meta = { id: 'wald', name: 'Wald', sha256: 'x', bounds: [8, 47, 8.01, 47.01], byteSize: 1 } as unknown as Parameters<typeof restoreArea>[0]['meta'];
        const stored = { id: 'wald', meta, data: { type: 'FeatureCollection' as const, features: [] } };
        await db.areas.put(stored);
        await db.areaMeta.put({ id: 'wald', meta });
        await db.projectIndex.put(row('1', 'Zug 1', '2026-01-01', 'wald'));
        expect(await areaUsers('wald')).toEqual(['Zug 1']);
        const removed = await removeArea('wald');
        expect(await db.areaMeta.count()).toBe(0);
        await restoreArea(removed!);
        expect(await db.areas.get('wald')).toEqual(stored);
        expect(await db.areaMeta.get('wald')).toEqual({ id: 'wald', meta });
    });
});
