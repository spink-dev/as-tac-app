import type { SelectBox } from '../core/store/ui';
import type { Element, LngLat, Project, Stroke } from '../core/model/schema';
import { isLocked, vertices } from '../core/model/geometry';
import { isElementVisible, zoneRing, type RenderContext } from './planFeatures';

type XY = { x: number; y: number };

const PLAN_VIEW: RenderContext = { mode: 'plan', phaseId: null, streamer: 'off', selection: new Set(), bearingUnit: 'deg', briefingInk: [], streamerInk: [] };

/** What "select all" and the selection box may take: visible and not locked, so nothing unseen is deleted. */
export function selectable(project: Project): { elements: Element[]; strokes: Stroke[] } {
    const locked = new Set(project.layers.filter((layer) => layer.locked).map((layer) => layer.id));
    const hidden = new Set(project.layers.filter((layer) => !layer.visible).map((layer) => layer.id));
    const first = project.layers[0]?.id;
    return {
        elements: project.elements.filter((element) => !isLocked(element, locked, first) && isElementVisible(element, project, PLAN_VIEW)),
        strokes: project.drawings.filter((stroke) => {
            const layer = stroke.layerId ?? first ?? '';
            return !stroke.briefingOnly && !locked.has(layer) && !hidden.has(layer);
        }),
    };
}

/** Whether a drawn line passes through the rectangle (Liang-Barsky per segment). */
export function pathTouchesBox(points: XY[], x0: number, y0: number, x1: number, y1: number): boolean {
    const inside = (p: XY) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1;
    if (points.some(inside)) {
        return true;
    }
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const dx = points[i].x - a.x;
        const dy = points[i].y - a.y;
        let from = 0;
        let to = 1;
        for (const [p, q] of [[-dx, a.x - x0], [dx, x1 - a.x], [-dy, a.y - y0], [dy, y1 - a.y]]) {
            if (p === 0) {
                if (q < 0) {
                    from = 2;
                }
            } else if (p < 0) {
                from = Math.max(from, q / p);
            } else {
                to = Math.min(to, q / p);
            }
        }
        if (from <= to) {
            return true;
        }
    }
    return false;
}

/** Ids touched by the box. A box drawn inside a large zone does not take the zone, only its outline counts. */
export function idsInBox(project: Project, box: SelectBox, toScreen: (p: LngLat) => XY): string[] {
    const x0 = Math.min(box.x0, box.x1);
    const x1 = Math.max(box.x0, box.x1);
    const y0 = Math.min(box.y0, box.y1);
    const y1 = Math.max(box.y0, box.y1);
    const touches = (points: LngLat[]) => pathTouchesBox(points.map(toScreen), x0, y0, x1, y1);
    const { elements, strokes } = selectable(project);
    return [
        ...elements.filter((element) => touches(element.kind === 'marker' || element.kind === 'text' ? [element.pos] : element.kind === 'zone' ? zoneRing(element) : vertices(element))),
        ...strokes.filter((stroke) => touches(stroke.points)),
    ].map((item) => item.id);
}

export function visibleElements(project: Project): Element[] {
    return project.elements.filter((element) => isElementVisible(element, project, PLAN_VIEW));
}
