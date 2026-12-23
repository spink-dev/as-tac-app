import type { Map as MlMap, MapMouseEvent, MapTouchEvent, PointLike } from 'maplibre-gl';
import { useUi, DRAW_COLORS, toast, type InputKind, type SnapCue, type ToolId } from '../core/store/ui';
import { mutate, useProject } from '../core/store/project';
import { addElement, canEdit, activeLayerId, elementLocked, existingTeamId, toastUndoable } from '../core/actions';
import { commitDrop } from '../core/live/drop';
import { newObjectPhases } from '../core/store/phaseFocus';
import { alignActive } from './align';
import { uid, nowIso } from '../core/model/factory';
import type { Element, LngLat, Project, Stroke } from '../core/model/schema';
import { insertVertex, moveVertex, setRadius, simplify, translateElement } from '../core/model/geometry';
import { distanceM } from '../core/geo/geo';
import { t } from '../i18n';
import { DRAG_LAYERS, HIT_LAYERS, INK_LAYER } from './planLayers';
import { idsInBox, visibleElements } from './select';
import { snapBase, snapToBase, snapToPlan } from './snap';
import { mapRef } from './MapView';
import { visibleInPhase } from './planFeatures';

type Pt = { x: number; y: number };
type DragKind = 'element' | 'vertex' | 'mid' | 'radius';
type InkTarget = 'streamer' | 'briefing' | 'plan';

interface DragGesture {
    type: 'drag';
    kind: DragKind;
    id: string;
    index: number;
    start: LngLat;
    startPoint: Pt;
    /** Everything that moves, as it was when the gesture began. Handles always move exactly one. */
    originals: Element[];
    strokes: Stroke[];
    /** From the finger or cursor to the handle it took hold of, in pixels. */
    grab: Pt;
    touch: boolean;
    /** Started by a long press: the tap that follows on release is not a click. */
    held: boolean;
    moved: boolean;
}

interface BoxGesture {
    type: 'box';
    start: Pt;
    held: boolean;
    moved: boolean;
}

interface InkGesture {
    type: 'ink';
    target: InkTarget;
    screen: [number, number][];
    points: LngLat[];
}

interface EraseGesture {
    type: 'erase';
    target: InkTarget;
    session: Set<string>;
    persisted: Set<string>;
}

type Gesture = DragGesture | BoxGesture | InkGesture | EraseGesture;

const CREATION: ToolId[] = ['marker', 'route', 'zone', 'text', 'bearing', 'measure'];
const MULTI_POINT: ToolId[] = ['route', 'zone', 'measure', 'bearing'];
const LONG_PRESS_MS = 450;
/** A dragged point floats this far above the finger, so the finger does not hide it. */
const TOUCH_LIFT = 56;
/** From this zoom on paths and buildings attract; further out they lie too close together. */
const BASE_SNAP_ZOOM = 14;

/** How the last draft point was set: decides whether Enter finishes or adds another one. */
let lastPointBy: 'pointer' | 'center' = 'pointer';
/** Crosshair position and point count after the last point set there: the same spot again finishes. */
let lastCenter: { at: LngLat; count: number } | null = null;

function setInput(input: InputKind) {
    if (useUi.getState().input !== input) {
        useUi.setState({ input });
    }
}

/** Keyboard work happens at the crosshair, so it has to show. */
export function markKeyboardInput() {
    if (useUi.getState().input === 'mouse') {
        setInput('key');
    }
}

/** Touch and narrow windows have no room for the details panel next to the map. */
function compact(): boolean {
    return useUi.getState().input === 'touch' || window.matchMedia('(max-width: 760px)').matches;
}

function ll(event: { lngLat: { lng: number; lat: number } }): LngLat {
    return [event.lngLat.lng, event.lngLat.lat];
}

function lockedLayers(project: Project): Set<string> {
    return new Set(project.layers.filter((layer) => layer.locked).map((layer) => layer.id));
}

function existingLayers(map: MlMap, ids: string[]): string[] {
    return ids.filter((id) => map.getLayer(id));
}

function box(point: Pt, r: number): [PointLike, PointLike] {
    return [[point.x - r, point.y - r], [point.x + r, point.y + r]];
}

const LABEL_LAYERS = ['plan-marker-labels-key', 'plan-marker-labels', 'plan-poi-labels', 'plan-poi-numbers'];
/** What a placing tool may grab to drag: the objects themselves, not their names. */
const SYMBOL_LAYERS = DRAG_LAYERS.filter((id) => !LABEL_LAYERS.includes(id));

/**
 * Plan element / stroke ids under the pointer: symbols and lines, then labels, then zone areas, and
 * labels of locked objects last. Within each group the topmost comes first.
 */
