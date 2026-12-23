import type { LngLat, MarkerType } from '../../../core/model/schema';
import type { Bounds } from '../../../core/geo/geo';
import type { Palette } from '../../../map/palette';
import type { PlanSketch } from './plan';
import { decodePaths, FILLS, LINES, type FillKind, type LineKind, type Sketch } from './sketch';

/**
 * The one place where a preview is drawn: base map, optional relief, image maps, plan. Colours
 * come from the map palettes, so a preview looks like the plan it opens.
 */

/** Metres per degree of latitude. */
const M_PER_DEG = 111320;

export interface Frame {
    /** Screen pixels per metre. */
    scale: number;
    center: LngLat;
}

/** Room around the plan, and the least ground a preview shows (one marker is not a map). */
const PADDING = 0.1;
const MIN_EXTENT_M = 900;

const cosLat = (lat: number) => Math.cos((lat * Math.PI) / 180);

function sizeM(bounds: Bounds): { w: number; h: number } {
    return { w: (bounds[2] - bounds[0]) * M_PER_DEG * cosLat((bounds[1] + bounds[3]) / 2), h: (bounds[3] - bounds[1]) * M_PER_DEG };
}

const overlaps = (a: Bounds, b: Bounds) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/**
 * What to show: the plan's contents where there are any, else the area. The map fills the picture;
 * the edge of the area only comes into view when the plan would not fit otherwise — never on a
 * small card, where a full picture is easier to recognise than a complete one.
 */
export function frameFor(content: Bounds | null, area: Bounds | null, width: number, height: number, small = false): Frame | null {
    const sheet = area && (!content || overlaps(content, area)) ? area : null;
    const target = content ?? sheet;
    if (!target || width <= 0 || height <= 0) {
        return null;
    }
    const center: LngLat = [(target[0] + target[2]) / 2, (target[1] + target[3]) / 2];
    const size = sizeM(target);
    const fit = Math.min(width / Math.max(MIN_EXTENT_M, size.w * (1 + 2 * PADDING)), height / Math.max(MIN_EXTENT_M, size.h * (1 + 2 * PADDING)));
    if (!sheet) {
        return { scale: fit, center };
    }
    const room = sizeM(sheet);
    const cover = Math.max(width / room.w, height / room.h);
    const scale = content ? Math.max(fit, small ? cover : cover * 0.7) : cover;
    // Keep the picture on the sheet: along each axis where the sheet is large enough, else centred.
    const place = (value: number, low: number, high: number, half: number) => (high - low >= 2 * half ? Math.min(high - half, Math.max(low + half, value)) : (low + high) / 2);
    const halfLat = height / 2 / scale / M_PER_DEG;
    const halfLng = width / 2 / scale / (M_PER_DEG * cosLat(center[1]));
    return { scale, center: [place(center[0], sheet[0], sheet[2], halfLng), place(center[1], sheet[1], sheet[3], halfLat)] };
}

export function projector(frame: Frame, width: number, height: number): (p: LngLat) => [number, number] {
    const kx = frame.scale * M_PER_DEG * cosLat(frame.center[1]);
    const ky = frame.scale * M_PER_DEG;
    return (p) => [width / 2 + (p[0] - frame.center[0]) * kx, height / 2 - (p[1] - frame.center[1]) * ky];
}

type Paths = { fills: Map<string, Path2D>; lines: Map<string, Path2D>; power: [number, number][] };
const decoded = new WeakMap<Sketch, Paths>();

function pathOf(text: string | undefined, close: boolean): Path2D | null {
    const paths = decodePaths(text);
    if (!paths.length) {
        return null;
    }
    const out = new Path2D();
    for (const points of paths) {
        points.forEach(([x, y], i) => (i ? out.lineTo(x, y) : out.moveTo(x, y)));
        if (close) {
            out.closePath();
        }
    }
    return out;
}

function pathsOf(sketch: Sketch): Paths {
    const known = decoded.get(sketch);
    if (known) {
        return known;
    }
    const collect = <K extends string>(kinds: readonly K[], source: Partial<Record<K, string>>, close: boolean) => {
        const map = new Map<string, Path2D>();
        for (const kind of kinds) {
            const path = pathOf(source[kind], close);
            if (path) {
                map.set(kind, path);
            }
        }
        return map;
    };
    const paths = { fills: collect(FILLS, sketch.fills, true), lines: collect(LINES, sketch.lines, false), power: decodePaths(sketch.power)[0] ?? [] };
    decoded.set(sketch, paths);
    return paths;
}

