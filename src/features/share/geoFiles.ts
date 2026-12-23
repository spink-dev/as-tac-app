import { LIMITS, MAX, type Element, type LngLat } from '../../core/model/schema';
import { uid } from '../../core/model/factory';
import { boundsOf, type Bounds } from '../../core/geo/geo';
import { simplify } from '../library/preview/sketch';

/**
 * GPX and KML from watches, hiking apps and Google Earth. The files are not trusted: size limit,
 * no DTD or entities, only numbers and plain text are taken over, and every count is capped.
 *
 * Lines become routes: a recorded one as «gelaufen» (style `actual`), a planned one as `planned`.
 * Unlike a plan's own GPS tracks, routes show in every view and can be edited.
 */
export const MAX_GEO_BYTES = 20 * 1024 * 1024;
const MAX_LINE_POINTS = 2000;
const MAX_LINES = 300;
const MAX_POINTS = 3000;

/** What a file contains, before limits and checks. */
export interface GeoContent {
    points: { name: string; note: string; pos: LngLat }[];
    lines: { name: string; recorded: boolean; points: LngLat[] }[];
    areas: { name: string; points: LngLat[] }[];
}

export interface GeoImport {
    elements: Element[];
    bounds: Bounds;
    points: number;
    lines: number;
    areas: number;
    skipped: number;
}

/** GPX or KML by content; the extension may be anything. */
export async function isGeoFile(file: Blob): Promise<boolean> {
    return /<(\w+:)?(gpx|kml)[\s>]/i.test(await file.slice(0, 4096).text());
}

const validPos = (p: LngLat) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 85;

/** Control characters out, whitespace collapsed, cut to length. */
function clean(text: string, max: number): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Fewer points where they change nothing visible (about 1 m); then more roughly until they fit. */
function reduce(points: LngLat[]): LngLat[] {
    const lat = points[0][1];
    const kx = 111320 * Math.cos((lat * Math.PI) / 180);
    const flat = points.map((p): [number, number] => [(p[0] - points[0][0]) * kx, (p[1] - lat) * 111320]);
    let tolerance = 1;
    let kept = simplify(flat, tolerance);
    while (kept.length > MAX_LINE_POINTS) {
        tolerance *= 2;
        kept = simplify(kept, tolerance);
    }
    return kept.map((p) => [points[0][0] + p[0] / kx, lat + p[1] / 111320]);
}

function withoutRepeats(points: LngLat[]): LngLat[] {
    return points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
}

export function toElements(content: GeoContent, room: number = LIMITS.elements): GeoImport {
    const elements: Element[] = [];
    let skipped = 0;
    const count = { points: 0, lines: 0, areas: 0 };
    const add = (kind: keyof typeof count, limit: number, element: () => Element | null) => {
        const made = count[kind] < limit && elements.length < room ? element() : null;
        if (made) {
            elements.push(made);
            count[kind]++;
        } else {
            skipped++;
        }
    };
    for (const line of content.lines) {
        add('lines', MAX_LINES, () => {
            const points = withoutRepeats(line.points.filter(validPos));
            return points.length < 2 ? null : { kind: 'route', id: uid('r'), label: clean(line.name, MAX.shortText) || undefined, points: reduce(points), style: line.recorded ? 'actual' : 'planned', arrow: false };
        });
    }
    for (const area of content.areas) {
        add('areas', MAX_LINES, () => {
            const points = withoutRepeats(area.points.filter(validPos));
            const last = points[points.length - 1];
            const ring = points.length > 1 && last[0] === points[0][0] && last[1] === points[0][1] ? points.slice(0, -1) : points;
            const reduced = ring.length < 3 ? ring : reduce([...ring, ring[0]]).slice(0, -1);
            return reduced.length < 3 ? null : { kind: 'zone', id: uid('z'), label: clean(area.name, MAX.shortText) || undefined, shape: { type: 'polygon', points: reduced }, category: 'custom', fillOpacity: 0.15 };
        });
    }
    for (const point of content.points) {
        add('points', MAX_POINTS, () => (validPos(point.pos)
            ? { kind: 'marker', id: uid('m'), label: clean(point.name, MAX.shortText) || undefined, notes: clean(point.note, 500) || undefined, pos: point.pos, type: 'custom' }
            : null));
    }
    if (elements.length === 0) {
        throw new Error('geo-empty');
    }
    const all = elements.flatMap((element): LngLat[] => (element.kind === 'marker' ? [element.pos] : element.kind === 'route' ? element.points : element.kind === 'zone' && element.shape.type === 'polygon' ? element.shape.points : []));
    return { elements, bounds: boundsOf(all), ...count, skipped };
}

const children = (parent: Element_, name: string) => Array.from(parent.getElementsByTagNameNS('*', name));
type Element_ = globalThis.Element;
const own = (parent: Element_, name: string) => Array.from(parent.children).find((child) => child.localName === name)?.textContent ?? '';

function readGpx(root: Element_): GeoContent {
    const pos = (node: Element_): LngLat => [Number(node.getAttribute('lon') ?? NaN), Number(node.getAttribute('lat') ?? NaN)];
    return {
        points: children(root, 'wpt').map((node) => ({ name: own(node, 'name'), note: own(node, 'desc') || own(node, 'cmt'), pos: pos(node) })),
        lines: [
            // A track pauses between its segments: one line each, never joined across the gap.
            ...children(root, 'trk').flatMap((track) => children(track, 'trkseg').map((segment) => ({ name: own(track, 'name'), recorded: true, points: children(segment, 'trkpt').map(pos) }))),
            ...children(root, 'rte').map((route) => ({ name: own(route, 'name'), recorded: false, points: children(route, 'rtept').map(pos) })),
        ],
        areas: [],
    };
}

function readKml(root: Element_): GeoContent {
    const content: GeoContent = { points: [], lines: [], areas: [] };
    const tuple = (text: string, separator: RegExp): LngLat => {
        const [lng, lat] = text.trim().split(separator).map(Number);
        return [lng, lat ?? NaN];
    };
    const list = (node: Element_) => (children(node, 'coordinates')[0]?.textContent ?? '').trim().split(/\s+/).filter(Boolean).map((part) => tuple(part, /,/));
    for (const place of children(root, 'Placemark')) {
        const name = own(place, 'name');
        for (const point of children(place, 'Point')) {
            content.points.push({ name, note: own(place, 'description'), pos: list(point)[0] ?? [NaN, NaN] });
        }
        for (const line of children(place, 'LineString')) {
            content.lines.push({ name, recorded: false, points: list(line) });
        }
        for (const track of children(place, 'Track')) {
            content.lines.push({ name, recorded: true, points: children(track, 'coord').map((node) => tuple(node.textContent ?? '', /\s+/)) });
        }
        for (const polygon of children(place, 'Polygon')) {
            const outer = children(polygon, 'outerBoundaryIs')[0];
            if (outer) {
                content.areas.push({ name, points: list(outer) });
            }
        }
    }
    return content;
}

export async function readGeoFile(file: Blob): Promise<GeoImport> {
    if (file.size > MAX_GEO_BYTES) {
        throw new Error('geo-too-large');
    }
    const text = await file.text();
    // Neither format needs a DTD; entities could blow a small file up to gigabytes.
    if (/<!(DOCTYPE|ENTITY)/i.test(text)) {
        throw new Error('geo-invalid');
    }
    const root = new DOMParser().parseFromString(text, 'application/xml').documentElement;
    if (root.localName === 'gpx') {
        return toElements(readGpx(root));
    }
    if (root.localName === 'kml') {
        return toElements(readKml(root));
    }
    throw new Error('geo-invalid');
}