export function hitIds(map: MlMap, point: Pt, includeInk = true, radius = 10, layers = includeInk ? [...HIT_LAYERS, INK_LAYER] : HIT_LAYERS): string[] {
    const features = map.queryRenderedFeatures(box(point, radius), { layers: existingLayers(map, layers) });
    const project = useProject.getState().project;
    const ranks = new Map<string, number>();
    for (const feature of features) {
        const id = feature.properties?.id as string | undefined;
        if (!id || feature.properties?.session === 1) {
            continue;
        }
        let rank = feature.layer.id === 'plan-zone-fill' ? 2 : 0;
        if (LABEL_LAYERS.includes(feature.layer.id)) {
            const element = project?.elements.find((e) => e.id === id);
            rank = project && element && elementLocked(project, element) ? 3 : 1;
        }
        ranks.set(id, Math.min(rank, ranks.get(id) ?? rank));
    }
    return [...ranks].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

/** Nearest edit handle within reach; real corners win over the "new corner" handles between them. */
function hitHandle(map: MlMap, point: Pt, radius: number): { role: string; index: number; id: string; grab: Pt } | null {
    if (!map.getLayer('edit-handles')) {
        return null;
    }
    let best: { role: string; index: number; id: string; grab: Pt } | null = null;
    let bestScore = Infinity;
    for (const feature of map.queryRenderedFeatures(box(point, radius), { layers: ['edit-handles'] })) {
        if (feature.geometry.type !== 'Point') {
            continue;
        }
        const at = map.project(feature.geometry.coordinates as LngLat);
        const role = String(feature.properties.role);
        const score = Math.hypot(at.x - point.x, at.y - point.y) + (role === 'mid' ? 10 : 0);
        if (score < bestScore) {
            bestScore = score;
            best = { role, index: Number(feature.properties.index ?? 0), id: String(feature.properties.id), grab: { x: at.x - point.x, y: at.y - point.y } };
        }
    }
    return best;
}

function sameSpot(a: LngLat | undefined, b: LngLat | undefined): boolean {
    return Boolean(a && b && a[0] === b[0] && a[1] === b[1]);
}

/** What `p` snaps to: own points first, then building corners and paths of the basemap. */
function snapFor(map: MlMap, p: LngLat, options: { alt?: boolean; exclude?: ReadonlySet<string>; marker?: boolean } = {}): SnapCue | null {
    const ui = useUi.getState();
    const project = useProject.getState().project;
    if (!project || !ui.snap || options.alt || ui.streamer !== 'off') {
        return null;
    }
    const zoom = map.getZoom();
    const metersPerPixel = (40075016.686 * Math.cos((p[1] * Math.PI) / 180)) / (512 * 2 ** zoom);
    const radiusM = (ui.input === 'mouse' ? 10 : 18) * metersPerPixel;
    const points = ui.draft?.tool === ui.tool ? ui.draft.points : [];
    const last = points[points.length - 1];
    const own = snapToPlan(p, { elements: visibleElements(project), draft: points.slice(0, -1), exclude: options.exclude, markers: !options.marker }, radiusM);
    if (own && !sameSpot(own.p, last)) {
        return own;
    }
    const index = zoom >= BASE_SNAP_ZOOM ? snapBase() : null;
    const base = index ? snapToBase(p, index, radiusM) : null;
    return base && !sameSpot(base.p, last) ? base : null;
}

function snapForTool(map: MlMap, p: LngLat, alt = false): SnapCue | null {
    const { tool } = useUi.getState();
    return tool === 'text' || !CREATION.includes(tool) ? null : snapFor(map, p, { alt, marker: tool === 'marker' });
}

function showCue(cue: SnapCue | null) {
    const current = useUi.getState().snapCue;
    if (current !== cue && !(current && cue && current.kind === cue.kind && sameSpot(current.p, cue.p))) {
        useUi.setState({ snapCue: cue });
    }
}

let cueTimer = 0;
/** After a tap there is no hovering cursor: show briefly what the point snapped to. */
function flashCue(cue: SnapCue | null) {
    window.clearTimeout(cueTimer);
    showCue(cue);
    if (cue) {
        cueTimer = window.setTimeout(() => showCue(null), 900);
    }
}

/** Where ink drawn right now would go. `null`: drawing is not allowed. */
export function inkTarget(): InkTarget | null {
    const { streamer, mode } = useUi.getState();
    if (streamer !== 'off') {
        return 'streamer';
    }
    if (mode === 'briefing') {
        return 'briefing';
    }
    if (mode === 'plan' && !useProject.getState().readOnly) {
        return 'plan';
    }
    return null;
}

function currentPhaseId(project: Project): string | null {
    const ui = useUi.getState();
    return ui.mode === 'briefing' && project.phases.length > 0 ? project.phases[Math.min(ui.phaseIndex, project.phases.length - 1)].id : null;
}

function finishCreated(id: string, shiftKey: boolean) {
    if (!id) {
        return;
    }
    const project = useProject.getState().project;
    const ui = useUi.getState();
    // By touch the tool stays armed until «Fertig»: several objects in a row need no trip to the dock.
    const back = ui.input !== 'touch' && (project?.settings.returnToSelect ?? true) !== shiftKey;
    ui.set(back ? { tool: 'select', draft: null, snapCue: null } : { draft: null });
    if (compact()) {
        ui.set({ selection: [id], panel: null, sheet: 'closed' });
    } else {
        ui.select([id]);
    }
    ui.set({ placedId: id });
}

export function canFinish(tool: ToolId, points: number): boolean {
    return tool === 'zone' ? points >= 3 : (tool === 'route' || tool === 'measure') && points >= 2;
}

export function finishDraft(shiftKey = false) {
    const ui = useUi.getState();
    const draft = ui.draft;
    const project = useProject.getState().project;
    if (!draft || !project) {
        return;
    }
    const points = draft.points;
    if (!canFinish(draft.tool, points.length)) {
        // Too few points yet: keep them rather than throw them away.
        return;
    }
    if (draft.tool === 'measure') {
        ui.set({ measure: points, draft: null });
        return;
    }
    if (!canEdit()) {
        ui.set({ draft: null });
        return;
    }
    if (draft.tool === 'route' && points.length >= 2) {
        const style = ui.routeStyle;
        const id = addElement({
            kind: 'route', id: uid('el'), points, style, arrow: style !== 'boundary',
            teamId: existingTeamId(project, draft.teamId) ?? (style === 'boundary' ? undefined : existingTeamId(project, ui.activeTeamId)),
        }, t('tool.route'));
        finishCreated(id, shiftKey);
        return;
    }
    if (draft.tool === 'zone' && ui.zoneShape === 'polygon' && points.length >= 3) {
        const id = addElement({
            kind: 'zone', id: uid('el'), shape: { type: 'polygon', points }, category: ui.zoneCategory, fillOpacity: 0.18, label: t(`zone.${ui.zoneCategory}`),
        }, t('tool.zone'));
        finishCreated(id, shiftKey);
        return;
    }
    ui.set({ draft: null });
}

function addDraftPoint(map: MlMap, p: LngLat, point: Pt, shiftKey: boolean) {
    const ui = useUi.getState();
    const tool = ui.tool;
    const draft = ui.draft && ui.draft.tool === tool ? ui.draft : { tool, points: [] as LngLat[] };
    if (tool === 'zone' && ui.zoneShape === 'circle') {
        if (draft.points.length === 0) {
            ui.set({ draft: { ...draft, points: [p] } });
            return;
        }
        const center = draft.points[0];
        const id = addElement({
            kind: 'zone', id: uid('el'), shape: { type: 'circle', center, radiusM: Math.max(1, distanceM(center, p)) },
            category: ui.zoneCategory, fillOpacity: 0.18, label: t(`zone.${ui.zoneCategory}`),
        }, t('tool.zone'));
        finishCreated(id, shiftKey);
        return;
    }
    if (tool === 'bearing') {
        if (draft.points.length === 0) {
            ui.set({ draft: { ...draft, points: [p] } });
            return;
        }
        const id = addElement({ kind: 'bearing', id: uid('el'), start: draft.points[0], end: p }, t('tool.bearing'));
        finishCreated(id, shiftKey);
        return;
    }
    if (draft.points.length > 0) {
        const first = map.project(draft.points[0]);
        const last = map.project(draft.points[draft.points.length - 1]);
        if (tool === 'zone' && draft.points.length >= 3 && Math.hypot(first.x - point.x, first.y - point.y) < 16) {
            finishDraft(shiftKey);
            return;
        }
        if (draft.points.length >= 2 && Math.hypot(last.x - point.x, last.y - point.y) < 12) {
            finishDraft(shiftKey);
            return;
        }
    }
    if (tool === 'measure' && ui.measure && !ui.draft) {
        ui.set({ measure: null });
    }
    // Without a cursor the open leg starts to follow the crosshair again once the map moves.
    ui.set({ draft: { ...draft, points: [...draft.points, p], hover: ui.input === 'mouse' ? draft.hover : undefined } });
}

function createPointElement(p: LngLat, shiftKey: boolean) {
    const ui = useUi.getState();
    const project = useProject.getState().project;
    if (!project) {
        return;
    }
    if (ui.tool === 'marker') {
        const type = ui.markerType;
        const team = (type === 'unit' || type === 'hq' || type === 'enemy') && ui.activeTeamId ? project.teams.find((x) => x.id === ui.activeTeamId) : undefined;
        const id = addElement({ kind: 'marker', id: uid('el'), pos: p, type, teamId: team?.id, label: type === 'unit' && team ? team.callsign ?? team.name : undefined }, t(`marker.${type}`));
        finishCreated(id, shiftKey);
    } else if (ui.tool === 'text') {
        const id = addElement({ kind: 'text', id: uid('el'), pos: p, text: t('tool.text'), size: 14 }, t('tool.text'));
        finishCreated(id, false);
    }
}

function commitStroke(target: InkTarget, stroke: Stroke) {
    const ui = useUi.getState();
    const project = useProject.getState().project;
    if (!project || inkTarget() !== target) {
        return;
    }
    if (target === 'streamer') {
        ui.set({ streamerInk: [...ui.streamerInk, stroke] });
    } else if (target === 'briefing') {
        const phase = currentPhaseId(project);
        if (project.settings.keepBriefingInk && !useProject.getState().readOnly) {
            mutate(t('briefing.ink'), (draft) => {
                draft.drawings.push({ ...stroke, briefingOnly: true, phaseIds: phase ? [phase] : undefined });
            });
        } else {
            ui.set({ briefingInk: [...ui.briefingInk, stroke] });
        }
    } else {
        const layer = activeLayerId(project);
        if (!layer) {
            toast(t('common.locked'), { tone: 'warn' });
            return;
        }
        mutate(t('tool.draw'), (draft) => {
            draft.drawings.push({ ...stroke, layerId: layer, ...newObjectPhases(project) });
        });
    }
}

/** Strokes within `radius` screen px that the gesture's target may erase (visible ones only). */
function erasableAt(map: MlMap, point: Pt, radius: number, target: InkTarget): { session: string[]; persisted: string[] } {
    const ui = useUi.getState();
    const project = useProject.getState().project;
    if (!project) {
        return { session: [], persisted: [] };
    }
    const near = (stroke: Stroke) => {
        for (let i = 1; i < stroke.points.length; i++) {
            const a = map.project(stroke.points[i - 1]);
            const b = map.project(stroke.points[i]);
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const lengthSq = dx * dx + dy * dy || 1;
            const tt = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq));
            if (Math.hypot(a.x + tt * dx - point.x, a.y + tt * dy - point.y) <= radius + stroke.width / 2) {
                return true;
            }
        }
        return false;
    };
    const layers = new Map(project.layers.map((layer) => [layer.id, layer]));
    const usable = (stroke: Stroke) => {
        const layer = layers.get(stroke.layerId ?? project.layers[0].id);
        return !layer || (layer.visible && !layer.locked);
    };
    if (target === 'streamer') {
        return { session: ui.streamerInk.filter(near).map((s) => s.id), persisted: [] };
    }
    if (target === 'briefing') {
        const phase = currentPhaseId(project);
        const keep = project.settings.keepBriefingInk && !useProject.getState().readOnly;
        return {
            session: ui.briefingInk.filter(near).map((s) => s.id),
            persisted: keep ? project.drawings.filter((s) => s.briefingOnly && visibleInPhase(s.phaseIds, phase) && usable(s) && near(s)).map((s) => s.id) : [],
        };
    }
    return { session: [], persisted: project.drawings.filter((s) => !s.briefingOnly && usable(s) && near(s)).map((s) => s.id) };
}

