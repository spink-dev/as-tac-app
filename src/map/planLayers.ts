import type { GeoJSONSource, LayerSpecification, Map as MlMap } from 'maplibre-gl';
import { EMPTY_FC, FONT } from './basemap';
import type { Palette } from './palette';
import type { PlanCollections } from './planFeatures';
import { ANCHOR_OFFSET } from './icons';

export const PLAN_SOURCES = ['plan-zones', 'plan-lines', 'plan-points', 'plan-places', 'plan-labels', 'plan-ink', 'grid', 'tracks', 'gps', 'nav', 'draft', 'edit'] as const;
export type PlanSource = typeof PLAN_SOURCES[number];

/** Layers that can be picked by tapping. Order: topmost first. */
export const HIT_LAYERS = [
    'plan-markers', 'plan-marker-labels-key', 'plan-marker-labels', 'plan-text', 'plan-poi', 'plan-poi-labels', 'plan-poi-numbers',
    'plan-line-hit', 'plan-zone-line-hit', 'plan-zone-fill',
];
/** Layers a press may grab and drag. Zone fills are never grabbed: a press inside an AO must pan the map. */
export const DRAG_LAYERS = HIT_LAYERS.filter((id) => id !== 'plan-zone-fill');
export const INK_LAYER = 'plan-ink';
export const FIRST_PLAN_LAYER = 'grid-line';

/** Layer and ghost opacity, times the briefing's fade between phases (feature state, see phaseFade). */
const op = ['*', ['coalesce', ['get', 'op'], 1], ['coalesce', ['feature-state', 'fade'], 1]];
/** Fingers need larger handles; the touch area around them is larger still (interaction.ts). */
const COARSE = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
const isSel = ['==', ['get', 'sel'], 1];

