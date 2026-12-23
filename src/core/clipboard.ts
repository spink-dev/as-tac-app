import type { Element, LngLat, Project, Stroke, Team } from './model/schema';
import { uid } from './model/factory';
import { vertices } from './model/geometry';

/** Copied plan objects. Kept in memory, so they can be pasted into another plan on this device. */
export interface Clip {
    projectId: string;
    elements: Element[];
    strokes: Stroke[];
    teams: Team[];
}

let clip: Clip | null = null;

export function clipboard(): Clip | null {
    return clip;
}

export function setClipboard(next: Clip | null) {
    clip = next;
}

export function makeClip(project: Project, ids: ReadonlySet<string>): Clip | null {
    const elements = project.elements.filter((element) => ids.has(element.id));
    const strokes = project.drawings.filter((stroke) => ids.has(stroke.id));
    if (elements.length + strokes.length === 0) {
        return null;
    }
    const used = new Set(elements.map((element) => element.teamId));
    return structuredClone({ projectId: project.id, elements, strokes, teams: project.teams.filter((team) => used.has(team.id)) });
}

function pointsOf(element: Element): LngLat[] {
    if (element.kind === 'marker' || element.kind === 'text') {
        return [element.pos];
    }
    return element.kind === 'zone' && element.shape.type === 'circle' ? [element.shape.center] : vertices(element);
}

/** Middle of everything copied; it lands on the paste position. */
export function clipCenter(source: Clip): LngLat {
    const points = [...source.elements.flatMap(pointsOf), ...source.strokes.flatMap((stroke) => stroke.points)];
    const lng = points.map((p) => p[0]);
    const lat = points.map((p) => p[1]);
    const middle = (values: number[]) => values.reduce((sum, value) => [Math.min(sum[0], value), Math.max(sum[1], value)], [Infinity, -Infinity]).reduce((a, b) => a + b) / 2;
    return [middle(lng), middle(lat)];
}

/**
 * Copies of the clip around `target`, ready for `project`. A team is kept when the plan has it, else
 * the one with the same name; layers and phases the plan does not have are dropped.
 */
export function placeClip(source: Clip, project: Project, target: LngLat, fallbackLayer: string): { elements: Element[]; strokes: Stroke[] } {
    const center = clipCenter(source);
    // One degree of longitude is shorter further north: keep the size in metres, not in degrees.
    const squeeze = Math.cos((center[1] * Math.PI) / 180) / Math.cos((target[1] * Math.PI) / 180);
    const at = (p: LngLat): LngLat => [target[0] + (p[0] - center[0]) * squeeze, target[1] + (p[1] - center[1])];
    const usable = new Set(project.layers.filter((layer) => !layer.locked && layer.visible).map((layer) => layer.id));
    const phases = new Set(project.phases.map((phase) => phase.id));
    const sameProject = source.projectId === project.id;
    const common = (item: { layerId?: string; phaseIds?: string[] }) => {
        // Within one plan the phases stay as they are, including "in no phase".
        const kept = sameProject ? item.phaseIds : item.phaseIds?.filter((id) => phases.has(id));
        return { layerId: item.layerId && usable.has(item.layerId) ? item.layerId : fallbackLayer, phaseIds: kept?.length ? kept : undefined };
    };
    const teamFor = (id: string | undefined) => {
        if (!id || project.teams.some((team) => team.id === id)) {
            return id;
        }
        const name = source.teams.find((team) => team.id === id)?.name;
        return project.teams.find((team) => team.name === name)?.id;
    };
    const elements = source.elements.map((element): Element => {
        const base = { id: uid('el'), locked: undefined, sourceId: undefined, teamId: teamFor(element.teamId), ...common(element) };
        switch (element.kind) {
            case 'marker':
            case 'text':
                return { ...element, ...base, pos: at(element.pos) };
            case 'route':
                return { ...element, ...base, points: element.points.map(at) };
            case 'bearing':
                return { ...element, ...base, start: at(element.start), end: at(element.end) };
            case 'zone':
                return {
                    ...element, ...base, labelPos: element.labelPos ? at(element.labelPos) : undefined,
                    shape: element.shape.type === 'circle' ? { ...element.shape, center: at(element.shape.center) } : { ...element.shape, points: element.shape.points.map(at) },
                };
        }
    });
    const strokes = source.strokes.map((stroke): Stroke => ({ ...stroke, ...common(stroke), id: uid('ink'), anchorImageId: undefined, points: stroke.points.map(at) }));
    return { elements: elements.map(clean), strokes: strokes.map(clean) };
}

/** Without keys that are only `undefined`: the stored plan never carries them. */
function clean<T extends object>(value: T): T {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
