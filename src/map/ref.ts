import type { Map as MlMap } from 'maplibre-gl';
import type { Camera } from '../core/model/schema';
import { t } from '../i18n';

/**
 * The open map, for everything that is not the map itself. This file must never import MapLibre or
 * `MapView` at run time: the start screen, the dialogs and the live client reach the map through it
 * without loading the map engine. `MapView` fills it in.
 */
export const mapRef: { current: MlMap | null } = { current: null };

/** True once plan sources and layers exist. `isStyleLoaded()` is false while big sources parse. */
let planReady = false;
const readyCallbacks = new Set<(map: MlMap) => void>();
let renderer: (() => void) | null = null;
let viewSaveGuard: (() => boolean) | null = null;

/** Only `MapView` calls these two. */
export function setPlanReady(ready: boolean) {
    planReady = ready;
}
export function runReadyCallbacks(map: MlMap) {
    for (const fn of readyCallbacks) {
        fn(map);
    }
    readyCallbacks.clear();
}
export function setPlanRenderer(fn: () => void) {
    renderer = fn;
}

/** Draw the plan now; without a map there is nothing to draw. */
export function renderPlan() {
    renderer?.();
}

export function isPlanReady(): boolean {
    return planReady && mapRef.current !== null;
}

/** Run `fn` once the workspace map is loaded (immediately if it already is). */
export function whenMapReady(fn: (map: MlMap) => void): () => void {
    const map = mapRef.current;
    if (map && planReady) {
        fn(map);
        return () => undefined;
    }
    readyCallbacks.add(fn);
    return () => {
        readyCallbacks.delete(fn);
    };
}

/** Lets a feature veto remembering the camera (e.g. while it follows the own GPS position). */
export function setViewSaveGuard(guard: (() => boolean) | null) {
    viewSaveGuard = guard;
}
export function maySaveView(): boolean {
    return viewSaveGuard?.() ?? true;
}

/** MapLibre's own words (canvas label, attribution button) in the app language. */
export function mapLocale(): Record<string, string> {
    return { 'Map.Title': t('map.title'), 'AttributionControl.ToggleAttribution': t('map.toggleAttribution') };
}

export function currentCamera(map: MlMap): Camera {
    const c = map.getCenter();
    return { center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing() };
}

export function flyTo(camera: Partial<Camera> & { center: [number, number] }, instant = false) {
    const map = mapRef.current;
    if (!map) {
        return;
    }
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    map.easeTo({ center: camera.center, zoom: camera.zoom ?? map.getZoom(), bearing: camera.bearing ?? map.getBearing(), duration: instant || reduce ? 0 : 650, easing: (x) => 1 - Math.pow(1 - x, 4) });
}
