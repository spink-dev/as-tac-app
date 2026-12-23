import { useEffect, useRef } from 'react';
import type { MapMouseEvent, Map as MlMap } from 'maplibre-gl';
import { MaplibreMap } from './engine';
import { useProject } from '../core/store/project';
import { useUi } from '../core/store/ui';
import { usePrefs } from '../core/store/prefs';
import { focusedPhaseIndex, usePhaseFocus } from '../core/store/phaseFocus';
import { getArea, ensureArea, isBundled, listAreas } from '../core/areas/store';
import { areaErrorText } from '../features/areas/areaErrors';
import { kvGet, kvSet, type AreaRow } from '../core/storage/db';
import { utmGrid } from '../core/geo/mgrs';
import type { Camera, Project } from '../core/model/schema';
import { t } from '../i18n';
import { toast } from '../core/store/ui';
import { applyBasemapPalette, baseStyle, EMPTY_FC, setBasemapLabels } from './basemap';
import { installIconFactory } from './icons';
import { PALETTES } from './palette';
import { addDragLayers, addPlanLayers, applyPlanPalette, hasDragLayers, planDrawn, setDragData, setSourceData } from './planLayers';
import { buildPlanCollections, type RenderContext } from './planFeatures';
import { affectsZoneNames, sameDrag, type Drag } from './drag';
import { fadePlanData, showPlanData } from './phaseFade';
import { syncImageOverlays } from './images';
import { installInteraction } from './interaction';
import { installAlign } from './align';
import { renderDraft, renderEdit } from './overlays';
import { installTerrain } from './terrain';
import { TerrainCredit } from '../features/terrain/TerrainCredit';
import '../features/terrain/TerrainPanel';
import { setSnapBase } from './snap';
import { currentCamera, isPlanReady, mapLocale, mapRef, maySaveView, runReadyCallbacks, setPlanReady, setPlanRenderer } from './ref';

// Everything outside the map takes these from `ref.ts`; kept here for the views that load with the map anyway.
export { currentCamera, flyTo, mapRef, setViewSaveGuard, whenMapReady } from './ref';

export function glyphUrl(): string {
    return `${window.location.origin}/glyphs/{fontstack}/{range}.pbf`;
}

let shownPhaseId: string | null = null;
/** What the plan sources leave out at the moment, because it is being dragged. */
let drag: Drag | null = null;
let scheduled = 0;
function schedulePlanRender() {
    if (scheduled) {
        return;
    }
    scheduled = requestAnimationFrame(() => {
        scheduled = 0;
        renderPlan();
    });
}

