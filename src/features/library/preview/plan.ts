import type { LngLat, MarkerType, Project } from '../../../core/model/schema';
import { boundsOf, type Bounds } from '../../../core/geo/geo';
import { elementColor, isElementVisible, teamMap, ZONE_PATTERN, zoneRing, type RenderContext } from '../../../map/planFeatures';

export const PLAN_SKETCH_VERSION = 1;

/** What a preview shows of a plan. Kept outside the plan record, on this device only. */
export interface PlanSketch {
    v: number;
    zones: { ring: LngLat[]; color: string; fill: number; hatch: boolean; dash: boolean }[];
    lines: { points: LngLat[]; color: string; width: number; dash: boolean; arrow: boolean }[];
    marks: { pos: LngLat; color: string; type: MarkerType }[];
    ink: { points: LngLat[]; color: string; width: number; opacity: number }[];
    images: { hash: string; corners: [LngLat, LngLat, LngLat, LngLat]; opacity: number }[];
    /** Everything drawn above; `null` for an empty plan. */
    bounds: Bounds | null;
}

/** More than this can't be told apart in a preview, and a huge plan must not slow the start screen. */
const MAX_ITEMS = 500;
const MAX_POINTS = 160;

const CONTEXT: RenderContext = { mode: 'plan', phaseId: null, streamer: 'off', selection: new Set(), bearingUnit: 'deg', briefingInk: [], streamerInk: [] };

function thin(points: LngLat[]): LngLat[] {
    if (points.length <= MAX_POINTS) {
        return points;
    }
    const step = (points.length - 1) / (MAX_POINTS - 1);
    return Array.from({ length: MAX_POINTS }, (_, i) => points[Math.round(i * step)]);
}

export function makePlanSketch(project: Project): PlanSketch {
    const teams = teamMap(project);
    const sketch: PlanSketch = { v: PLAN_SKETCH_VERSION, zones: [], lines: [], marks: [], ink: [], images: [], bounds: null };
    const extent: LngLat[] = [];
    for (const element of project.elements) {
        if (!isElementVisible(element, project, CONTEXT)) {
            continue;
        }
        const color = elementColor(element, teams);
        if (element.kind === 'zone' && sketch.zones.length < MAX_ITEMS) {
            const pattern = element.pattern ?? ZONE_PATTERN[element.category];
            const ring = thin(zoneRing(element));
            sketch.zones.push({ ring, color, fill: pattern === 'none' ? 0 : element.fillOpacity, hatch: pattern === 'hatch' || pattern === 'cross', dash: element.category === 'nogo' });
            extent.push(...ring);
        } else if (element.kind === 'route' && sketch.lines.length < MAX_ITEMS) {
            const points = thin(element.points);
            sketch.lines.push({ points, color, width: element.width ?? 3, dash: element.style === 'alternative' || element.style === 'boundary', arrow: element.arrow });
            extent.push(...points);
        } else if (element.kind === 'bearing' && sketch.lines.length < MAX_ITEMS) {
            sketch.lines.push({ points: [element.start, element.end], color, width: 2, dash: true, arrow: true });
            extent.push(element.start, element.end);
        } else if (element.kind === 'marker' && sketch.marks.length < MAX_ITEMS) {
            sketch.marks.push({ pos: element.pos, color, type: element.type });
            extent.push(element.pos);
        }
    }
    for (const stroke of project.drawings) {
        const layer = project.layers.find((candidate) => candidate.id === stroke.layerId);
        if (stroke.briefingOnly || (layer && !layer.visible) || sketch.ink.length >= MAX_ITEMS) {
            continue;
        }
        const points = thin(stroke.points);
        sketch.ink.push({ points, color: stroke.color, width: stroke.width, opacity: stroke.opacity });
        extent.push(...points);
    }
    for (const image of project.images) {
        if (image.visible && sketch.images.length < 3) {
            sketch.images.push({ hash: image.asset, corners: image.corners, opacity: image.opacity });
            extent.push(...image.corners);
        }
    }
    sketch.bounds = extent.length ? boundsOf(extent) : null;
    return sketch;
}
