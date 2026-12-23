import { readFileSync } from 'node:fs';
import { deflateSync } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';
import { areaParcel, groupOf, openAreaParcel, packArea, parcelUse, storeAreaParcel } from '../../src/core/areas/parcel';
import { BUNDLED_AREAS, getArea, saveArea } from '../../src/core/areas/store';
import { MAP_GROUPS, type AreaPackage, type MapGroup } from '../../src/core/areas/types';
import { openReceived, packBundle, packParts } from '../../src/core/relay/bundle';
import { packEnvelope, readEnvelope } from '../../src/core/relay/envelope';
import { MAX_PAYLOAD } from '../../src/core/relay/fountain';
import { applyBundle, makeOffer } from '../../src/core/relay/receive';
import { sendable } from '../../src/core/relay/content';
import { lookAtExtras, takeExtras } from '../../src/core/relay/extras';
import { buildMahlwinkelProject } from '../../src/core/templates/mahlwinkel';
import { sha256Hex } from '../../src/core/storage/assets';
import { db } from '../../src/core/storage/db';

const ALL = [...MAP_GROUPS];
const parse = (file: string) => JSON.parse(readFileSync(`public${file}`, 'utf8')) as GeoJSON.FeatureCollection;

async function put(id: string, data: GeoJSON.FeatureCollection, more: Partial<AreaPackage> = {}) {
    const text = JSON.stringify(data);
    return saveArea({
        format: 'as-tac-map', formatVersion: 1, id, name: 'Feld', bounds: [11.809, 52.375, 11.84, 52.387], dataTimestamp: '2026-10-01T00:00:00Z', source: 'test',
        attribution: '© OpenStreetMap contributors', license: 'ODbL 1.0', byteSize: text.length, sha256: await sha256Hex(text), origin: 'download', data, ...more,
    });
}
const field = () => parse('/maps/mahlwinkel.geojson');
const parcelOf = async (id: string, groups: MapGroup[] = ALL) => areaParcel(await packArea(id), groups);

beforeEach(async () => {
    await Promise.all([db.areas.clear(), db.areaMeta.clear(), db.projects.clear(), db.projectIndex.clear()]);
});

describe('maps passed on', () => {
    it('carries every prepared field unchanged, well below its file size', async () => {
        for (const area of BUNDLED_AREAS) {
            const data = parse(area.file);
            await put(area.id, data, { bounds: area.bounds });
            const bytes = await parcelOf(area.id);
            const { head, data: got } = await openAreaParcel(bytes);
            expect(head.whole).toBe(true);
            expect(head.sha256, area.id).toBe(area.sha256);
            expect(JSON.stringify(got) === JSON.stringify(data), area.id).toBe(true);
            expect(bytes.length).toBeLessThan(area.bytes / 4);
            expect(bytes.length).toBeLessThan(MAX_PAYLOAD / 2);
        }
    }, 120000);

    it('keeps what columns cannot express: more decimals, heights, odd keys', async () => {
        const data = { type: 'FeatureCollection', features: [
            { type: 'Feature', properties: { highway: 'track', n: 3 }, geometry: { type: 'LineString', coordinates: [[11.812345678912, 52.38], [11.82, 52.381]] } },
            { type: 'Feature', properties: { power: 'generator' }, geometry: { type: 'Point', coordinates: [11.82, 52.38, 143.5] } },
            { type: 'Feature', properties: {}, id: 7, geometry: { type: 'MultiPolygon', coordinates: [[[[-0.5, 52], [0.5, 52], [0.5, 53], [-0.5, 52]]]] } },
        ] } as GeoJSON.FeatureCollection;
        await put('eigene', data);
        expect((await openAreaParcel(await parcelOf('eigene'))).data).toEqual(data);
        expect(JSON.stringify((await openAreaParcel(await parcelOf('eigene'))).data)).toBe(JSON.stringify(data));
    });

    it('sends only the chosen groups, each feature in one of them', async () => {
        const data = field();
        await put('a', data);
        const packed = await packArea('a');
        expect(packed.groups.reduce((sum, group) => sum + group.count, 0)).toBe(data.features.length);
        const { head, data: got } = await openAreaParcel(await areaParcel(packed, ['roads', 'buildings']));
        expect(head.whole).toBe(false);
        expect(got.features).toEqual(data.features.filter((feature) => ['roads', 'buildings'].includes(groupOf(feature))));
    });

    it('refuses anything altered or oversized', async () => {
        await put('a', field());
        const bytes = await parcelOf('a');
        for (const at of [2, 60, 700, 5000, bytes.length - 3]) {
            const bad = bytes.slice();
            bad[at] ^= 1;
            await expect(openAreaParcel(bad)).rejects.toThrow();
        }
        await expect(openAreaParcel(bytes.slice(0, -1))).rejects.toThrow('relay-format');
        await expect(openAreaParcel(new Uint8Array([...bytes, 0]))).rejects.toThrow('relay-format');
        const bomb = deflateSync(new Uint8Array(40 * 1024 * 1024), { level: 9 });
        const head = new TextEncoder().encode(JSON.stringify({ v: 1, id: 'a', name: '', bounds: [1, 1, 2, 2], time: '', source: '', whole: true, sha256: '0'.repeat(64), groups: [{ g: 'roads', n: 1, size: bomb.length }] }));
        const bombed = new Uint8Array(4 + head.length + bomb.length);
        new DataView(bombed.buffer).setUint32(0, head.length);
        bombed.set(head, 4);
        bombed.set(bomb, 4 + head.length);
        await expect(openAreaParcel(bombed)).rejects.toThrow();
    });

    it('adds parts to parts, completes them, and never touches a whole map', async () => {
        const data = field();
        await put('a', data);
        const roads = await openAreaParcel(await parcelOf('a', ['roads']));
        const houses = await openAreaParcel(await parcelOf('a', ['buildings']));
        const whole = await openAreaParcel(await parcelOf('a'));
        expect((await storeAreaParcel(roads)).partial).toBeUndefined();
        expect((await getArea('a'))!.data.features).toHaveLength(data.features.length);
        await db.areas.clear();
        await db.areaMeta.clear();
        expect((await storeAreaParcel(roads)).partial).toEqual(['roads']);
        expect(parcelUse((await getArea('a'))!.meta, roads.head)).toBe('have');
        expect((await storeAreaParcel(houses)).partial).toEqual(['roads', 'buildings']);
        expect((await getArea('a'))!.data.features).toHaveLength(roads.data.features.length + houses.data.features.length);
        // Passing parts on never claims to be the whole map.
        expect((await openAreaParcel(await parcelOf('a'))).head.whole).toBe(false);
        expect((await storeAreaParcel(whole)).partial).toBeUndefined();
        expect(JSON.stringify((await getArea('a'))!.data)).toBe(JSON.stringify(data));
    });

    it('stores a prepared field under its own id, as good as downloaded', async () => {
        const area = BUNDLED_AREAS.find((item) => item.id !== 'mahlwinkel')!;
        await put(area.id, parse(area.file), { bounds: area.bounds });
        const parcel = await openAreaParcel(await parcelOf(area.id));
        await db.areas.clear();
        await db.areaMeta.clear();
        const meta = await storeAreaParcel(parcel);
        expect([meta.id, meta.origin, meta.sha256]).toEqual([area.id, 'bundled', area.sha256]);
    });
});