function renderPlan() {
    const map = mapRef.current;
    const project = useProject.getState().project;
    if (!map || !isPlanReady() || !project) {
        return;
    }
    const ui = useUi.getState();
    const prefs = usePrefs.getState();
    const phase = ui.mode === 'briefing' && project.phases.length > 0 ? project.phases[Math.min(ui.phaseIndex, project.phases.length - 1)] : null;
    const override = ui.override;
    const group = ui.groupOverride;
    const moving = new Map((override ? [override] : group?.elements ?? []).map((e) => [e.id, e]));
    const movingInk = new Map((group?.strokes ?? []).map((s) => [s.id, s]));
    const ctx: RenderContext = {
        mode: ui.mode,
        phaseId: phase?.id ?? null,
        streamer: ui.streamer,
        selection: new Set(ui.selection),
        bearingUnit: prefs.bearingUnit,
        briefingInk: ui.briefingInk,
        streamerInk: ui.streamerInk,
        appearance: prefs.appearance,
        northRef: prefs.northRef,
        focusPhaseId: focusedPhaseIndex(project) >= 0 ? usePhaseFocus.getState().phaseId : null,
    };
    const { unitScale, legLabels } = project.settings;
    const elements = [...moving.values()];
    if (moving.size + movingInk.size > 0 && hasDragLayers(map) && !affectsZoneNames(elements, project)) {
        // Only what moves is parsed again on every move. The plan itself leaves it out once, at the start.
        const now: Drag = { project, ui, prefs, focusPhaseId: ctx.focusPhaseId ?? null, ids: [...moving.keys(), ...movingInk.keys()] };
        setDragData(map, buildPlanCollections({ ...project, elements, drawings: [...movingInk.values()] }, { ...ctx, briefingInk: [], streamerInk: [], namedFrom: project }, unitScale, legLabels));
        if (!drag || !sameDrag(drag, now)) {
            void showPlanData(map, buildPlanCollections({ ...project, drawings: project.drawings.filter((stroke) => !movingInk.has(stroke.id)) }, { ...ctx, hideIds: new Set(moving.keys()) }, unitScale, legLabels));
            void syncImageOverlays(map, project.images, ui.streamer === 'public');
            setBasemapLabels(map, project.settings.basemapLabels);
            drag = now;
        }
        shownPhaseId = phase?.id ?? null;
        renderEdit(map);
        return;
    }
    const view = moving.size + movingInk.size > 0
        ? { ...project, elements: project.elements.map((e) => moving.get(e.id) ?? e), drawings: project.drawings.map((s) => movingInk.get(s.id) ?? s) }
        : project;
    const collections = buildPlanCollections(view, ctx, unitScale, legLabels);
    // Between two phases of a running briefing the change is shown, not just the result.
    const fade = phase !== null && shownPhaseId !== null && phase.id !== shownPhaseId && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    shownPhaseId = phase?.id ?? null;
    const dropped = drag !== null;
    drag = null;
    // Right after a drag the plan sources lack what was dragged: put it back, never fade it in.
    const shown = (fade && !dropped ? fadePlanData : showPlanData)(map, collections);
    if (dropped) {
        // Until the plan is parsed, the dragged objects stay where they were dropped.
        void planDrawn(map, shown).then(() => {
            if (!drag && mapRef.current === map) {
                setDragData(map, null);
            }
        });
    }
    renderEdit(map);
    void syncImageOverlays(map, project.images, ui.streamer === 'public');
    setBasemapLabels(map, project.settings.basemapLabels);
}

setPlanRenderer(renderPlan);

export function renderGrid() {
    const map = mapRef.current;
    const project = useProject.getState().project;
    if (!map || !isPlanReady()) {
        return;
    }
    const grid = project?.settings.grid ?? 'off';
    if (grid === 'off' || useUi.getState().streamer !== 'off' || map.getZoom() < (grid === '100m' ? 14 : 11)) {
        setSourceData(map, 'grid', EMPTY_FC);
        return;
    }
    const b = map.getBounds();
    const lines = utmGrid([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], grid === '100m' ? 100 : 1000);
    setSourceData(map, 'grid', {
        type: 'FeatureCollection',
        features: lines.map((line) => ({ type: 'Feature', properties: { label: line.label, major: line.major ? 1 : 0 }, geometry: { type: 'LineString', coordinates: line.coordinates } })),
    });
}

let loadedAreaId: string | null | undefined;
/** When the base map on screen was stored on this device; `null` while none is shown. */
let shownAreaFrom: string | null = null;

function showArea(map: MlMap, row: AreaRow) {
    setSourceData(map, 'osm', row.data);
    setSnapBase(row.data);
    shownAreaFrom = row.meta.installedAt ?? '';
}

/** The base map of the open plan arrived later (downloaded, imported, restored): show it, where the map is. */
async function showArrivedArea() {
    const areaId = useProject.getState().project?.areaId;
    const map = mapRef.current;
    if (!map || !isPlanReady() || !areaId || areaId !== loadedAreaId) {
        return;
    }
    const meta = (await listAreas()).find((area) => area.id === areaId);
    if (!meta || (meta.installedAt ?? '') === shownAreaFrom) {
        return;
    }
    const row = await getArea(areaId);
    if (row && mapRef.current === map && useProject.getState().project?.areaId === areaId && (row.meta.installedAt ?? '') !== shownAreaFrom) {
        showArea(map, row);
    }
}

