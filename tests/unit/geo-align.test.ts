import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bestFit, hullShare, leaveOneOut, placeImage, georefFromCorners, pixelToLngLat, type Corners } from '../../src/core/geo/affine';
import { localProjector } from '../../src/core/geo/geo';
import { alignmentQuality, fitFromControlPoints, formatError, removeControlPoint, setImagePlacement } from '../../src/core/images';
import { KNOWN_IMAGES } from '../../src/core/templates/knownImages';
import { createProject } from '../../src/core/model/factory';
import { setDropClashSink, type DropClash } from '../../src/core/live/drop';
import { mutate, useProject } from '../../src/core/store/project';
import { useUi } from '../../src/core/store/ui';
import type { ControlPoint, ImageOverlay } from '../../src/core/model/schema';

const W = 2000;
const H = 1400;
const PLACED = placeImage([11.82, 52.38], W, H, 1, 10);
const TRUTH = georefFromCorners(PLACED, W, H);

/** A pair at an image pixel whose map end is off by some metres. */
function pair(px: [number, number], east = 0, north = 0): ControlPoint {
    return { px, lngLat: localProjector(pixelToLngLat(TRUTH, px)).toLngLat([east, north]) };
}

function image(controlPoints?: ControlPoint[]): ImageOverlay {
    const base = { id: 'img-1', name: 'Karte', asset: 'a'.repeat(64), mime: 'image/png' as const, width: W, height: H, corners: PLACED as Corners, opacity: 0.8, visible: true };
    const fit = controlPoints && fitFromControlPoints(base, controlPoints);
    return { ...base, controlPoints, corners: fit?.corners ?? base.corners, fit: fit?.fit ?? { method: 'manual' } };
}

const SPREAD: [number, number][] = [[100, 100], [1900, 150], [1850, 1300], [150, 1250], [1000, 700], [600, 300]];

describe('leave-one-out error', () => {
    /**
     * Both event maps, computed in a separate script: UTM metres from the Krüger series, Cramer's rule
     * for the affine fit, closed-form similarity. [affine rms, max, similarity rms, max]
     */
    const REFERENCE: Record<string, [number, number, number, number]> = {
        'mahlwinkel-dark-emergency-2026': [3.464, 6.749, 3.25, 6.499],
        'mahlwinkel-mission-24-2026': [7.997, 11.42, 8.422, 14.557],
    };

    it('agrees with the separate computation for the two event maps', () => {
        for (const entry of Object.values(KNOWN_IMAGES)) {
            const affine = leaveOneOut(entry.controlPoints, 'affine');
            const similarity = leaveOneOut(entry.controlPoints, 'similarity');
            [affine?.rmsM, affine?.maxM, similarity?.rmsM, similarity?.maxM].forEach((value, i) => {
                expect(Math.abs((value ?? NaN) - REFERENCE[entry.id][i])).toBeLessThan(0.06);
            });
        }
    });

    it('states the accuracy of the event maps as the chosen fit gives it', () => {
        for (const entry of Object.values(KNOWN_IMAGES)) {
            const fit = bestFit(entry.controlPoints);
            const [affine, , similarity] = REFERENCE[entry.id];
            expect(fit.method).toBe(affine < similarity ? 'affine' : 'similarity');
            expect(Math.abs((fit.loo?.rmsM ?? NaN) - entry.rmsM)).toBeLessThan(0.1);
            expect(Math.abs((fit.loo?.maxM ?? NaN) - entry.maxM)).toBeLessThan(0.1);
        }
    });

    it('needs three pairs, four for affine', () => {
        const three = SPREAD.slice(0, 3).map((px) => pair(px));
        expect(leaveOneOut(three.slice(0, 2), 'similarity')).toBeNull();
        expect(leaveOneOut(three, 'similarity')?.rmsM).toBeLessThan(0.15);
        expect(leaveOneOut(three, 'affine')).toBeNull();
    });

    it('has no affine answer when the others lie on a line', () => {
        const line = ([[100, 100], [500, 500], [900, 900], [100, 1300]] as [number, number][]).map((px) => pair(px));
        expect(leaveOneOut(line, 'affine')).toBeNull();
        expect(bestFit(line).method).toBe('similarity');
    });

    it('is larger than the residual of an affine fit through four noisy pairs', () => {
        const noisy = [pair(SPREAD[0], 4, 1), pair(SPREAD[1], -3, 2), pair(SPREAD[2], 2, -4), pair(SPREAD[3], 1, 3)];
        const loo = leaveOneOut(noisy, 'affine');
        expect(loo?.rmsM).toBeGreaterThan(5);
    });

    it('takes affine for a scan stretched in one direction', () => {
        const stretched = SPREAD.map((px) => pair(px, (px[0] - 1000) * 0.05, 0));
        const fit = bestFit(stretched);
        expect(fit.method).toBe('affine');
        expect(fit.loo?.rmsM).toBeLessThan(0.5);
    });
});