function layers(p: Palette): LayerSpecification[] {
    const w = ['coalesce', ['get', 'width'], 3];
    const widthPlus = (extra: number) => ['interpolate', ['linear'], ['zoom'], 12, ['+', ['*', w, 0.7], extra], 16, ['+', w, extra], 19, ['+', ['*', w, 1.5], extra]];
    const lineWidth = widthPlus(0);
    const lineLayer = (id: string, dash: string, dasharray?: number[]): LayerSpecification => ({
        id, type: 'line', source: 'plan-lines', filter: ['==', ['get', 'dash'], dash] as never,
        layout: { 'line-cap': dash === 'solid' ? 'round' : 'butt', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'] as never, 'line-width': lineWidth as never, 'line-opacity': op as never, ...(dasharray ? { 'line-dasharray': dasharray } : {}) },
    });
    const isMarker = ['==', ['get', 'role'], 'marker'];
    const anchorOffset = ['match', ['get', 'anchor'],
        'hq', ['literal', ANCHOR_OFFSET.hq], 'flag', ['literal', ANCHOR_OFFSET.flag], 'pin', ['literal', ANCHOR_OFFSET.pin], ['literal', ANCHOR_OFFSET.center]] as never;
    // Close up every label shows, even if two touch: whoever zooms in sees everything.
    const allowClose = ['step', ['zoom'], false, 18, true] as never;
    /**
     * Label of a symbol, in a layer of its own: a label without room leaves its symbol standing.
     * Placement runs from the topmost layer down, so the layer order is the order of importance.
     */
    // Lower goes first: by importance, then the shorter name, which leaves its neighbour more room.
    const labelOrder = ['-', ['/', ['length', ['get', 'text']], 1000], ['get', 'rank']];
    const label = (id: string, source: PlanSource, filter: unknown, layout: Record<string, unknown> = {}, zoom: { minzoom?: number } = {}): LayerSpecification => ({
        id, type: 'symbol', source, ...zoom, filter: ['all', filter, ['!=', ['get', 'text'], '']] as never,
        layout: {
            'text-field': ['get', 'text'], 'text-font': FONT, 'text-size': ['get', 'size'], 'text-max-width': 10, 'text-padding': 2, 'text-justify': 'auto',
            'text-variable-anchor': ['top', 'left', 'right', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right'], 'text-radial-offset': ['get', 'gap'], 'text-allow-overlap': allowClose, ...layout,
        } as never,
        paint: { 'text-color': source === 'plan-places' ? p.poi : p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.6, 'text-opacity': op as never },
    });
    const zoneLabel = (id: string, key: 0 | 1): LayerSpecification => ({
        id, type: 'symbol', source: 'plan-labels', filter: ['all', ['==', ['get', 'role'], 'zone'], ['==', ['get', 'key'], key]] as never,
        layout: {
            'text-field': ['get', 'text'] as never, 'text-font': FONT, 'text-size': ['get', 'size'] as never, 'text-padding': 3, 'text-max-width': 12, 'text-justify': 'auto',
            'text-variable-anchor': ['bottom', 'top', 'bottom-left', 'bottom-right', 'left', 'right'], 'text-radial-offset': 0.35, 'text-allow-overlap': key === 1 ? true : allowClose,
        },
        paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.8, 'text-opacity': op as never },
    });
    return [
        {
            id: 'grid-line', type: 'line', source: 'grid',
            paint: { 'line-color': p.grid, 'line-width': ['case', ['==', ['get', 'major'], 1], 1.4, 0.8] as never, 'line-opacity': 0.55 },
        },
        {
            id: 'grid-label', type: 'symbol', source: 'grid',
            layout: { 'symbol-placement': 'line', 'text-field': ['get', 'label'], 'text-font': FONT, 'text-size': 11, 'symbol-spacing': 260, 'text-keep-upright': true },
            paint: { 'text-color': p.gridLabel, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.4 },
        },
        {
            id: 'plan-zone-fill', type: 'fill', source: 'plan-zones',
            paint: { 'fill-color': ['get', 'color'] as never, 'fill-opacity': ['*', ['get', 'fillOp'], op as never, ['case', ['==', ['get', 'pattern'], ''], 1, 0.35]] as never },
        },
        {
            id: 'plan-zone-pattern', type: 'fill', source: 'plan-zones', filter: ['!=', ['get', 'pattern'], ''] as never,
            paint: { 'fill-pattern': ['get', 'pattern'] as never, 'fill-opacity': ['*', 0.6, op] as never },
        },
        {
            id: 'plan-zone-sel', type: 'line', source: 'plan-zones', filter: isSel as never,
            paint: { 'line-color': p.selection, 'line-width': 8, 'line-opacity': 0.35, 'line-blur': 1 },
        },
        {
            id: 'plan-zone-line', type: 'line', source: 'plan-zones', filter: ['==', ['get', 'dash'], 'solid'] as never,
            layout: { 'line-join': 'round' },
            paint: { 'line-color': ['get', 'color'] as never, 'line-width': 2.2, 'line-opacity': op as never },
        },
        {
            id: 'plan-zone-line-dash', type: 'line', source: 'plan-zones', filter: ['==', ['get', 'dash'], 'dash'] as never,
            paint: { 'line-color': ['get', 'color'] as never, 'line-width': 2.4, 'line-opacity': op as never, 'line-dasharray': [3, 2] },
        },
        { id: 'plan-zone-line-hit', type: 'line', source: 'plan-zones', paint: { 'line-color': '#000', 'line-width': 18, 'line-opacity': 0 } },
        {
            id: 'tracks-line', type: 'line', source: 'tracks', layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': p.gps, 'line-width': 2.5, 'line-opacity': 0.85, 'line-dasharray': [1, 1.6] },
        },
        {
            id: 'plan-line-sel', type: 'line', source: 'plan-lines', filter: isSel as never, layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': p.selection, 'line-width': widthPlus(9) as never, 'line-opacity': 0.35, 'line-blur': 1 },
        },
        {
            id: 'plan-line-case', type: 'line', source: 'plan-lines', filter: ['!=', ['get', 'dash'], 'dot'] as never, layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': p.labelHalo, 'line-width': widthPlus(2.5) as never, 'line-opacity': ['*', 0.85, op] as never },
        },
        lineLayer('plan-line', 'solid'),
        lineLayer('plan-line-dash', 'dash', [2.5, 1.6]),
        lineLayer('plan-line-long', 'long', [5, 2]),
        lineLayer('plan-line-dot', 'dot', [0.6, 1.8]),
        { id: 'plan-line-hit', type: 'line', source: 'plan-lines', paint: { 'line-color': '#000', 'line-width': 22, 'line-opacity': 0 } },
        {
            id: 'plan-line-arrows', type: 'symbol', source: 'plan-lines', filter: ['==', ['get', 'arrow'], 1] as never,
            layout: {
                'symbol-placement': 'line', 'symbol-spacing': 110, 'icon-image': ['concat', 'arrow|', ['get', 'color']] as never,
                'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-rotation-alignment': 'map', 'icon-size': 0.9,
            },
            paint: { 'icon-opacity': op as never },
        },
        {
            id: 'plan-ink', type: 'line', source: 'plan-ink', layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': ['get', 'color'] as never, 'line-width': ['get', 'width'] as never, 'line-opacity': op as never },
        },
        {
            id: 'plan-heads', type: 'symbol', source: 'plan-points', filter: ['==', ['get', 'role'], 'head'] as never,
            layout: {
                'icon-image': ['get', 'icon'] as never, 'icon-rotate': ['get', 'rot'] as never, 'icon-rotation-alignment': 'map',
                'icon-allow-overlap': true, 'icon-ignore-placement': true,
            },
            paint: { 'icon-opacity': op as never },
        },
        // Buildings: at the bottom, so nothing tactical is ever covered. The mark never disappears; it is
        // a quiet dot from afar and grows into a square, plain numbers later than names.
        label('plan-poi-numbers', 'plan-places', ['==', ['get', 'num'], 1], { 'text-padding': 1 }, { minzoom: 15.5 }),
        label('plan-poi-labels', 'plan-places', ['==', ['get', 'num'], 0], {}, { minzoom: 14 }),
        {
            id: 'plan-poi', type: 'symbol', source: 'plan-places',
            layout: {
                'icon-image': ['get', 'icon'] as never, 'icon-rotate': ['get', 'rot'] as never, 'icon-allow-overlap': true, 'icon-padding': 0,
                'icon-size': ['interpolate', ['linear'], ['zoom'],
                    13, 0.4, 15.2, ['case', ['==', ['get', 'num'], 1], 0.5, 0.6], 15.8, ['case', ['==', ['get', 'num'], 1], 0.55, 1],
                    16.8, ['case', ['==', ['get', 'num'], 1], 0.6, 1], 17.2, 1] as never,
            },
            paint: { 'icon-opacity': op as never },
        },
        {
            id: 'plan-boundary-labels', type: 'symbol', source: 'plan-labels', filter: ['==', ['get', 'role'], 'boundary'] as never,
            layout: {
                'symbol-placement': 'line', 'symbol-spacing': 1100, 'text-field': ['get', 'text'] as never, 'text-font': FONT, 'text-size': ['get', 'size'] as never,
                'text-max-angle': 30, 'text-padding': 6, 'text-letter-spacing': 0.06,
            },
            paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 2, 'text-opacity': op as never },
        },
        {
            id: 'plan-labels', type: 'symbol', source: 'plan-labels', filter: ['in', ['get', 'role'], ['literal', ['route', 'leg', 'placed']]] as never,
            layout: {
                'text-field': ['get', 'text'] as never, 'text-font': FONT, 'text-size': ['get', 'size'] as never, 'text-padding': 3, 'text-max-width': 12,
                'text-allow-overlap': allowClose,
                'symbol-sort-key': ['match', ['get', 'role'], 'placed', 0, 'route', 1, 2] as never,
                'text-offset': ['match', ['get', 'role'], 'route', ['literal', [0, -1.4]], 'leg', ['literal', [0, 1.2]], ['literal', [0, 0]]] as never,
            },
            paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.8, 'text-opacity': op as never },
        },
        zoneLabel('plan-zone-labels', 0),
        {
            id: 'plan-text', type: 'symbol', source: 'plan-points', filter: ['==', ['get', 'role'], 'text'] as never,
            layout: {
                'text-field': ['get', 'text'] as never, 'text-font': FONT, 'text-size': ['get', 'size'] as never, 'text-allow-overlap': true, 'text-max-width': 14,
            },
            paint: {
                'text-color': ['case', ['==', ['get', 'color'], ''], p.label, ['get', 'color']] as never,
                'text-halo-color': p.labelHalo, 'text-halo-width': 2, 'text-opacity': op as never,
            },
        },
        label('plan-marker-labels', 'plan-points', ['all', isMarker, ['!=', ['get', 'key'], 1]], { 'symbol-sort-key': labelOrder }),
        zoneLabel('plan-zone-labels-key', 1),
        label('plan-marker-labels-key', 'plan-points', ['all', isMarker, ['==', ['get', 'key'], 1]], { 'symbol-sort-key': labelOrder, 'text-allow-overlap': true }),
        {
            id: 'plan-point-sel', type: 'symbol', source: 'plan-points', filter: ['all', isSel, ['!=', ['get', 'role'], 'head']] as never,
            layout: {
                'icon-image': `ring|${p.selection}`, 'icon-offset': anchorOffset, 'icon-rotate': ['get', 'rot'] as never,
                'icon-allow-overlap': true, 'icon-ignore-placement': true,
            },
        },
        {
            id: 'plan-markers', type: 'symbol', source: 'plan-points', filter: isMarker as never,
            layout: {
                'icon-image': ['get', 'icon'] as never, 'icon-rotate': ['get', 'rot'] as never, 'icon-offset': anchorOffset, 'icon-padding': 0,
                'icon-allow-overlap': true, 'icon-ignore-placement': false,
                // Overlapping symbols: the higher key is drawn on top (the opposite of label priority).
                'symbol-sort-key': ['get', 'rank'] as never,
            },
            paint: { 'icon-opacity': op as never },
        },
        {
            id: 'nav-line', type: 'line', source: 'nav', layout: { 'line-cap': 'round' },
            paint: { 'line-color': p.gps, 'line-width': 3, 'line-dasharray': [1.2, 1.4], 'line-opacity': 0.9 },
        },
        {
            id: 'gps-accuracy', type: 'fill', source: 'gps', filter: ['==', ['get', 'role'], 'accuracy'] as never,
            paint: { 'fill-color': p.gps, 'fill-opacity': ['case', ['==', ['get', 'stale'], 1], 0.06, 0.14] as never, 'fill-outline-color': p.gps },
        },
        {
            id: 'gps-dot', type: 'circle', source: 'gps', filter: ['==', ['get', 'role'], 'dot'] as never,
            paint: {
                'circle-radius': 8, 'circle-color': ['case', ['==', ['get', 'stale'], 1], '#8a9097', p.gps] as never,
                'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3,
            },
        },
        {
            id: 'draft-fill', type: 'fill', source: 'draft', filter: ['==', ['geometry-type'], 'Polygon'] as never,
            paint: { 'fill-color': p.draft, 'fill-opacity': 0.14 },
        },
        {
            id: 'draft-line', type: 'line', source: 'draft', filter: ['!=', ['geometry-type'], 'Point'] as never,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': ['coalesce', ['get', 'color'], p.draft] as never, 'line-width': ['coalesce', ['get', 'width'], 3] as never, 'line-dasharray': [2, 1.2] },
        },
        {
            id: 'draft-label', type: 'symbol', source: 'draft', filter: ['has', 'text'] as never,
            layout: { 'text-field': ['get', 'text'] as never, 'text-font': FONT, 'text-size': 12, 'text-offset': [0, -1.4], 'text-allow-overlap': true },
            paint: { 'text-color': p.label, 'text-halo-color': p.labelHalo, 'text-halo-width': 2 },
        },
        {
            id: 'draft-points', type: 'circle', source: 'draft', filter: ['==', ['geometry-type'], 'Point'] as never,
            paint: { 'circle-radius': ['case', ['==', ['get', 'first'], 1], 8, 5] as never, 'circle-color': p.handle, 'circle-stroke-color': p.draft, 'circle-stroke-width': 2.5 },
        },
        {
            id: 'edit-line', type: 'line', source: 'edit', filter: ['==', ['geometry-type'], 'LineString'] as never,
            paint: { 'line-color': p.handleLine, 'line-width': 1.5, 'line-dasharray': [2, 2] },
        },
        {
            id: 'edit-handles', type: 'circle', source: 'edit', filter: ['==', ['geometry-type'], 'Point'] as never,
            paint: {
                'circle-radius': (COARSE ? ['match', ['get', 'role'], 'mid', 8, 'move', 13, 'corner', 13, 11] : ['match', ['get', 'role'], 'mid', 5, 'move', 9, 'corner', 9, 7]) as never,
                'circle-color': ['match', ['get', 'role'], 'mid', p.handleLine, 'move', p.handleLine, p.handle] as never,
                'circle-opacity': ['match', ['get', 'role'], 'mid', 0.6, 1] as never,
                'circle-stroke-color': ['match', ['get', 'role'], 'move', p.handle, p.handleLine] as never,
                'circle-stroke-width': 2.5,
            },
        },
    ];
}