async function loadArea(project: Project, fit: boolean) {
    const map = mapRef.current;
    if (!map) {
        return;
    }
    if (project.areaId === loadedAreaId) {
        return;
    }
    loadedAreaId = project.areaId;
    shownAreaFrom = null;
    setSnapBase(null);
    if (!project.areaId) {
        setSourceData(map, 'osm', EMPTY_FC);
        return;
    }
    let row = await getArea(project.areaId);
    if (!row && !isBundled(project.areaId)) {
        // Downloaded or imported on another device, or a field no longer in the catalog: the old
        // basemap must not stay under the plan as if it were this one.
        setSourceData(map, 'osm', EMPTY_FC);
        toast(t('area.missing', { id: project.areaId }), { tone: 'warn' });
    } else if (!row) {
        try {
            toast(t('new.installing'));
            await ensureArea(project.areaId);
            row = await getArea(project.areaId);
        } catch (error) {
            // Not the previous area's basemap under a plan that now names another one.
            if (mapRef.current === map && useProject.getState().project?.areaId === project.areaId) {
                setSourceData(map, 'osm', EMPTY_FC);
            }
            toast(areaErrorText(error), { tone: 'warn' });
        }
    }
    if (!row || mapRef.current !== map || useProject.getState().project?.areaId !== project.areaId) {
        return;
    }
    showArea(map, row);
    if (fit) {
        const [w, s, e, n] = row.meta.bounds;
        map.fitBounds([[w, s], [e, n]], { padding: 40, duration: 0 });
    }
}

function updateRedFilter(container: HTMLElement) {
    const { appearance, redMapFilter } = usePrefs.getState();
    container.classList.toggle('map--red', appearance === 'red' && redMapFilter);
}