/** Line widths in metres on the ground, with a least width in pixels. */
const LINE_STYLE: Record<LineKind, { m: number; min: number; dash?: number[] }> = {
    waterLine: { m: 4, min: 0.7 },
    rail: { m: 5, min: 0.8, dash: [4, 2.4] },
    path: { m: 2, min: 0.6, dash: [2, 2] },
    track: { m: 4, min: 0.7, dash: [4, 1.8] },
    road: { m: 8, min: 0.9 },
    major: { m: 11, min: 1.4 },
};

/** Relief under the plan (for areas with terrain data): a grey picture, multiplied into the map. */
export interface Relief {
    image: CanvasImageSource;
    bounds: Bounds;
    opacity: number;
}

export interface DrawInput {
    width: number;
    height: number;
    ratio: number;
    palette: Palette;
    frame: Frame | null;
    sketch: Sketch | null;
    plan: PlanSketch | null;
    images: ReadonlyMap<string, CanvasImageSource & { width: number; height: number }>;
    relief?: Relief | null;
    /** Size of plan symbols and lines: 1 on the large preview, smaller on cards. */
    size: number;
    places: boolean;
    font: string;
}

function drawSketch(ctx: CanvasRenderingContext2D, input: DrawInput, sketch: Sketch, frame: Frame) {
    const { palette, ratio, width, height } = input;
    const at = projector(frame, width, height);
    const [x0, y0] = at([sketch.bounds[0], sketch.bounds[3]]);
    const [x1, y1] = at([sketch.bounds[2], sketch.bounds[1]]);
    const kx = (x1 - x0) / sketch.w;
    const ky = (y1 - y0) / sketch.h;
    const { fills, lines, power } = pathsOf(sketch);
    ctx.save();
    ctx.setTransform(ratio * kx, 0, 0, ratio * ky, ratio * x0, ratio * y0);
    for (const [kind, path] of fills) {
        ctx.fillStyle = palette[kind as FillKind];
        ctx.fill(path);
        if (kind === 'building') {
            ctx.strokeStyle = palette.buildingLine;
            ctx.lineWidth = 0.4 / kx;
            ctx.stroke(path);
        }
    }
    ctx.restore();
    if (input.relief) {
        const [rx0, ry0] = at([input.relief.bounds[0], input.relief.bounds[3]]);
        const [rx1, ry1] = at([input.relief.bounds[2], input.relief.bounds[1]]);
        ctx.save();
        ctx.globalCompositeOperation = 'multiply';
        ctx.globalAlpha = input.relief.opacity;
        ctx.drawImage(input.relief.image, rx0, ry0, rx1 - rx0, ry1 - ry0);
        ctx.restore();
    }
    ctx.save();
    ctx.setTransform(ratio * kx, 0, 0, ratio * ky, ratio * x0, ratio * y0);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const widthOf = (kind: LineKind) => Math.max(LINE_STYLE[kind].min, LINE_STYLE[kind].m * frame.scale);
    for (const kind of ['road', 'major'] as const) {
        const path = lines.get(kind);
        if (path) {
            ctx.strokeStyle = palette.roadCase;
            ctx.lineWidth = (widthOf(kind) + 1.1) / kx;
            ctx.stroke(path);
        }
    }
    for (const [kind, path] of lines) {
        const style = LINE_STYLE[kind as LineKind];
        ctx.strokeStyle = palette[kind as LineKind];
        ctx.lineWidth = widthOf(kind as LineKind) / kx;
        ctx.setLineDash((style.dash ?? []).map((n) => n / kx));
        ctx.lineCap = style.dash ? 'butt' : 'round';
        ctx.stroke(path);
    }
    ctx.restore();
    for (const [x, y] of power) {
        ctx.beginPath();
        ctx.arc(x0 + x * kx, y0 + y * ky, 1.2 + input.size, 0, Math.PI * 2);
        ctx.fillStyle = palette.poi;
        ctx.fill();
        ctx.lineWidth = 0.8;
        ctx.strokeStyle = palette.labelHalo;
        ctx.stroke();
    }
}

