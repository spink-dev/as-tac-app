import { describe, expect, it } from 'vitest';
import { createProject } from '../../src/core/model/factory';
import { MarkerSchema, ZoneSchema, type LngLat, type MarkerType, type Project, type Zone } from '../../src/core/model/schema';
import { buildPlanCollections, GHOST_OPACITY, markerRank, zoneLabelBeside, type RenderContext } from '../../src/map/planFeatures';
import { DRAG_LAYERS, HIT_LAYERS, PLAN_KEYS } from '../../src/map/planLayers';
import { bearingLabel } from '../../src/core/geo/bearingLabel';

const at = (x: number, y = 0): LngLat => [11.8 + x / 1000, 52.38 + y / 1000];
let count = 0;
const marker = (type: MarkerType, pos: LngLat, extra: { label?: string; phaseIds?: string[] } = {}) => MarkerSchema.parse({ kind: 'marker', id: `m${count++}`, type, pos, ...extra });
const context = (extra: Partial<RenderContext> = {}): RenderContext => ({ mode: 'plan', phaseId: null, streamer: 'off', selection: new Set(), bearingUnit: 'deg', briefingInk: [], streamerInk: [], ...extra });

function plan(elements: Project['elements'], phases: Project['phases'] = []): Project {
    const project = createProject({ name: 'P', areaId: null });
    return { ...project, phases, elements: elements.map((element) => ({ ...element, layerId: project.layers[0].id })) };
}

const build = (project: Project, extra: Partial<RenderContext> = {}) => buildPlanCollections(project, context(extra), 1, false);
const where = (collections: ReturnType<typeof build>, id: string) => PLAN_KEYS.filter((key) => collections[key].features.some((f) => String(f.properties?.id) === id));
const props = (collections: ReturnType<typeof build>, key: 'points' | 'places', id: string) => collections[key].features.find((f) => f.properties?.id === id)?.properties;

describe('order of importance', () => {
    it('ranks headquarters over objectives over units over buildings', () => {
        const ranks = (['hq', 'objective', 'unit', 'poi'] as const).map(markerRank);
        expect([...ranks].sort((a, b) => b - a)).toEqual(ranks);
        expect(new Set(ranks).size).toBe(4);
    });

    it('draws buildings as quiet places, and a selected one like any marker', () => {
        const poi = marker('poi', at(0), { label: '814' });
        const hq = marker('hq', at(1), { label: 'Miliz HQ' });
        const project = plan([poi, hq]);
        expect(where(build(project), poi.id)).toEqual(['places']);
        expect(where(build(project), hq.id)).toEqual(['points']);
        expect(where(build(project, { selection: new Set([poi.id]) }), poi.id)).toEqual(['points']);
    });

    it('gives every object of a crowded plan a mark that can be tapped', () => {
        const elements = Array.from({ length: 200 }, (_, i) => marker(i % 9 === 0 ? 'hq' : 'poi', at(i % 5, i % 3), { label: String(i) }));
        const collections = build(plan(elements));
        expect(elements.filter((e) => where(collections, e.id).length === 0)).toEqual([]);
        expect(HIT_LAYERS).toEqual(expect.arrayContaining(['plan-markers', 'plan-poi']));
        expect(DRAG_LAYERS).toContain('plan-poi');
    });
});

describe('zone beside its marker', () => {
    const square: Zone = ZoneSchema.parse({ kind: 'zone', id: 'z', category: 'safe', pattern: 'hatch', fillOpacity: 0.2, shape: { type: 'polygon', points: [at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)] } });

    it('says only the rest of the name when the marker already says the first part', () => {
        expect(zoneLabelBeside('Miliz HQ Safe Zone', square, [{ label: 'Miliz HQ', pos: at(0) }])).toBe('Safe Zone');
    });

    it('keeps the full name when the marker is elsewhere or only shares a word start', () => {
        expect(zoneLabelBeside('Miliz HQ Safe Zone', square, [{ label: 'Miliz HQ', pos: at(5) }])).toBe('Miliz HQ Safe Zone');
        expect(zoneLabelBeside('Milizlager', square, [{ label: 'Miliz', pos: at(0) }])).toBe('Milizlager');
    });
});

describe('planning in one phase', () => {
    const phases = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
    const other = marker('unit', at(0), { label: 'Eins', phaseIds: ['a'] });
    const same = marker('unit', at(1), { label: 'Zwei', phaseIds: ['b'] });
    const project = plan([other, same], phases);

    it('makes objects of other phases faint instead of hiding them', () => {
        const collections = build(project, { focusPhaseId: 'b' });
        expect(props(collections, 'points', other.id)?.op).toBeCloseTo(GHOST_OPACITY);
        expect(props(collections, 'points', same.id)?.op ?? 1).toBe(1);
    });

    it('never makes a selected object faint', () => {
        const collections = build(project, { focusPhaseId: 'b', selection: new Set([other.id]) });
        expect(props(collections, 'points', other.id)?.op ?? 1).toBe(1);
    });

    it('leaves the field and the briefing alone', () => {
        const field = build(project, { mode: 'field', focusPhaseId: 'b' });
        expect(props(field, 'points', other.id)?.op ?? 1).toBe(1);
        expect(where(build(project, { mode: 'briefing', phaseId: 'b', focusPhaseId: 'a' }), other.id)).toEqual([]);
    });
});

describe('saved bearings', () => {
    const bearing = { kind: 'bearing' as const, id: 'b', start: at(0), end: at(2) };
    const text = (extra: Partial<RenderContext> = {}) => build(plan([bearing]), extra).labels.features.map((f) => String(f.properties?.text)).join();

    it('always name their north, like the label shown while drawing', () => {
        expect(text()).toContain(bearingLabel(90, at(0), 'deg', 'true'));
        expect(text({ northRef: 'magnetic' })).toContain(bearingLabel(90, at(0), 'deg', 'magnetic'));
    });
});
