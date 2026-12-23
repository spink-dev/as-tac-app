import type { GeoJSONSource, LayerSpecification, Map as MlMap } from 'maplibre-gl';
import { terrainDb } from '../core/terrain/db';
import { readTile } from '../core/terrain/download';
import { loadTerrain, sweepTerrain, usableTerrain, useTerrain } from '../core/terrain/store';
import type { TerrainMeta } from '../core/terrain/types';
import { getArea } from '../core/areas/store';
import { useProject } from '../core/store/project';
import { usePrefs } from '../core/store/prefs';
import { useUi } from '../core/store/ui';
import { EMPTY_FC, FONT } from './basemap';
import { addProtocol } from './engine';
import { PALETTES, type Palette } from './palette';

const DEM = 'terrain-dem';
const CONTOURS = 'terrain-contours';
const CURSOR = 'terrain-cursor';
const PROTOCOL = 'astac-terrain';

/** Stored tiles for MapLibre. `status: 404` makes it keep the coarser parent tile, without an error. */
let registered = false;
function registerProtocol() {
    if (registered) {
        return;
    }
    registered = true;
    addProtocol(PROTOCOL, async (request) => {
        const match = /^astac-terrain:\/\/([\w.-]+)\/(\d+\/\d+\/\d+)\?/.exec(request.url);
        const bytes = match ? await readTile(match[1], match[2]) : null;
        if (!bytes) {
            throw Object.assign(new Error('no terrain tile'), { status: 404 });
        }
        return { data: bytes };
    });
}

/** Above the landcover and below everything that was built or planned. */
function hillshade(p: Palette): LayerSpecification {
    return {
        id: 'terrain-hillshade', type: 'hillshade', source: DEM,
        paint: {
            'hillshade-method': 'igor',
            // Finest near the ground; from afar the shading steps back behind woods and roads.
            'hillshade-exaggeration': ['interpolate', ['linear'], ['zoom'], 12, p.shadeStrength * 0.6, 14.5, p.shadeStrength, 17.5, p.shadeStrength, 20, p.shadeStrength * 0.4],
            'hillshade-shadow-color': p.shadeShadow,
            'hillshade-highlight-color': p.shadeHighlight,
            'hillshade-accent-color': p.shadeShadow,
            // Light from the north-west of the map, also when the map is turned: relief never inverts.
            'hillshade-illumination-anchor': 'viewport',
            'hillshade-illumination-direction': 315,
        },
    };
}

function contourLayers(p: Palette): { layer: LayerSpecification; before: string }[] {
    return [
        {
            before: 'building',
            layer: {
                id: 'terrain-contour', type: 'line', source: CONTOURS, minzoom: 13.5, filter: ['==', ['get', 'i'], 0],
                layout: { 'line-join': 'round' },
                paint: { 'line-color': p.contour, 'line-width': ['interpolate', ['linear'], ['zoom'], 14, 0.5, 18, 1.1], 'line-opacity': ['interpolate', ['linear'], ['zoom'], 13.5, 0.2, 15, 0.55] },
            },
        },
        {
            before: 'building',
            layer: {
                id: 'terrain-contour-index', type: 'line', source: CONTOURS, minzoom: 12, filter: ['==', ['get', 'i'], 1],
                layout: { 'line-join': 'round' },
                paint: { 'line-color': p.contour, 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 0.7, 18, 1.8], 'line-opacity': 0.75 },
            },
        },
        {
            before: 'label-road',
            layer: {
                id: 'terrain-contour-label', type: 'symbol', source: CONTOURS, minzoom: 14.5,
                filter: ['any', ['==', ['get', 'i'], 1], ['>=', ['zoom'], 16.5]] as never,
                layout: {
                    'symbol-placement': 'line', 'text-field': ['to-string', ['get', 'h']], 'text-font': FONT, 'text-size': 10,
                    'symbol-spacing': 420, 'text-max-angle': 25, 'text-padding': 12,
                },
                paint: { 'text-color': p.contourLabel, 'text-halo-color': p.labelHalo, 'text-halo-width': 1.3 },
            },
        },
    ];
}

function cursorLayer(p: Palette): LayerSpecification {
    return {
        id: 'terrain-cursor', type: 'circle', source: CURSOR,
        paint: { 'circle-radius': 7, 'circle-color': p.handle, 'circle-stroke-color': p.selection, 'circle-stroke-width': 3 },
    };
}

function removeLayers(map: MlMap) {
    for (const id of ['terrain-hillshade', 'terrain-contour', 'terrain-contour-index', 'terrain-contour-label']) {
        if (map.getLayer(id)) {
            map.removeLayer(id);
        }
    }
    for (const id of [DEM, CONTOURS]) {
        if (map.getSource(id)) {
            map.removeSource(id);
        }
    }
}

