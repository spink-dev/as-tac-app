import type { Draft } from 'immer';
import { mutate, useProject } from './store/project';
import { toast, useUi } from './store/ui';
import { uid } from './model/factory';
import { LIMITS, MAX, type ControlPoint, type Element, type ImageOverlay, type LngLat, type Project } from './model/schema';
import { prepareImage, putAsset } from './storage/assets';
import { bestFit, cornersFromGeoref, georefFromCorners, hullShare, leaveOneOut, pixelToLngLat, placeImage, remapThroughImage, type Affine, type Corners, type LeaveOneOut } from './geo/affine';
import { boundsSizeM, distanceM, localProjector } from './geo/geo';
import { knownImage } from './templates/knownImages';
import { translateElement } from './model/geometry';
import { canEdit } from './actions';
import { commitImageDrop } from './live/drop';
import { t } from '../i18n';

const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export interface ViewHint {
    center: LngLat;
    bounds: [number, number, number, number];
}

/** Add an image map. Known event maps are aligned by fingerprint; others are placed in view. */
export async function addImageMap(file: File, view: ViewHint): Promise<string | null> {
    const project = useProject.getState().project;
    if (!project || !canEdit()) {
        return null;
    }
    // Check the limit before storing anything: the schema caps image maps per plan.
    if (project.images.length >= LIMITS.images) {
        toast(t('maps.limit', { n: LIMITS.images }), { tone: 'warn' });
        return null;
    }
    const prepared = await prepareImage(file);
    const mime = IMAGE_MIME.has(prepared.blob.type) ? prepared.blob.type : 'image/webp';
    const asset = await putAsset(prepared.blob, file.name, { width: prepared.width, height: prepared.height });
    const known = prepared.downscaled ? null : knownImage(prepared.originalHash, prepared.width, prepared.height);
    let corners: Corners;
    let fit: ImageOverlay['fit'];
    let controlPoints: ControlPoint[] | undefined;
    if (known) {
        const result = bestFit(known.controlPoints);
        corners = cornersFromGeoref(result.georef, prepared.width, prepared.height);
        fit = { method: 'known', ...storedError(result.loo) };
        controlPoints = known.controlPoints;
    } else {
        const { width } = boundsSizeM(view.bounds);
        corners = placeImage(view.center, prepared.width, prepared.height, (width * 0.7) / prepared.width);
        fit = { method: 'manual' };
    }
    const image: ImageOverlay = {
        id: uid('img'), name: (known?.name ?? file.name.replace(/\.[^.]+$/, '')).slice(0, 160) || 'Bildkarte', asset: asset.hash, mime: mime as ImageOverlay['mime'],
        width: prepared.width, height: prepared.height, corners, opacity: known ? 0.85 : 0.75, visible: true, controlPoints, fit, knownId: known?.id,
    };
    if (!validCorners(corners)) {
        // E.g. zoomed out to the whole world: the rough placement would not fit on the map.
        toast(t('align.outOfRange'), { tone: 'warn' });
        return null;
    }
    if (!mutate(t('maps.addImage'), (draft) => {
        draft.images.push(image);
    })) {
        return null;
    }
    if (known) {
        toast(t('maps.known', { rms: String(fit?.rmsM ?? '') }), { tone: 'ok' });
    } else {
        toast(t('maps.unaligned'));
        startAligning(image.id);
    }
    return image.id;
}

/** Open the alignment tool. On a phone the panel sheet would cover both the map and the steps, so it closes. */
export function startAligning(id: string) {
    const narrow = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 760px), (max-height: 500px)').matches);
    useUi.getState().set({ imageEditId: id, tool: 'select', selection: [], ...(narrow ? { panel: null } : {}) });
}

/** Corners usable as a MapLibre image source and inside the schema's world bounds. */
export function validCorners(corners: Corners): boolean {
    return corners.length === 4 && corners.every((c) => Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 85.06);
}

function linearDet(affine: Affine): number {
    return Math.abs(affine.a * affine.e - affine.b * affine.d);
}