/** What is being dragged has sources of its own, so the whole plan is not parsed again on every move. */
const DRAG_PREFIX = 'drag-';
const isPlanData = (source: string) => source.startsWith('plan-');

const sourceFor = (source: PlanSource) => ({
    type: 'geojson' as const, data: EMPTY_FC, tolerance: source === 'plan-ink' ? 0.2 : 0.3, ...(isPlanData(source) ? { promoteId: 'id' } : {}),
});

/** Each plan layer with its twin for dragged objects right above it: they keep their place in the order. */
function layersWithDrag(p: Palette): LayerSpecification[] {
    return layers(p).flatMap((layer) => {
        const source = (layer as { source?: string }).source ?? '';
        return isPlanData(source) ? [layer, { ...layer, id: `${DRAG_PREFIX}${layer.id}`, source: `${DRAG_PREFIX}${source}` } as LayerSpecification] : [layer];
    });
}

export function addPlanLayers(map: MlMap, p: Palette) {
    for (const source of PLAN_SOURCES) {
        if (!map.getSource(source)) {
            map.addSource(source, sourceFor(source));
        }
    }
    for (const layer of layers(p)) {
        if (!map.getLayer(layer.id)) {
            map.addLayer(layer);
        }
    }
}

/** The layers for dragged objects. Added once the plan is up, so they do not slow down opening it. */
export function addDragLayers(map: MlMap, p: Palette) {
    for (const source of PLAN_SOURCES.filter(isPlanData)) {
        if (!map.getSource(`${DRAG_PREFIX}${source}`)) {
            map.addSource(`${DRAG_PREFIX}${source}`, sourceFor(source));
        }
    }
    const all = layersWithDrag(p);
    all.forEach((layer, k) => {
        if (!map.getLayer(layer.id)) {
            map.addLayer(layer, all.slice(k + 1).find((next) => map.getLayer(next.id))?.id);
        }
    });
}