describe('alignment quality', () => {
    it('claims nothing for two pairs or a placement by hand', () => {
        const two = alignmentQuality(image([pair(SPREAD[0]), pair(SPREAD[2])]));
        expect(two).toMatchObject({ rmsM: null, maxM: null, tone: 'none', narrow: false });
        expect(two.residualsM).toHaveLength(2);
        expect(alignmentQuality(image())).toMatchObject({ rmsM: null, tone: 'none', residualsM: [] });
    });

    it('rates by thresholds', () => {
        const at = (m: number) => alignmentQuality(image(SPREAD.map((px, i) => pair(px, i % 2 ? m : -m, i % 3 ? m : -m)))).tone;
        expect(at(0.5)).toBe('ok');
        expect(at(4)).toBe('warn');
        expect(at(30)).toBe('danger');
    });

    it('recomputes the figure of plans saved with the residual of the fit', () => {
        const entry = KNOWN_IMAGES['2db912ffcf3ee653decee45d76ea1ab10122d3acdd94f4de2a3868b79c1f216f'];
        const old: ImageOverlay = { ...image(), width: entry.width, height: entry.height, controlPoints: entry.controlPoints, fit: { method: 'known', rmsM: 4.8, maxM: 6 } };
        expect(alignmentQuality(old).rmsM).toBeCloseTo(8, 0);
        expect(alignmentQuality(old).tone).toBe('warn');
    });

    it('warns when the pairs sit in one corner', () => {
        const cluster = ([[100, 100], [300, 120], [280, 300], [110, 290]] as [number, number][]).map((px) => pair(px));
        const quality = alignmentQuality(image(cluster));
        expect(quality.narrow).toBe(true);
        expect(quality.tone).toBe('warn');
        expect(hullShare(cluster, W, H)).toBeCloseTo((((200 + 170) / 2) * 180) / (W * H), 2);
        expect(alignmentQuality(image(SPREAD.map((px) => pair(px)))).narrow).toBe(false);
    });

    it('singles out one bad pair among six, and none among four', () => {
        const bad = SPREAD.map((px, i) => pair(px, i === 4 ? 80 : 0, 0));
        expect(alignmentQuality(image(bad)).suspect).toBe(4);
        const few = alignmentQuality(image(bad.slice(1, 5)));
        expect(few.suspect).toBeNull();
        expect(few.isolateFrom).toBeGreaterThanOrEqual(5);
        expect(few.tone).toBe('danger');
    });

    it('prints metres', () => {
        expect([0.04, 3.46, 9.96, 28.4].map(formatError)).toEqual(['0.0', '3.5', '10', '28']);
    });
});

describe('deleting a pair', () => {
    beforeEach(() => {
        useUi.getState().set({ mode: 'plan', streamer: 'off' });
    });
    const load = (points: ControlPoint[]) => {
        useProject.getState().load({ ...createProject({ name: 'Test', areaId: null }), images: [image(points)] });
    };
    const current = () => useProject.getState().project?.images[0] as ImageOverlay;

    it('aligns again with the rest', () => {
        load(SPREAD.map((px, i) => pair(px, i === 4 ? 80 : 0, 0)));
        expect(removeControlPoint('img-1', 4, false)).toBe(true);
        expect(current().controlPoints).toHaveLength(5);
        expect(current().fit?.rmsM).toBeLessThan(0.2);
        useProject.getState().undo();
        expect(current().controlPoints).toHaveLength(6);
    });

    it('keeps the position when the rest cannot place the image', () => {
        load([pair(SPREAD[0]), pair(SPREAD[2])]);
        const before = current().corners;
        removeControlPoint('img-1', 0, false);
        expect(current().controlPoints).toHaveLength(1);
        expect(current().corners).toEqual(before);
        expect(current().fit).toEqual({ method: 'manual' });
        removeControlPoint('img-1', 0, false);
        expect(current().controlPoints).toBeUndefined();
        expect(removeControlPoint('img-1', 0, false)).toBe(false);
    });
});

describe('placing an image while a live partner changes it', () => {
    const moved = placeImage([11.83, 52.38], W, H, 1, 10);
    const theirs = placeImage([11.81, 52.385], W, H, 1, 0);
    let listed: DropClash[] = [];
    const current = () => useProject.getState().project?.images[0] as ImageOverlay;
    const marker = () => useProject.getState().project?.elements[0] as { pos: [number, number] };
    const partner = (patch: Partial<ImageOverlay>) => mutate('Partner', (draft) => void Object.assign(draft.images[0], patch), { remote: true });

    beforeEach(() => {
        listed = [];
        setDropClashSink((clashes) => void listed.push(...clashes));
        const project = createProject({ name: 'Live', areaId: null });
        const bound = { id: 'm1', kind: 'marker', type: 'unit', pos: [11.82, 52.38], anchorImageId: 'img-1' };
        useProject.getState().load({ ...project, images: [image(SPREAD.map((px) => pair(px)))], elements: [bound] as never });
    });
    afterEach(() => setDropClashSink(null));

    it.each([
        ['moving', { controlPoints: undefined, fit: { method: 'manual' } }],
        ['aligning', { controlPoints: [pair([10, 10]), pair([900, 900])], fit: { method: 'similarity' } }],
    ] as [string, Partial<ImageOverlay>][])('keeps their placement and lists mine after %s', (_, patch) => {
        const start = current();
        partner({ corners: theirs, controlPoints: undefined, fit: { method: 'manual' } });
        setImagePlacement('img-1', moved, patch, true, 'k', start);
        expect(current().corners).toEqual(theirs);
        expect(marker().pos).toEqual([11.82, 52.38]);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ collection: 'images', entityId: 'img-1', mine: { corners: moved } });
    });

    it('takes both when they changed something else, bound objects included, in one undo step', () => {
        const start = current();
        partner({ opacity: 0.3, name: 'Neu' });
        expect(setImagePlacement('img-1', moved, { controlPoints: undefined, fit: { method: 'manual' } }, true, 'k', start)).toBe(true);
        expect(current()).toMatchObject({ corners: moved, opacity: 0.3, name: 'Neu' });
        expect(marker().pos[0]).toBeCloseTo(11.83, 4);
        expect(listed).toEqual([]);
        useProject.getState().undo();
        expect(current().corners).toEqual(start.corners);
        expect(current().opacity).toBe(0.3);
        expect(marker().pos).toEqual([11.82, 52.38]);
    });
});