/** Area scale between two placements (metres per metre), robust to rotation and shear. */
function placementScale(from: Corners, to: Corners, w: number, h: number): number {
    const before = linearDet(georefFromCorners(from, w, h).affine);
    const after = linearDet(georefFromCorners(to, w, h).affine);
    const scale = Math.sqrt(after / before);
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

function remapElement(element: Element, from: Corners, to: Corners, w: number, h: number, scale: number): Element {
    const map = (p: LngLat) => remapThroughImage(p, from, to, w, h);
    switch (element.kind) {
        case 'marker':
        case 'text':
            return { ...element, pos: map(element.pos) };
        case 'route':
            return { ...element, points: element.points.map(map) };
        case 'bearing':
            return { ...element, start: map(element.start), end: map(element.end) };
        case 'zone': {
            if (element.shape.type === 'circle') {
                const center = map(element.shape.center);
                return { ...element, shape: { ...element.shape, center, radiusM: Math.min(MAX.radiusM, element.shape.radiusM * scale) }, labelPos: element.labelPos ? map(element.labelPos) : undefined };
            }
            return { ...element, shape: { ...element.shape, points: element.shape.points.map(map) }, labelPos: element.labelPos ? map(element.labelPos) : undefined };
        }
    }
}

/** Everything that says where an image lies, for comparing two states of it. */
function placementOf(image: ImageOverlay): string {
    return JSON.stringify([image.corners, image.controlPoints ?? null, image.fit?.method ?? null, image.fit?.rmsM ?? null, image.fit?.maxM ?? null]);
}

/**
 * Write a new placement; bound elements follow when requested. One undo step per key.
 * Refuses placements outside the world (the change would make the plan unloadable).
 *
 * `start` is the image as it was when the gesture began. When a live partner has placed the same image
 * anew since then, theirs stays and this placement is listed for a decision (`commitImageDrop`); the
 * bound objects then stay too, because the image did not move.
 */
export function setImagePlacement(id: string, corners: Corners, patch: Partial<ImageOverlay>, moveBound: boolean, key: string, start?: ImageOverlay): boolean {
    const project = useProject.getState().project;
    const image = project?.images.find((i) => i.id === id);
    if (!project || !image || !canEdit() || image.locked) {
        return false;
    }
    if (!validCorners(corners)) {
        toast(t('align.outOfRange'), { tone: 'warn' });
        return false;
    }
    if (start && placementOf(start) !== placementOf(image)) {
        return commitImageDrop(t('align.title'), start, { ...start, ...patch, corners });
    }
    const from = image.corners;
    const scale = placementScale(from, corners, image.width, image.height);
    return mutate(t('align.title'), (draft) => {
        const target = draft.images.find((i) => i.id === id);
        if (!target) {
            return;
        }
        Object.assign(target, patch, { corners });
        if (moveBound) {
            const map = (p: LngLat) => remapThroughImage(p, from, corners, image.width, image.height);
            draft.elements.forEach((element, i) => {
                if (element.anchorImageId === id && !element.locked) {
                    draft.elements[i] = remapElement(element as Element, from, corners, image.width, image.height, scale) as Draft<Element>;
                }
            });
            draft.drawings.forEach((stroke) => {
                if (stroke.anchorImageId === id) {
                    stroke.points = stroke.points.map((p) => map(p as LngLat)) as typeof stroke.points;
                }
            });
            draft.images.forEach((inset) => {
                if (inset.anchorImageId === id && inset.id !== id && !inset.locked) {
                    inset.corners = inset.corners.map((p) => map(p as LngLat)) as typeof inset.corners;
                }
            });
        }
    }, { key });
}

export type AlignTone = 'ok' | 'warn' | 'danger' | 'none';

/** Leave-one-out error up to which an alignment is good (about a phone's own GPS error), then usable. */
export const ALIGN_GOOD_M = 5;
export const ALIGN_USABLE_M = 15;
/** Pairs should span at least this share of the image (affine: area, similarity: diagonal). */
const MIN_HULL = 0.12;
const MIN_SPAN = 0.4;

export interface AlignmentQuality {
    /** Error to expect near the pairs; `null` while it cannot be measured (two pairs, no pairs, by hand). */
    rmsM: number | null;
    maxM: number | null;
    /** Distance of each pair from its place in the current position of the image, as drawn on the map. */
    residualsM: number[];
    tone: AlignTone;
    /** The pairs cover little of the image, so the rest of it can be off by much more. */
    narrow: boolean;
    /** Pairs needed before a single wrong one can be told from the others. */
    isolateFrom: number;
    /** Index of the one pair that spoils the fit, if it can be singled out. */
    suspect: number | null;
}

interface PairStudy {
    similarity: LeaveOneOut | null;
    affine: LeaveOneOut | null;
    best: 'similarity' | 'affine';
    suspect: number | null;
}

const studies = new WeakMap<ControlPoint[], PairStudy>();

/** Everything that depends on the pairs alone. Stored pairs are immutable, so it is worked out once. */
function studyPairs(points: ControlPoint[]): PairStudy {
    const known = studies.get(points);
    if (known) {
        return known;
    }
    const study: PairStudy = { similarity: leaveOneOut(points, 'similarity'), affine: leaveOneOut(points, 'affine'), best: 'similarity', suspect: null };
    try {
        const fit = bestFit(points);
        study.best = fit.method;
        if (fit.loo && fit.loo.rmsM > ALIGN_GOOD_M && points.length >= (fit.method === 'affine' ? 6 : 5)) {
            // A pair is to blame when leaving it out helps far more than leaving out any other.
            const without = points.map((_, i) => {
                try {
                    return bestFit(points.filter((__, k) => k !== i)).loo?.rmsM ?? Infinity;
                } catch {
                    return Infinity;
                }
            });
            const [first, second] = [...without].sort((a, b) => a - b);
            if (first < fit.loo.rmsM / 2 && first < second / 2) {
                study.suspect = without.indexOf(first);
            }
        }
    } catch {
        // Degenerate pairs: nothing to say about them.
    }
    studies.set(points, study);
    return study;
}

/**
 * How far an aligned image map can be trusted. Worked out from its pairs whenever they are present, so
 * plans saved with the older, too optimistic figure (the residual of the fit itself) are corrected too.
 */
export function alignmentQuality(image: Pick<ImageOverlay, 'corners' | 'width' | 'height' | 'controlPoints' | 'fit'>): AlignmentQuality {
    const points = image.controlPoints ?? [];
    const placed = Boolean(image.fit && image.fit.method !== 'manual');
    let residualsM: number[] = [];
    if (points.length > 0) {
        const georef = georefFromCorners(image.corners as Corners, image.width, image.height);
        residualsM = points.map((p) => distanceM(pixelToLngLat(georef, p.px), p.lngLat));
    }
    const quality: AlignmentQuality = { rmsM: null, maxM: null, residualsM, tone: 'none', narrow: false, isolateFrom: 5, suspect: null };
    if (!placed) {
        return quality;
    }
    if (points.length < 2) {
        quality.rmsM = image.fit?.rmsM ?? null;
        quality.maxM = image.fit?.maxM ?? null;
    } else {
        const study = studyPairs(points);
        const method = image.fit?.method === 'affine' || image.fit?.method === 'similarity' ? image.fit.method : study.best;
        const loo = study[method];
        quality.rmsM = loo?.rmsM ?? null;
        quality.maxM = loo?.maxM ?? null;
        quality.isolateFrom = method === 'affine' ? 6 : 5;
        quality.suspect = study.suspect;
        const span = Math.max(...points.map((p) => Math.max(...points.map((q) => Math.hypot(p.px[0] - q.px[0], p.px[1] - q.px[1])))));
        quality.narrow = method === 'affine'
            ? hullShare(points, image.width, image.height) < MIN_HULL
            : span < MIN_SPAN * Math.hypot(image.width, image.height);
    }
    if (quality.rmsM !== null) {
        quality.tone = quality.rmsM > ALIGN_USABLE_M ? 'danger' : quality.rmsM > ALIGN_GOOD_M || quality.narrow ? 'warn' : 'ok';
    }
    return quality;
}

/** Metres for an accuracy figure: one decimal below ten, whole metres above. */
export function formatError(meters: number): string {
    return meters < 9.95 ? meters.toFixed(1) : String(Math.round(meters));
}

/** Leave-one-out figures as stored with the plan (none for an exact fit). */
function storedError(loo: LeaveOneOut | null): { rmsM?: number; maxM?: number } {
    return loo ? { rmsM: Math.round(loo.rmsM * 10) / 10, maxM: Math.round(loo.maxM * 10) / 10 } : {};
}

/**
 * Fit from control points: similarity, or affine (corrects distortion) once it predicts left-out pairs
 * better, see `bestFit`. The stored accuracy is the leave-one-out error; two pairs fit exactly, so no
 * accuracy is claimed. Returns `null` for degenerate or implausible results.
 */
export function fitFromControlPoints(image: Pick<ImageOverlay, 'width' | 'height'>, points: ControlPoint[]): { corners: Corners; fit: NonNullable<ImageOverlay['fit']> } | null {
    if (points.length < 2) {
        return null;
    }
    try {
        const result = bestFit(points);
        // Map scans are between ~1 cm and ~1 km per pixel; anything else is a mistaken pair.
        if (!(result.metersPerPixel > 0.005 && result.metersPerPixel < 1000)) {
            return null;
        }
        const corners = cornersFromGeoref(result.georef, image.width, image.height);
        if (!validCorners(corners)) {
            return null;
        }
        return { corners, fit: { method: result.method, ...storedError(result.loo) } };
    } catch {
        return null;
    }
}

/**
 * Delete one pair and align again with the rest. When the rest no longer determines a sensible
 * placement, the image stays where it is and counts as placed by hand; the pair is gone either way.
 */
export function removeControlPoint(id: string, index: number, moveBound: boolean): boolean {
    const image = useProject.getState().project?.images.find((i) => i.id === id);
    if (!image?.controlPoints?.[index]) {
        return false;
    }
    const rest = image.controlPoints.filter((_, i) => i !== index);
    const result = fitFromControlPoints(image, rest);
    return setImagePlacement(id, result?.corners ?? image.corners as Corners, {
        controlPoints: rest.length > 0 ? rest : undefined,
        fit: result?.fit ?? { method: 'manual' },
    }, moveBound, `align-rm:${id}:${uid('cp')}`);
}

/** Similarity transform of the four corners: translate, or scale+rotate about the centre. */
export function transformCorners(corners: Corners, op: { kind: 'move'; d: LngLat } | { kind: 'corner'; index: number; to: LngLat }): Corners {
    if (op.kind === 'move') {
        return corners.map((c) => [c[0] + op.d[0], c[1] + op.d[1]]) as Corners;
    }
    const center: LngLat = [(corners[0][0] + corners[2][0]) / 2, (corners[0][1] + corners[2][1]) / 2];
    const projector = localProjector(center);
    const from = projector.toXY(corners[op.index]);
    const to = projector.toXY(op.to);
    const scale = Math.hypot(to[0], to[1]) / Math.max(1e-6, Math.hypot(from[0], from[1]));
    const rotation = Math.atan2(to[1], to[0]) - Math.atan2(from[1], from[0]);
    const cos = Math.cos(rotation) * scale;
    const sin = Math.sin(rotation) * scale;
    return corners.map((corner) => {
        const [x, y] = projector.toXY(corner);
        return projector.toLngLat([x * cos - y * sin, x * sin + y * cos]);
    }) as Corners;
}

export function removeImage(id: string) {
    const image = useProject.getState().project?.images.find((i) => i.id === id);
    if (!image || image.locked || !canEdit()) {
        return;
    }
    mutate(t('common.delete'), (draft) => {
        draft.images = draft.images.filter((image) => image.id !== id);
        for (const item of [...draft.elements, ...draft.drawings, ...draft.images]) {
            if (item.anchorImageId === id) {
                delete item.anchorImageId;
            }
        }
    });
    if (useUi.getState().imageEditId === id) {
        useUi.getState().set({ imageEditId: null });
    }
}

/** Objects, ink and inset images that move with this image map. */
export function boundCount(project: Project, imageId: string): number {
    const bound = (item: { anchorImageId?: string }) => item.anchorImageId === imageId;
    return project.elements.filter(bound).length + project.drawings.filter(bound).length + project.images.filter(bound).length;
}

export { translateElement };