export function hasDragLayers(map: MlMap): boolean {
    return Boolean(map.getSource(`${DRAG_PREFIX}plan-points`));
}

export function applyPlanPalette(map: MlMap, p: Palette) {
    for (const layer of layersWithDrag(p)) {
        if (!map.getLayer(layer.id)) {
            continue;
        }
        const paint = (layer as { paint?: Record<string, unknown> }).paint ?? {};
        for (const [key, value] of Object.entries(paint)) {
            map.setPaintProperty(layer.id, key as never, value as never);
        }
        const layout = (layer as { layout?: Record<string, unknown> }).layout ?? {};
        if (typeof layout['icon-image'] === 'string') {
            map.setLayoutProperty(layer.id, 'icon-image', layout['icon-image'] as never);
        }
    }
}

const sent = new WeakMap<GeoJSONSource, GeoJSON.FeatureCollection | GeoJSON.Feature>();

export function setSourceData(map: MlMap, source: PlanSource | 'osm', data: GeoJSON.FeatureCollection | GeoJSON.Feature) {
    const target = map.getSource(source) as GeoJSONSource | undefined;
    if (!target) {
        return;
    }
    const before = sent.get(target);
    sent.set(target, data);
    // A new object with the same content (mostly: still nothing) need not be parsed again.
    if (before && before !== data && 'features' in before && 'features' in data && sameFeatures(before, data)) {
        return;
    }
    target.setData(data);
}