function drawPlaces(ctx: CanvasRenderingContext2D, input: DrawInput, sketch: Sketch, frame: Frame) {
    const at = projector(frame, input.width, input.height);
    const taken: [number, number, number, number][] = [];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    for (const [name, x, y, rank] of sketch.places) {
        const [px, py] = at([sketch.bounds[0] + (x / sketch.w) * (sketch.bounds[2] - sketch.bounds[0]), sketch.bounds[3] - (y / sketch.h) * (sketch.bounds[3] - sketch.bounds[1])]);
        const px16 = rank === 0 ? 15 : rank === 1 ? 13.5 : 11.5;
        ctx.font = `${rank <= 1 ? 600 : 500} ${px16}px ${input.font}`;
        const half = ctx.measureText(name).width / 2 + 6;
        const box: [number, number, number, number] = [px - half, py - 11, px + half, py + 11];
        if (box[0] < 4 || box[1] < 4 || box[2] > input.width - 4 || box[3] > input.height - 24 || taken.some((other) => overlaps(box, other))) {
            continue;
        }
        taken.push(box);
        ctx.lineWidth = 3;
        ctx.strokeStyle = input.palette.labelHalo;
        ctx.globalAlpha = 0.85;
        ctx.strokeText(name, px, py);
        ctx.globalAlpha = 1;
        ctx.fillStyle = input.palette.label;
        ctx.fillText(name, px, py);
    }
}

function drawMark(ctx: CanvasRenderingContext2D, type: MarkerType, color: string, x: number, y: number, size: number) {
    if (type === 'poi' && size < 0.8) {
        // Dozens of buildings on a small card: dots, not rings that hide the map.
        ctx.fillStyle = color;
        ctx.fillRect(x - 0.9, y - 0.9, 1.8, 1.8);
        return;
    }
    if (type === 'poi') {
        // As quiet as on the map: a plan can have a hundred of them.
        const half = Math.max(0.9, 1.5 * size);
        ctx.fillStyle = 'rgb(150 158 168 / 0.9)';
        ctx.fillRect(x - half, y - half, half * 2, half * 2);
        return;
    }
    const r = 5.5 * size;
    if (type === 'hq') {
        // A flag whose pole stands on the point, as on the map.
        ctx.lineWidth = Math.max(1, 1.6 * size);
        ctx.strokeStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x, y - r * 2.6);
        ctx.lineTo(x + r * 2, y - r * 1.8);
        ctx.lineTo(x, y - r);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.stroke();
        return;
    }
    ctx.beginPath();
    if (type === 'unit') {
        ctx.rect(x - r * 1.25, y - r * 0.85, r * 2.5, r * 1.7);
    } else if (type === 'enemy' || type === 'danger') {
        ctx.moveTo(x, y - r * 1.25);
        ctx.lineTo(x + r * 1.25, y);
        ctx.lineTo(x, y + r * 1.25);
        ctx.lineTo(x - r * 1.25, y);
        ctx.closePath();
    } else {
        ctx.arc(x, y, r, 0, Math.PI * 2);
    }
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = Math.max(0.8, 1.4 * size);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
}