export function MapView() {
    const container = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const element = container.current;
        if (!element) {
            return;
        }
        const project = useProject.getState().project;
        const palette = PALETTES[usePrefs.getState().appearance];
        const map = new MaplibreMap({
            container: element,
            style: baseStyle(palette, glyphUrl()),
            center: project?.view?.center ?? [11.823, 52.381],
            zoom: project?.view?.zoom ?? 14,
            bearing: project?.view?.bearing ?? 0,
            maxPitch: 0,
            pitchWithRotate: false,
            touchPitch: false,
            attributionControl: false,
            fadeDuration: 0,
            dragRotate: true,
            maxZoom: 21,
            clickTolerance: 4,
            cancelPendingTileRequestsWhileZooming: true,
            locale: mapLocale(),
        });
        map.touchZoomRotate.enableRotation();
        map.keyboard.disable();
        mapRef.current = map;
        setPlanReady(false);
        shownPhaseId = null;
        drag = null;
        loadedAreaId = undefined;
        installIconFactory(map);
        updateRedFilter(element);

        let disposed = false;
        let dragLayersTimer = 0;
        let stopInteraction: (() => void) | null = null;
        map.on('load', async () => {
            if (disposed || mapRef.current !== map) {
                return;
            }
            addPlanLayers(map, palette);
            setPlanReady(true);
            const stopTools = installInteraction(map);
            const stopAlign = installAlign(map);
            const stopTerrain = installTerrain(map);
            stopInteraction = () => {
                stopTools();
                stopAlign();
                stopTerrain();
            };
            renderPlan();
            runReadyCallbacks(map);
            const current = useProject.getState().project;
            if (current) {
                const saved = await kvGet<Camera | null>(`view:${current.id}`, null);
                if (disposed) {
                    return;
                }
                if (saved) {
                    map.jumpTo({ center: saved.center, zoom: saved.zoom, bearing: saved.bearing });
                }
                await loadArea(current, !saved && !current.view);
            }
            if (disposed || mapRef.current !== map) {
                return;
            }
            renderPlan();
            renderGrid();
            dragLayersTimer = window.setTimeout(() => addDragLayers(map, PALETTES[usePrefs.getState().appearance]), 600);
        });

        let saveTimer = 0;
        map.on('moveend', () => {
            renderGrid();
            const current = useProject.getState().project;
            window.clearTimeout(saveTimer);
            if (current && maySaveView()) {
                saveTimer = window.setTimeout(() => {
                    // Checked again when it runs: a follow may have started in the meantime.
                    if (maySaveView()) {
                        void kvSet(`view:${current.id}`, currentCamera(map));
                    }
                }, 400);
            }
        });
        map.on('mousemove', (event: MapMouseEvent) => {
            useUi.setState({ cursor: [event.lngLat.lng, event.lngLat.lat] });
        });

        const unsubProject = useProject.subscribe((state, prev) => {
            if (state.project !== prev.project) {
                schedulePlanRender();
                if (state.project && state.project.areaId !== prev.project?.areaId) {
                    // Another area for the same plan (Karten, undo, a live partner): show it. Fields lie
                    // all over Europe, so the old view would show nothing of the new one.
                    void loadArea(state.project, prev.project?.id === state.project.id);
                }
                if (state.project?.settings.grid !== prev.project?.settings.grid) {
                    renderGrid();
                }
            }
        });
        const unsubUi = useUi.subscribe((state, prev) => {
            if (state.selection !== prev.selection || state.mode !== prev.mode || state.phaseIndex !== prev.phaseIndex || state.streamer !== prev.streamer
                || state.briefingInk !== prev.briefingInk || state.streamerInk !== prev.streamerInk || state.override !== prev.override || state.groupOverride !== prev.groupOverride) {
                schedulePlanRender();
            }
            if ((state.draft !== prev.draft || state.measure !== prev.measure || state.zoneShape !== prev.zoneShape) && isPlanReady()) {
                renderDraft(map);
            }
            if ((state.tool !== prev.tool || state.imageEditId !== prev.imageEditId) && isPlanReady()) {
                renderEdit(map);
            }
            if (state.streamer !== prev.streamer && isPlanReady()) {
                renderGrid();
                renderDraft(map);
                renderEdit(map);
            }
        });
        const unsubFocus = usePhaseFocus.subscribe(schedulePlanRender);
        const unsubPrefs = usePrefs.subscribe((state, prev) => {
            if (state.locale !== prev.locale) {
                map.getCanvas().setAttribute('aria-label', t('map.title'));
            }
            if (state.appearance !== prev.appearance) {
                const next = PALETTES[state.appearance];
                applyBasemapPalette(map, next);
                applyPlanPalette(map, next);
            }
            if (state.appearance !== prev.appearance || state.redMapFilter !== prev.redMapFilter) {
                updateRedFilter(element);
            }
            if (state.bearingUnit !== prev.bearingUnit || state.northRef !== prev.northRef || state.appearance !== prev.appearance || state.locale !== prev.locale) {
                schedulePlanRender();
            }
        });

        const onLibrary = () => void showArrivedArea().catch((error: unknown) => console.warn('base map not shown', error));
        window.addEventListener('as-tac:library-changed', onLibrary);

        const resize = new ResizeObserver(() => map.resize());
        resize.observe(element);

        return () => {
            disposed = true;
            stopInteraction?.();
            unsubProject();
            unsubUi();
            unsubPrefs();
            unsubFocus();
            window.removeEventListener('as-tac:library-changed', onLibrary);
            resize.disconnect();
            window.clearTimeout(saveTimer);
            window.clearTimeout(dragLayersTimer);
            map.remove();
            if (mapRef.current === map) {
                mapRef.current = null;
                setPlanReady(false);
            }
        };
    }, []);

    return (
        <>
            <div ref={container} className="map" data-testid="map" />
            <TerrainCredit />
        </>
    );
}

// Test hook for the browser suites: the current camera only.
if (typeof window !== 'undefined') {
    (window as unknown as { __asTacCamera: () => { center: [number, number]; bearing: number } | null }).__asTacCamera = () => {
        const map = mapRef.current;
        return map ? { center: [map.getCenter().lng, map.getCenter().lat], bearing: map.getBearing() } : null;
    };
}