const PLAN_DATA = { zones: 'plan-zones', lines: 'plan-lines', points: 'plan-points', places: 'plan-places', labels: 'plan-labels', ink: 'plan-ink' } as const satisfies Record<keyof PlanCollections, PlanSource>;
export const PLAN_KEYS = Object.keys(PLAN_DATA) as (keyof PlanCollections)[];
export const planSource = (key: keyof PlanCollections): PlanSource => PLAN_DATA[key];

function sameValue(a: unknown, b: unknown): boolean {
    if (a === b) {
        return true;
    }
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => sameValue(value, b[i]));
}

/** Whether two builds of a source would look the same. Unchanged geometry is mostly the same array. */
export function sameFeatures(a: GeoJSON.FeatureCollection, b: GeoJSON.FeatureCollection): boolean {
    return a.features.length === b.features.length && a.features.every((feature, i) => {
        const other = b.features[i];
        const props = feature.properties ?? {};
        const otherProps = other.properties ?? {};
        const keys = Object.keys(props);
        return keys.length === Object.keys(otherProps).length && keys.every((key) => props[key] === otherProps[key])
            && feature.geometry.type === other.geometry.type
            && sameValue((feature.geometry as GeoJSON.Point).coordinates, (other.geometry as GeoJSON.Point).coordinates);
    });
}

