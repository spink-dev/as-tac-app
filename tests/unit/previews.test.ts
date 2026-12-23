import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import maps from '../../src/config/maps.json';
import { clipLine, clipRing, decodePaths, encodePaths, makeSketch, SKETCH_VERSION, type Sketch } from '../../src/features/library/preview/sketch';
import { frameFor, scaleBar } from '../../src/features/library/preview/draw';
import { makePlanSketch } from '../../src/features/library/preview/plan';
import { createProject } from '../../src/core/model/factory';
import { boundsSizeM, type Bounds } from '../../src/core/geo/geo';

describe('shipped field previews', () => {
    it.each(maps.fields.map((field) => [field.id, field] as const))('%s belongs to its map data', (_id, field) => {
        const sketch = JSON.parse(readFileSync(new URL(`../../src/features/library/preview/fields/${field.id}.json`, import.meta.url), 'utf8')) as Sketch;
        expect(sketch.v).toBe(SKETCH_VERSION);
        // A changed map needs `node scripts/build-previews.mjs`.
        expect(sketch.sha).toBe(field.sha256);
        expect(sketch.bounds).toEqual(field.bounds);
        expect(Object.keys(sketch.lines).length + Object.keys(sketch.fills).length).toBeGreaterThan(1);
    });
});

describe('sketch', () => {
    it('writes and reads paths, also negative and large steps', () => {
        const paths: [number, number][][] = [[[0, 0], [3000, 12], [5, 2999]], [[7, 7], [6, 6]]];
        expect(decodePaths(encodePaths(paths))).toEqual(paths);
        expect(decodePaths('')).toEqual([]);
    });

    it('cuts at the edge of the area', () => {
        expect(clipLine([[-10, 5], [20, 5]], 10, 10)).toEqual([[[0, 5], [10, 5]]]);
        // Out and in again: two parts, not one across the outside.
        expect(clipLine([[5, 5], [5, 20], [8, 20], [8, 5]], 10, 10)).toHaveLength(2);
        expect(clipLine([[-5, -5], [-1, -1]], 10, 10)).toEqual([]);
        const ring = clipRing([[-5, -5], [5, -5], [5, 5], [-5, 5]], 10, 10);
        expect(Math.min(...ring.flat())).toBe(0);
        expect(Math.max(...ring.flat())).toBe(5);
    });

    it('keeps what a preview shows and nothing outside the bounds', () => {
        const bounds: Bounds = [11, 52, 11.02, 52.01];
        const data: GeoJSON.FeatureCollection = {
            type: 'FeatureCollection',
            features: [
                { type: 'Feature', properties: { landuse: 'forest' }, geometry: { type: 'Polygon', coordinates: [[[10.9, 51.9], [11.01, 51.9], [11.01, 52.1], [10.9, 52.1], [10.9, 51.9]]] } },
                { type: 'Feature', properties: { highway: 'track' }, geometry: { type: 'LineString', coordinates: [[11, 52], [11.02, 52.01]] } },
                { type: 'Feature', properties: { place: 'village', name: 'Dorf' }, geometry: { type: 'Point', coordinates: [11.01, 52.005] } },
                { type: 'Feature', properties: { place: 'village', name: 'Weit weg' }, geometry: { type: 'Point', coordinates: [12, 52.005] } },
            ],
        };
        const sketch = makeSketch(data, bounds, 'x', 'full');
        expect(decodePaths(sketch.fills.wood).flat().every(([x, y]) => x >= 0 && y >= 0 && x <= sketch.w && y <= sketch.h)).toBe(true);
        expect(decodePaths(sketch.lines.track)[0]).toHaveLength(2);
        expect(sketch.places.map((place) => place[0])).toEqual(['Dorf']);
    });
});

describe('frame', () => {
    const area: Bounds = [11, 52, 11.06, 52.04];

    it('fills the picture with the area', () => {
        const frame = frameFor(null, area, 600, 300)!;
        const size = boundsSizeM(area);
        expect(size.width * frame.scale).toBeGreaterThanOrEqual(595);
        expect(size.height * frame.scale).toBeGreaterThanOrEqual(295);
    });

    it('shows ground around a single marker and stays inside the area', () => {
        const frame = frameFor([11.001, 52.001, 11.001, 52.001], area, 600, 300)!;
        expect(600 / frame.scale).toBeGreaterThan(900);
        const halfLng = 300 / frame.scale / (111320 * Math.cos((frame.center[1] * Math.PI) / 180));
        expect(frame.center[0] - halfLng).toBeGreaterThanOrEqual(11 - 1e-4);
    });

    it('shows a plan that lies off its area, and nothing for an empty plan without one', () => {
        expect(frameFor([8, 47, 8.01, 47.01], area, 600, 300)!.center[0]).toBeCloseTo(8.005);
        expect(frameFor(null, null, 600, 300)).toBeNull();
    });

    it('labels the scale with a round length', () => {
        expect(scaleBar({ scale: 0.1, center: [0, 0] }, 110)).toEqual({ meters: 1000, px: 100 });
        expect(scaleBar({ scale: 0.5, center: [0, 0] }, 110)).toEqual({ meters: 200, px: 100 });
    });
});

describe('plan sketch', () => {
    it('leaves out hidden layers and briefing ink', () => {
        const project = createProject({ name: 'P', areaId: null });
        const [layer] = project.layers;
        project.layers = [{ ...layer, visible: false }, { ...layer, id: 'shown', visible: true }];
        project.elements.push({ kind: 'marker', id: 'a', layerId: layer.id, pos: [11, 52], type: 'unit' }, { kind: 'marker', id: 'b', layerId: 'shown', pos: [11.01, 52], type: 'poi' });
        project.drawings.push({ id: 's', points: [[1, 1], [2, 2]], color: '#ff0000', width: 2, opacity: 1, briefingOnly: true });
        const sketch = makePlanSketch(project);
        expect(sketch.marks).toHaveLength(1);
        expect(sketch.ink).toHaveLength(0);
        expect(sketch.bounds).toEqual([11.01, 52, 11.01, 52]);
    });
});