function placeWithTool(map: MlMap, p: LngLat, screen: Pt, shiftKey: boolean) {
    const { tool } = useUi.getState();
    if (tool === 'marker' || tool === 'text') {
        createPointElement(p, shiftKey);
    } else if (MULTI_POINT.includes(tool)) {
        addDraftPoint(map, p, screen, shiftKey);
    }
}

/** Sets a point, marker or text where the crosshair is: the «Hier setzen» button and the Enter key. */
export function placeAtCenter(shiftKey = false): boolean {
    const map = mapRef.current;
    const { tool } = useUi.getState();
    if (!map || !CREATION.includes(tool) || (tool !== 'measure' && !canEdit())) {
        return false;
    }
    const c = map.getCenter();
    const raw: LngLat = [c.lng, c.lat];
    const { draft } = useUi.getState();
    if (draft && lastPointBy === 'center' && lastCenter?.count === draft.points.length && sameSpot(lastCenter.at, raw) && canFinish(draft.tool, draft.points.length)) {
        finishDraft(shiftKey);
        return true;
    }
    const cue = snapForTool(map, raw);
    lastPointBy = 'center';
    flashCue(cue);
    const p = cue?.p ?? raw;
    placeWithTool(map, p, map.project(p), shiftKey);
    lastCenter = { at: raw, count: useUi.getState().draft?.points.length ?? 0 };
    return true;
}