const shown = new WeakMap<MlMap, PlanCollections>();

export function shownPlanData(map: MlMap): PlanCollections | undefined {
    return shown.get(map);
}

/** Hand over the plan; only sources whose content changed are parsed again. Resolves once they are. */
export async function setPlanData(map: MlMap, collections: PlanCollections): Promise<void> {
    const before = shown.get(map);
    shown.set(map, collections);
    await Promise.all(PLAN_KEYS.filter((key) => !before || !sameFeatures(before[key], collections[key]))
        .map((key) => (map.getSource(PLAN_DATA[key]) as GeoJSONSource | undefined)?.setData(collections[key])));
}

const dragged = new WeakMap<MlMap, PlanCollections>();

/** Resolves once the plan as handed over is what the map draws (its tiles are cut after the data is parsed). */
export async function planDrawn(map: MlMap, handedOver: Promise<void>): Promise<void> {
    const until = performance.now() + 3000;
    await Promise.race([handedOver, new Promise((resolve) => window.setTimeout(resolve, 3000))]);
    while (performance.now() < until && map.getSource('plan-points') && !PLAN_KEYS.every((key) => map.isSourceLoaded(PLAN_DATA[key]))) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
    }
}

/** The objects being dragged, or `null` once they are back in the plan. */
export function setDragData(map: MlMap, collections: PlanCollections | null) {
    const before = dragged.get(map);
    for (const key of PLAN_KEYS) {
        const next = collections?.[key] ?? EMPTY_FC;
        if (!sameFeatures(before?.[key] ?? EMPTY_FC, next)) {
            (map.getSource(`${DRAG_PREFIX}${PLAN_DATA[key]}`) as GeoJSONSource | undefined)?.setData(next);
        }
    }
    if (collections) {
        dragged.set(map, collections);
    } else {
        dragged.delete(map);
    }
}