function addLayers(map: MlMap, meta: TerrainMeta, p: Palette, stillDrawn: () => boolean) {
    const k = meta.exaggeration ?? 1;
    map.addSource(DEM, {
        type: 'raster-dem', tiles: [`${PROTOCOL}://${meta.areaId}/{z}/{x}/{y}?v=${meta.revision}`], tileSize: 512,
        minzoom: 12, maxzoom: meta.maxZoom, bounds: meta.bounds,
        // Terrarium factors scaled by the vertical exaggeration, so flat ground still shows its relief.
        encoding: 'custom', redFactor: 256 * k, greenFactor: k, blueFactor: k / 256, baseShift: 32768 * k,
    });
    map.addSource(CONTOURS, { type: 'geojson', data: EMPTY_FC, maxzoom: 16, tolerance: 0.3 });
    map.addLayer(hillshade(p), map.getLayer('water') ? 'water' : undefined);
    for (const { layer, before } of contourLayers(p)) {
        map.addLayer(layer, map.getLayer(before) ? before : undefined);
    }
    void terrainDb.contours.get(meta.areaId).then((row) => {
        if (row && row.revision === meta.revision && stillDrawn()) {
            (map.getSource(CONTOURS) as GeoJSONSource | undefined)?.setData(row.data);
        }
    }).catch(() => undefined);
}

/** Draw the open plan's ground and keep it in step with the plan, the switches and the appearance. */
export function installTerrain(map: MlMap): () => void {
    registerProtocol();
    let stopped = false;
    // Kept here: MapLibre fills in a source's own tile list only later.
    let drawn: string | null = null;
    let areaBounds: { id: string; bounds: TerrainMeta['bounds'] } | null = null;
    const palette = () => PALETTES[usePrefs.getState().appearance];

    const sync = () => {
        if (stopped) {
            return;
        }
        const { sets, view } = useTerrain.getState();
        const areaId = useProject.getState().project?.areaId ?? null;
        const meta = areaId && areaBounds?.id === areaId ? usableTerrain(sets[areaId], areaBounds.bounds) : null;
        const wanted = meta ? `${meta.areaId}@${meta.revision}` : null;
        if (drawn !== wanted) {
            removeLayers(map);
            drawn = wanted;
            if (meta) {
                addLayers(map, meta, palette(), () => !stopped && drawn === wanted);
            }
        }
        const show = (id: string, visible: boolean) => {
            if (map.getLayer(id)) {
                map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
            }
        };
        show('terrain-hillshade', view.hillshade);
        for (const { layer } of contourLayers(palette())) {
            show(layer.id, view.contours);
        }
    };

    const follow = async () => {
        const areaId = useProject.getState().project?.areaId ?? null;
        if (areaId && areaBounds?.id !== areaId) {
            const [row] = await Promise.all([getArea(areaId), loadTerrain(areaId)]);
            if (stopped || useProject.getState().project?.areaId !== areaId) {
                return;
            }
            areaBounds = row ? { id: areaId, bounds: row.meta.bounds } : null;
        }
        sync();
    };

    map.addSource(CURSOR, { type: 'geojson', data: EMPTY_FC });
    map.addLayer(cursorLayer(palette()));
    const renderCursor = () => {
        const { cursor } = useTerrain.getState();
        const visible = cursor && useUi.getState().streamer === 'off';
        (map.getSource(CURSOR) as GeoJSONSource | undefined)?.setData(visible ? { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: cursor } } : EMPTY_FC);
    };

    const stops = [
        useTerrain.subscribe((state, prev) => {
            if (state.sets !== prev.sets) {
                // A download that just finished may belong to an area read before it was there.
                void follow();
            } else if (state.view !== prev.view) {
                sync();
            }
            if (state.cursor !== prev.cursor) {
                renderCursor();
            }
        }),
        useProject.subscribe((state, prev) => {
            if (state.project?.areaId !== prev.project?.areaId) {
                void follow();
            }
        }),
        useUi.subscribe((state, prev) => {
            if (state.streamer !== prev.streamer) {
                renderCursor();
            }
        }),
        usePrefs.subscribe((state, prev) => {
            if (state.appearance === prev.appearance) {
                return;
            }
            const p = palette();
            for (const layer of [hillshade(p), ...contourLayers(p).map((entry) => entry.layer), cursorLayer(p)]) {
                if (map.getLayer(layer.id)) {
                    for (const [key, value] of Object.entries((layer as { paint?: Record<string, unknown> }).paint ?? {})) {
                        map.setPaintProperty(layer.id, key as never, value as never);
                    }
                }
            }
        }),
    ];
    void follow();
    void sweepTerrain().catch(() => undefined);
    // Test hook for the browser suite: contour lines on screen.
    (window as unknown as { __asTacContours: () => number }).__asTacContours = () => (map.getLayer('terrain-contour') ? map.queryRenderedFeatures({ layers: ['terrain-contour', 'terrain-contour-index'] }).length : 0);
    return () => {
        stopped = true;
        for (const stop of stops) {
            stop();
        }
        useTerrain.setState({ cursor: null });
    };
}