/** Enter on the map: finish what was drawn with the pointer, otherwise set or pick at the crosshair. */
export function enterOnMap(shiftKey: boolean): boolean {
    const map = mapRef.current;
    const ui = useUi.getState();
    if (!map) {
        return false;
    }
    if (ui.draft && lastPointBy === 'pointer' && ui.input !== 'key') {
        // Drawn with the pointer and no key has moved the map since: a point at the crosshair would be far off.
        if (canFinish(ui.draft.tool, ui.draft.points.length)) {
            finishDraft(shiftKey);
        }
        return true;
    }
    markKeyboardInput();
    if (ui.tool === 'select') {
        const id = hitIds(map, map.project(map.getCenter()))[0];
        if (id) {
            ui.select([id]);
        }
        return Boolean(id);
    }
    return placeAtCenter(shiftKey);
}

let abortActive: (() => boolean) | null = null;

/** Cancel any in-progress drag, stroke or erase without committing it. Returns true if one was active. */
export function abortGesture(): boolean {
    return abortActive?.() ?? false;
}

export function installInteraction(map: MlMap): () => void {
    let gesture: Gesture | null = null;
    let releasedAt = 0;
    let lastClick: { x: number; y: number; ids: string[]; index: number } | null = null;
    let spacePan = false;
    let touchAt = -Infinity;
    let hold: { timer: number; at: Pt } | null = null;

    /** Browsers send mouse events after a tap; they are the same tap, not a mouse. */
    const fromTouch = () => performance.now() - touchAt < 800;

    function clearHold() {
        if (hold) {
            window.clearTimeout(hold.timer);
            hold = null;
        }
    }

    const canvas = map.getCanvasContainer();

    function applyToolState() {
        const { tool } = useUi.getState();
        const inking = (tool === 'draw' || tool === 'erase') && inkTarget() !== null;
        if ((inking && !spacePan) || (gesture?.type === 'drag' && (gesture.moved || gesture.held)) || gesture?.type === 'box') {
            map.dragPan.disable();
        } else {
            map.dragPan.enable();
        }
        if (MULTI_POINT.includes(tool)) {
            map.doubleClickZoom.disable();
        } else {
            map.doubleClickZoom.enable();
        }
        canvas.style.cursor = CREATION.includes(tool) ? 'crosshair' : inking ? 'cell' : '';
    }

    function abort(): boolean {
        clearHold();
        if (!gesture) {
            return false;
        }
        const ui = useUi.getState();
        gesture = null;
        ui.set({ override: null, groupOverride: null, box: null, snapCue: null, draft: ui.draft?.tool === 'draw' ? null : ui.draft });
        stopWindowWatch();
        applyToolState();
        return true;
    }
    abortActive = abort;

    const onWindowUp = () => endPress();
    const onWindowBlur = () => {
        abort();
    };
    function startWindowWatch() {
        window.addEventListener('pointerup', onWindowUp);
        window.addEventListener('blur', onWindowBlur);
    }
    function stopWindowWatch() {
        window.removeEventListener('pointerup', onWindowUp);
        window.removeEventListener('blur', onWindowBlur);
    }

    /** Take hold of one object, or of the whole selection it belongs to. */
    function beginDrag(id: string, p: LngLat, point: Pt, touch: boolean, held: boolean): boolean {
        const project = useProject.getState().project;
        if (!project) {
            return false;
        }
        const { selection } = useUi.getState();
        const ids = new Set(selection.includes(id) ? selection : [id]);
        const locked = lockedLayers(project);
        const originals = project.elements.filter((element) => ids.has(element.id) && !elementLocked(project, element));
        const strokes = project.drawings.filter((stroke) => ids.has(stroke.id) && !locked.has(stroke.layerId ?? project.layers[0]?.id ?? ''));
        if (![...originals, ...strokes].some((item) => item.id === id)) {
            return false;
        }
        gesture = { type: 'drag', kind: 'element', id, index: 0, start: p, startPoint: point, originals, strokes, grab: { x: 0, y: 0 }, touch, held, moved: false };
        startWindowWatch();
        return true;
    }

    /** A finger resting on an object takes hold of it; on empty map it opens a selection box («Mehrere»). */
    function armHold(id: string | undefined, p: LngLat, point: Pt) {
        clearHold();
        if (!id && !useUi.getState().multi) {
            return;
        }
        const timer = window.setTimeout(() => {
            hold = null;
            const ui = useUi.getState();
            if (gesture || !canEdit()) {
                return;
            }
            if (id) {
                if (!ui.selection.includes(id)) {
                    ui.set({ selection: ui.multi ? [...ui.selection, id] : [id] });
                }
                beginDrag(id, p, point, true, true);
            } else {
                gesture = { type: 'box', start: point, held: true, moved: false };
                startWindowWatch();
            }
            applyToolState();
            navigator.vibrate?.(15);
        }, LONG_PRESS_MS);
        hold = { timer, at: point };
    }

    function startPress(event: MapMouseEvent | MapTouchEvent, touch: boolean): boolean {
        const ui = useUi.getState();
        const project = useProject.getState().project;
        if (!project || gesture || alignActive()) {
            return false;
        }
        const point = event.point;
        const p = ll(event);
        const target = inkTarget();
        if ((ui.tool === 'draw' || ui.tool === 'erase') && target && !spacePan) {
            if (ui.tool === 'draw') {
                gesture = { type: 'ink', target, screen: [[point.x, point.y]], points: [p] };
            } else {
                gesture = { type: 'erase', target, session: new Set(), persisted: new Set() };
                collectErase(gesture, point);
            }
            startWindowWatch();
            return true;
        }
        if (!canEdit() || ui.override) {
            return false;
        }
        if (!touch && ui.tool === 'select' && (event.originalEvent as MouseEvent).shiftKey) {
            gesture = { type: 'box', start: point, held: false, moved: false };
            startWindowWatch();
            return true;
        }
        const single = ui.selection.length === 1 ? ui.selection[0] : null;
        if (ui.tool === 'select' && single) {
            const handle = hitHandle(map, point, touch ? 24 : 14);
            const element = handle ? project.elements.find((e) => e.id === handle.id) : undefined;
            if (handle && element && !elementLocked(project, element)) {
                const kind: DragKind = handle.role === 'mid' ? 'mid' : handle.role === 'radius' ? 'radius' : handle.role === 'move' ? 'element' : 'vertex';
                gesture = { type: 'drag', kind, id: element.id, index: handle.index, start: p, startPoint: point, originals: [element], strokes: [], grab: handle.grab, touch, held: false, moved: false };
                startWindowWatch();
                return true;
            }
        }
        const drafting = Boolean(ui.draft && ui.draft.points.length > 0);
        if (drafting || (ui.tool !== 'select' && !project.settings.directManipulation)) {
            return false;
        }
        const inkSelected = project.drawings.some((stroke) => ui.selection.includes(stroke.id));
        const ids = hitIds(map, point, false, touch ? 14 : 8, ui.tool !== 'select' ? SYMBOL_LAYERS : inkSelected ? [...DRAG_LAYERS, INK_LAYER] : DRAG_LAYERS).filter((id) => {
            const element = project.elements.find((e) => e.id === id);
            if (!element) {
                return ui.tool === 'select' && ui.selection.includes(id);
            }
            return !elementLocked(project, element) && (ui.tool === 'select' || element.kind === 'marker' || element.kind === 'text');
        });
        // A selected line or zone comes last, so it never blocks grabbing a marker on top of it.
        const own = ids.find((id) => id === single && !['marker', 'text'].includes(project.elements.find((e) => e.id === id)?.kind ?? ''));
        const others = ids.filter((id) => id !== own);
        // Prefer what the user selected (e.g. after tap-cycling to a lower one).
        const selected = others.find((id) => ui.selection.includes(id));
        if (touch) {
            // A swipe over an object the user did not choose is meant for the map.
            const chosen = selected ?? own;
            if (!chosen) {
                armHold(others[0], p, point);
                return false;
            }
            return beginDrag(chosen, p, point, true, false);
        }
        const grabbed = selected ?? others[0] ?? own;
        return grabbed ? beginDrag(grabbed, p, point, false, false) : false;
    }

    function collectErase(state: EraseGesture, point: Pt) {
        const hits = erasableAt(map, point, useUi.getState().eraserPx, state.target);
        hits.session.forEach((id) => state.session.add(id));
        hits.persisted.forEach((id) => state.persisted.add(id));
        if (hits.session.length > 0) {
            const ui = useUi.getState();
            ui.set({ briefingInk: ui.briefingInk.filter((s) => !state.session.has(s.id)), streamerInk: ui.streamerInk.filter((s) => !state.session.has(s.id)) });
        }
    }

    function moveTo(event: MapMouseEvent | MapTouchEvent) {
        const p = ll(event);
        const point = event.point;
        const alt = Boolean((event.originalEvent as MouseEvent).altKey);
        if (gesture?.type === 'ink') {
            const last = gesture.screen[gesture.screen.length - 1];
            if (Math.hypot(point.x - last[0], point.y - last[1]) >= 2) {
                gesture.screen.push([point.x, point.y]);
                gesture.points.push(p);
                useUi.getState().set({ draft: { tool: 'draw', points: [...gesture.points] } });
            }
            return;
        }
        if (gesture?.type === 'erase') {
            collectErase(gesture, point);
            return;
        }
        if (gesture?.type === 'box') {
            const { start } = gesture;
            gesture.moved ||= Math.hypot(point.x - start.x, point.y - start.y) >= 4;
            if (gesture.moved) {
                useUi.getState().set({ box: { x0: start.x, y0: start.y, x1: point.x, y1: point.y } });
            }
            return;
        }
        if (gesture?.type === 'drag') {
            dragTo(gesture, p, point, alt);
            return;
        }
        const ui = useUi.getState();
        if (CREATION.includes(ui.tool)) {
            const cue = snapForTool(map, p, alt);
            showCue(cue);
            if (ui.draft) {
                ui.set({ draft: { ...ui.draft, hover: cue?.p ?? p } });
            }
        }
    }

    function dragTo(state: DragGesture, p: LngLat, point: Pt, alt: boolean) {
        const distance = Math.hypot(point.x - state.startPoint.x, point.y - state.startPoint.y);
        // A gloved finger never rests quite still: it has to travel further before anything moves.
        if (!state.moved && distance < (state.touch ? 10 : 4)) {
            return;
        }
        if (!state.moved) {
            state.moved = true;
            map.dragPan.disable();
        }
        const ui = useUi.getState();
        const [first] = state.originals;
        if (state.kind === 'element') {
            let dLng = p[0] - state.start[0];
            let dLat = p[1] - state.start[1];
            let cue: SnapCue | null = null;
            if (state.originals.length === 1 && state.strokes.length === 0) {
                if (first.kind === 'marker') {
                    cue = snapFor(map, [first.pos[0] + dLng, first.pos[1] + dLat], { alt, exclude: new Set([first.id]), marker: true });
                    if (cue) {
                        dLng = cue.p[0] - first.pos[0];
                        dLat = cue.p[1] - first.pos[1];
                    }
                }
                ui.set({ override: translateElement(first, dLng, dLat) });
            } else {
                ui.set({
                    groupOverride: {
                        elements: state.originals.map((element) => translateElement(element, dLng, dLat)),
                        strokes: state.strokes.map((stroke) => ({ ...stroke, points: stroke.points.map(([lng, lat]): LngLat => [lng + dLng, lat + dLat]) })),
                    },
                });
            }
            showCue(cue);
            return;
        }
        const lift = state.touch ? Math.min(1, distance / 40) : 0;
        const at = map.unproject([point.x + state.grab.x * (1 - lift), point.y + state.grab.y * (1 - lift) - TOUCH_LIFT * lift]);
        const raw: LngLat = [at.lng, at.lat];
        if (state.kind === 'radius') {
            ui.set({ override: setRadius(first, raw) });
            return;
        }
        const cue = snapFor(map, raw, { alt, exclude: new Set([first.id]) });
        const target = cue?.p ?? raw;
        ui.set({ override: state.kind === 'vertex' ? moveVertex(first, state.index, target) : insertVertex(first, state.index, target) });
        showCue(cue);
    }

    function endPress() {
        clearHold();
        const state = gesture;
        if (!state) {
            return;
        }
        gesture = null;
        stopWindowWatch();
        releasedAt = performance.now();
        const ui = useUi.getState();
        if (state.type === 'ink') {
            ui.set({ draft: null });
            if (state.points.length >= 2) {
                const keep = simplify(state.screen, 1.2).slice(0, 4000);
                commitStroke(state.target, {
                    id: uid('ink'), points: keep.map((i) => state.points[i]), color: DRAW_COLORS[ui.drawColor] ?? DRAW_COLORS[0], width: ui.drawWidth, opacity: 0.95, createdAt: nowIso(),
                });
            }
        } else if (state.type === 'erase') {
            const ids = new Set(state.persisted);
            if (ids.size > 0 && inkTarget() === state.target) {
                mutate(t('tool.erase'), (draft) => {
                    draft.drawings = draft.drawings.filter((stroke) => !ids.has(stroke.id));
                });
            }
        } else if (state.type === 'box') {
            const project = useProject.getState().project;
            const rect = ui.box;
            ui.set({ box: null });
            if (state.moved && rect && project && canEdit()) {
                const found = idsInBox(project, rect, (p) => map.project(p));
                ui.set({ selection: [...new Set([...ui.selection, ...found])] });
            } else if (!state.held) {
                releasedAt = 0;
            }
        } else {
            const { override, groupOverride } = ui;
            ui.set({ override: null, groupOverride: null, snapCue: null });
            const elements = override ? [override] : groupOverride?.elements ?? [];
            const strokes = groupOverride?.strokes ?? [];
            if (state.moved && canEdit()) {
                const before = new Map(state.originals.map((element) => [element.id, element]));
                const inkBefore = new Map(state.strokes.map((stroke) => [stroke.id, stroke]));
                const done = commitDrop(
                    state.kind === 'element' ? t('ws.move') : t('common.edit'),
                    elements.map((dragged) => ({ start: before.get(dragged.id) ?? dragged, dragged })),
                    strokes.map((dragged) => ({ start: inkBefore.get(dragged.id) ?? dragged, dragged })),
                );
                if (done && state.touch) {
                    const n = elements.length + strokes.length;
                    toastUndoable(n > 1 ? t('ws.movedMany', { n }) : t('ws.moved'));
                }
                if (!ui.selection.includes(state.id)) {
                    pick([state.id], false);
                }
            } else if (!state.moved && !state.held) {
                releasedAt = 0;
            }
        }
        applyToolState();
    }

    /** By touch the chip shows the choice and the map stays free; the mouse opens the details beside it. */
    function pick(ids: string[], additive: boolean) {
        const ui = useUi.getState();
        const panelOpen = ui.panel !== null && ui.sheet !== 'closed';
        if (additive || panelOpen || ui.input !== 'touch') {
            ui.select(ids, additive);
        } else {
            ui.set({ selection: ids });
        }
    }

    const onDown = (event: MapMouseEvent) => {
        if (event.originalEvent.button !== 0) {
            return;
        }
        if (fromTouch()) {
            return;
        }
        setInput('mouse');
        releasedAt = 0;
        if (startPress(event, false)) {
            event.preventDefault();
        }
    };
    const onTouchStart = (event: MapTouchEvent) => {
        releasedAt = 0;
        touchAt = performance.now();
        setInput('touch');
        if (event.points.length > 1) {
            abort();
            return;
        }
        if (startPress(event, true)) {
            event.preventDefault();
        }
    };
    const onMove = (event: MapMouseEvent) => {
        if (fromTouch() || (gesture?.type === 'drag' && gesture.touch)) {
            return;
        }
        setInput('mouse');
        if (gesture && (event.originalEvent as MouseEvent).buttons === 0) {
            endPress();
            return;
        }
        moveTo(event);
    };
    const onTouchMove = (event: MapTouchEvent) => {
        touchAt = performance.now();
        if (hold && Math.hypot(event.point.x - hold.at.x, event.point.y - hold.at.y) > 10) {
            clearHold();
        }
        // Only a gesture follows the finger; panning the map is not hovering.
        if (event.points.length === 1 && gesture) {
            moveTo(event);
        }
    };
    const onUp = () => endPress();
    const onTouchEnd = () => {
        touchAt = performance.now();
        endPress();
    };
    /** The menu a long press would open belongs to the browser, not to a map. */
    const onContextMenu = (event: Event) => {
        if (fromTouch() || gesture) {
            event.preventDefault();
        }
    };
    /** Without a cursor the crosshair is the pointer: it snaps and pulls the open leg along. */
    const onMapMove = () => {
        const ui = useUi.getState();
        if (ui.input === 'mouse' || gesture || !CREATION.includes(ui.tool)) {
            return;
        }
        const c = map.getCenter();
        const raw: LngLat = [c.lng, c.lat];
        const cue = snapForTool(map, raw);
        showCue(cue);
        if (ui.draft && ui.draft.points.length > 0) {
            ui.set({ draft: { ...ui.draft, hover: cue?.p ?? raw } });
        }
    };
    const onTouchCancel = () => abort();

    const onClick = (event: MapMouseEvent) => {
        if (releasedAt && performance.now() - releasedAt < 350) {
            releasedAt = 0;
            return;
        }
        const ui = useUi.getState();
        const project = useProject.getState().project;
        if (!project || alignActive()) {
            return;
        }
        const shiftKey = (event.originalEvent as MouseEvent).shiftKey;
        const p = ll(event);
        const tool = ui.tool;
        if (tool === 'draw' || tool === 'erase') {
            return;
        }
        if (tool !== 'select' && tool !== 'measure' && !canEdit()) {
            return;
        }
        // An armed tool always places; only the select tool picks what is there.
        if (tool === 'select') {
            const ids = hitIds(map, event.point);
            if (ids.length > 0) {
                let index = 0;
                if (lastClick && Math.hypot(lastClick.x - event.point.x, lastClick.y - event.point.y) < 6 && lastClick.ids.join() === ids.join()) {
                    index = (lastClick.index + 1) % ids.length;
                }
                lastClick = { x: event.point.x, y: event.point.y, ids, index };
                pick([ids[index]], shiftKey || ui.multi);
                return;
            }
            lastClick = null;
            // While collecting several, a tap beside an object must not lose them all.
            if (ui.selection.length > 0 && !ui.multi && !shiftKey) {
                ui.set({ selection: [] });
            }
            return;
        }
        const cue = snapForTool(map, p, (event.originalEvent as MouseEvent).altKey);
        lastPointBy = 'pointer';
        if (ui.input === 'touch') {
            flashCue(cue);
        }
        placeWithTool(map, cue?.p ?? p, event.point, shiftKey);
    };

    const onDblClick = (event: MapMouseEvent) => {
        const ui = useUi.getState();
        if (ui.draft && MULTI_POINT.includes(ui.tool)) {
            event.preventDefault();
            finishDraft((event.originalEvent as MouseEvent).shiftKey);
        }
    };

    const onKey = (event: KeyboardEvent) => {
        const target = event.target as HTMLElement | null;
        // Space belongs to focused controls (buttons, tabs, switches, dialogs) and text fields.
        if (event.code !== 'Space' || target?.closest?.('input, textarea, select, [contenteditable], button, a[href], summary, [role="button"], [role="menuitem"], [role="switch"], [role="tab"], [role="option"], dialog')) {
            return;
        }
        // Keep space from activating a focused button while it is used for panning.
        event.preventDefault();
        const down = event.type === 'keydown';
        if (down !== spacePan) {
            spacePan = down;
            applyToolState();
        }
    };
    const onBlur = () => {
        if (spacePan) {
            spacePan = false;
            applyToolState();
        }
    };

    map.on('mousedown', onDown);
    map.on('touchstart', onTouchStart);
    map.on('mousemove', onMove);
    map.on('touchmove', onTouchMove);
    map.on('mouseup', onUp);
    map.on('touchend', onTouchEnd);
    map.on('touchcancel', onTouchCancel);
    map.on('move', onMapMove);
    canvas.addEventListener('contextmenu', onContextMenu);
    // Shift-drag draws our selection box, not MapLibre's zoom box.
    map.boxZoom.disable();
    map.on('click', onClick);
    map.on('dblclick', onDblClick);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', onBlur);
    const unsubUi = useUi.subscribe((state, prev) => {
        if (state.tool !== prev.tool || state.mode !== prev.mode || state.streamer !== prev.streamer) {
            // A gesture never survives a change of what it is allowed to do.
            abort();
            applyToolState();
            seedRoute(state.tool, prev.tool);
        }
    });
    const unsubProject = useProject.subscribe((state, prev) => {
        if (state.readOnly !== prev.readOnly) {
            abort();
            applyToolState();
        }
    });
    applyToolState();

    return () => {
        abort();
        if (abortActive === abort) {
            abortActive = null;
        }
        map.off('mousedown', onDown);
        map.off('touchstart', onTouchStart);
        map.off('mousemove', onMove);
        map.off('touchmove', onTouchMove);
        map.off('mouseup', onUp);
        map.off('touchend', onTouchEnd);
        map.off('touchcancel', onTouchCancel);
        map.off('move', onMapMove);
        canvas.removeEventListener('contextmenu', onContextMenu);
        map.off('click', onClick);
        map.off('dblclick', onDblClick);
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('keyup', onKey);
        window.removeEventListener('blur', onBlur);
        unsubUi();
        unsubProject();
    };
}