describe('plan and map in one transfer', () => {
    async function plan(areaId: string | null, revision = 1000, name = 'Plan') {
        const project = { ...buildMahlwinkelProject('de'), id: 'plan_x', name, areaId };
        return packBundle({ planId: 'relay-1', revision, signedAt: new Date(revision).toISOString(), by: 'A', seen: {}, project: sendable(project), signing: null });
    }

    it('keeps the plan byte for byte and its own form when it goes alone', async () => {
        const bundle = await plan('a');
        expect(packParts({ plan: bundle.bytes, area: null, terrain: null })).toBe(bundle.bytes);
        await put('a', field());
        const bytes = packParts({ plan: bundle.bytes, area: await parcelOf('a'), terrain: null });
        const got = await openReceived(bytes);
        expect(got.kind).toBe('pack');
        if (got.kind === 'pack') {
            expect(Array.from(got.plan!.bytes)).toEqual(Array.from(bundle.bytes));
            expect(got.area!.data.features).toHaveLength(430);
        }
    });

    it('refuses parts that do not belong together, and packs in packs', async () => {
        await put('a', field());
        const area = await parcelOf('a');
        const other = await plan('b');
        await expect(openReceived(packParts({ plan: other.bytes, area, terrain: null }))).rejects.toThrow('relay-format');
        const inner = packParts({ plan: null, area, terrain: null });
        await expect(openReceived(packEnvelope({ kind: 'pack', plan: inner, area: null, terrain: null }))).rejects.toThrow('relay-format');
        expect(readEnvelope(inner).kind).toBe('pack');
    });

    it('brings the map to a device that has neither, and to one that has the plan', async () => {
        await put('a', field());
        const area = await parcelOf('a');
        await db.areas.clear();
        await db.areaMeta.clear();
        const got = await openReceived(packParts({ plan: (await plan('a')).bytes, area, terrain: null }));
        if (got.kind !== 'pack' || !got.plan) {
            throw new Error('no plan');
        }
        expect((await makeOffer(got.plan)).missing.area).toBe(true);
        expect(await lookAtExtras(got)).toMatchObject({ map: 'new', ground: null, useful: true });
        await takeExtras(got);
        const applied = await applyBundle(got.plan, (await makeOffer(got.plan)).decision.kind === 'copy' ? 'copy' : 'accept');
        expect((await db.projects.get(applied.projectId))).toBeTruthy();
        expect((await getArea('a'))!.data.features).toHaveLength(430);
        expect(await lookAtExtras(got)).toMatchObject({ map: 'have', useful: false });
    });
});