function drawPlan(ctx: CanvasRenderingContext2D, input: DrawInput, plan: PlanSketch, frame: Frame) {
    const at = projector(frame, input.width, input.height);
    const { size } = input;
    const trace = (points: LngLat[]) => {
        ctx.beginPath();
        points.forEach((p, i) => {
            const [x, y] = at(p);
            if (i) {
                ctx.lineTo(x, y);
            } else {
                ctx.moveTo(x, y);
            }
        });
    };
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const image of plan.images) {
        const source = input.images.get(image.hash);
        if (!source) {
            continue;
        }
        // Three corners give the affine placement (a preview needs no perspective correction).
        const [a, b, , d] = image.corners.map(at);
        ctx.save();
        ctx.globalAlpha = image.opacity;
        ctx.transform((b[0] - a[0]) / source.width, (b[1] - a[1]) / source.width, (d[0] - a[0]) / source.height, (d[1] - a[1]) / source.height, a[0], a[1]);
        ctx.drawImage(source, 0, 0);
        ctx.restore();
    }
    for (const zone of plan.zones) {
        trace(zone.ring);
        ctx.closePath();
        ctx.fillStyle = zone.color;
        ctx.globalAlpha = zone.fill;
        ctx.fill();
        ctx.globalAlpha = 1;
        if (zone.hatch && size > 0.6) {
            hatch(ctx, zone.color, input.width, input.height);
        }
        ctx.strokeStyle = zone.color;
        ctx.lineWidth = 2 * size;
        ctx.setLineDash(zone.dash ? [6 * size, 4 * size] : []);
        ctx.stroke();
        ctx.setLineDash([]);
    }
    for (const stroke of plan.ink) {
        trace(stroke.points);
        ctx.globalAlpha = stroke.opacity;
        ctx.strokeStyle = stroke.color;
        ctx.lineWidth = Math.max(1, stroke.width * size * 0.8);
        ctx.stroke();
        ctx.globalAlpha = 1;
    }
    for (const line of plan.lines) {
        trace(line.points);
        // A light edge keeps routes readable on woodland and on dark maps.
        ctx.strokeStyle = input.palette.labelHalo;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = line.width * size + 2 * size;
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = line.color;
        ctx.lineWidth = Math.max(1.1, line.width * size);
        ctx.setLineDash(line.dash ? [7 * size, 5 * size] : []);
        ctx.stroke();
        ctx.setLineDash([]);
        if (line.arrow) {
            arrow(ctx, at(line.points[line.points.length - 2]), at(line.points[line.points.length - 1]), line.color, 8 * size);
        }
    }
    // Buildings and other points first, units and targets on top.
    for (const mark of [...plan.marks].sort((a, b) => Number(b.type === 'poi') - Number(a.type === 'poi'))) {
        const [x, y] = at(mark.pos);
        drawMark(ctx, mark.type, mark.color, x, y, size);
    }
}

function hatch(ctx: CanvasRenderingContext2D, color: string, width: number, height: number) {
    ctx.save();
    const outline = ctx.lineWidth;
    ctx.clip();
    const lines = new Path2D();
    for (let x = -height; x < width; x += 9) {
        lines.moveTo(x, height);
        lines.lineTo(x + height, 0);
    }
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.stroke(lines);
    ctx.lineWidth = outline;
    ctx.restore();
}

function arrow(ctx: CanvasRenderingContext2D, from: [number, number], to: [number, number], color: string, length: number) {
    const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
    ctx.beginPath();
    ctx.moveTo(to[0] + Math.cos(angle) * length * 0.6, to[1] + Math.sin(angle) * length * 0.6);
    ctx.lineTo(to[0] + Math.cos(angle + 2.5) * length, to[1] + Math.sin(angle + 2.5) * length);
    ctx.lineTo(to[0] + Math.cos(angle - 2.5) * length, to[1] + Math.sin(angle - 2.5) * length);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
}

/** Faint square grid for plans without any map: paper, not a hole. */
function drawPaper(ctx: CanvasRenderingContext2D, input: DrawInput) {
    ctx.beginPath();
    const step = 28;
    for (let x = (input.width % step) / 2; x < input.width; x += step) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, input.height);
    }
    for (let y = (input.height % step) / 2; y < input.height; y += step) {
        ctx.moveTo(0, y);
        ctx.lineTo(input.width, y);
    }
    ctx.strokeStyle = input.palette.barrier;
    ctx.globalAlpha = 0.18;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
}

export function drawPreview(ctx: CanvasRenderingContext2D, input: DrawInput) {
    const { width, height, ratio, palette, frame, sketch, plan } = input;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.fillStyle = palette.background;
    ctx.fillRect(0, 0, width, height);
    if (!sketch) {
        drawPaper(ctx, input);
    }
    if (frame && sketch) {
        drawSketch(ctx, input, sketch, frame);
        if (input.places) {
            drawPlaces(ctx, input, sketch, frame);
        }
    }
    if (frame && plan) {
        drawPlan(ctx, input, plan, frame);
    }
}

/** A round length for the scale bar, at most `maxPx` wide. */
export function scaleBar(frame: Frame, maxPx: number): { meters: number; px: number } {
    const most = maxPx / frame.scale;
    const power = 10 ** Math.floor(Math.log10(most));
    const meters = [5, 2, 1].map((n) => n * power).find((n) => n <= most) ?? power;
    return { meters, px: meters * frame.scale };
}