/** Arming Route with a friendly unit selected seeds the first waypoint at that unit. */
function seedRoute(tool: ToolId, prevTool: ToolId) {
    if (tool !== 'route' || prevTool === 'route' || !canEdit()) {
        return;
    }
    const ui = useUi.getState();
    const project = useProject.getState().project;
    if (!project || ui.selection.length !== 1) {
        return;
    }
    const element = project.elements.find((e) => e.id === ui.selection[0]);
    if (element?.kind === 'marker' && (element.type === 'unit' || element.type === 'hq') && element.teamId) {
        lastPointBy = 'pointer';
        ui.set({ draft: { tool: 'route', points: [element.pos], teamId: element.teamId } });
    }
}

export function removeLastDraftPoint() {
    const ui = useUi.getState();
    if (!ui.draft) {
        return;
    }
    const points = ui.draft.points.slice(0, -1);
    ui.set({ draft: points.length > 0 ? { ...ui.draft, points } : null });
}

export function cancelDraft() {
    const ui = useUi.getState();
    if (abortGesture()) {
        return true;
    }
    if (ui.override) {
        ui.set({ override: null });
        return true;
    }
    if (ui.draft) {
        ui.set({ draft: null });
        return true;
    }
    if (ui.measure) {
        ui.set({ measure: null });
        return true;
    }
    return false;
}

export function mapCenter(): LngLat | null {
    const center = mapRef.current?.getCenter();
    return center ? [center.lng, center.lat] : null;
}
