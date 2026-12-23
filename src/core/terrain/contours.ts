/** A regular height grid; row 0 is the northern edge. */
export interface HeightGrid {
    width: number;
    height: number;
    data: Float32Array;
}

/** Three box blurs approximate a Gaussian: contours follow the ground, not single furrows. */
export function smooth(grid: HeightGrid, radius: number): HeightGrid {
    const { width, height } = grid;
    let source = grid.data;
    if (radius < 1) {
        return grid;
    }
    const pass = (input: Float32Array, lines: number, length: number, lineStep: number, step: number) => {
        const output = new Float32Array(input.length);
        const size = radius * 2 + 1;
        for (let line = 0; line < lines; line++) {
            const base = line * lineStep;
            const at = (i: number) => input[base + Math.max(0, Math.min(length - 1, i)) * step];
            let sum = 0;
            for (let i = -radius; i <= radius; i++) {
                sum += at(i);
            }
            for (let i = 0; i < length; i++) {
                output[base + i * step] = sum / size;
                sum += at(i + radius + 1) - at(i - radius);
            }
        }
        return output;
    };
    for (let i = 0; i < 3; i++) {
        source = pass(source, height, width, width, 1);
        source = pass(source, width, height, 1, width);
    }
    return { width, height, data: source };
}

// Cell edges: top, right, bottom, left. Every segment keeps the higher ground on the same side, so
// each crossed edge has exactly one line leaving and one arriving, and lines join without searching.
const T = 0;
const R = 1;
const B = 2;
const L = 3;
/** Index: 8 = top left, 4 = top right, 2 = bottom right, 1 = bottom left is at or above the level. */
const CASES: readonly (readonly [number, number])[][] = [
    [], [[B, L]], [[R, B]], [[R, L]], [[T, R]], [], [[T, B]], [[T, L]],
    [[L, T]], [[B, T]], [], [[R, T]], [[L, R]], [[B, R]], [[L, B]], [],
];
const SADDLE = {
    /** Top right and bottom left high. */
    5: { joined: [[T, L], [B, R]], split: [[T, R], [B, L]] },
    /** Top left and bottom right high. */
    10: { joined: [[R, T], [L, B]], split: [[L, T], [R, B]] },
} as const;

/** Contour lines of one level in grid coordinates; closed rings repeat their first point. */
export function traceLevel(grid: HeightGrid, level: number): [number, number][][] {
    const { width, height, data } = grid;
    // Edge ids: horizontal edge right of node n = 2n, vertical edge below node n = 2n + 1.
    const next = new Map<number, number>();
    const targets = new Set<number>();
    for (let y = 0; y < height - 1; y++) {
        for (let x = 0; x < width - 1; x++) {
            const n = y * width + x;
            const a = data[n];
            const b = data[n + 1];
            const c = data[n + width + 1];
            const d = data[n + width];
            const index = (a >= level ? 8 : 0) | (b >= level ? 4 : 0) | (c >= level ? 2 : 0) | (d >= level ? 1 : 0);
            if (index === 0 || index === 15) {
                continue;
            }
            const segments = index === 5 || index === 10
                ? SADDLE[index][(a + b + c + d) / 4 >= level ? 'joined' : 'split']
                : CASES[index];
            const edge = [2 * n, 2 * (n + 1) + 1, 2 * (n + width), 2 * n + 1];
            for (const [from, to] of segments) {
                next.set(edge[from], edge[to]);
                targets.add(edge[to]);
            }
        }
    }
    const position = (edge: number): [number, number] => {
        const n = edge >> 1;
        const x = n % width;
        const y = (n - x) / width;
        const h0 = data[n];
        const h1 = data[edge & 1 ? n + width : n + 1];
        const f = h1 === h0 ? 0.5 : (level - h0) / (h1 - h0);
        return edge & 1 ? [x, y + f] : [x + f, y];
    };
    const lines: [number, number][][] = [];
    const follow = (start: number) => {
        const line = [position(start)];
        let edge: number | undefined = start;
        while (edge !== undefined) {
            const to: number | undefined = next.get(edge);
            next.delete(edge);
            if (to !== undefined) {
                line.push(position(to));
            }
            edge = to;
        }
        lines.push(line);
    };
    // Lines that enter from the grid's border first, then what is left: closed rings.
    for (const start of [...next.keys()]) {
        if (!targets.has(start)) {
            follow(start);
        }
    }
    for (const start of [...next.keys()]) {
        if (next.has(start)) {
            follow(start);
        }
    }
    return lines;
}

/** Douglas–Peucker, iterative (rings can have thousands of points). */
export function simplify(line: [number, number][], tolerance: number): [number, number][] {
    if (line.length < 3) {
        return line;
    }
    const keep = new Uint8Array(line.length);
    keep[0] = 1;
    keep[line.length - 1] = 1;
    const stack: [number, number][] = [[0, line.length - 1]];
    while (stack.length) {
        const [from, to] = stack.pop() as [number, number];
        const [ax, ay] = line[from];
        const dx = line[to][0] - ax;
        const dy = line[to][1] - ay;
        const length = Math.hypot(dx, dy);
        let worst = 0;
        let index = -1;
        for (let i = from + 1; i < to; i++) {
            const px = line[i][0] - ax;
            const py = line[i][1] - ay;
            // A ring starts where it ends: distance to the point instead of to the line.
            const distance = length === 0 ? Math.hypot(px, py) : Math.abs(px * dy - py * dx) / length;
            if (distance > worst) {
                worst = distance;
                index = i;
            }
        }
        if (worst > tolerance && index > 0) {
            keep[index] = 1;
            stack.push([from, index], [index, to]);
        }
    }
    return line.filter((_, i) => keep[i] === 1);
}

export interface ContourOptions {
    interval: number;
    /** Metres per grid cell, to drop specks shorter than `minLengthM`. */
    cellM: number;
    minLengthM: number;
    toLngLat: (x: number, y: number) => [number, number];
}

/** Contours as GeoJSON lines: `h` is the height, `i` is 1 on every fifth line. */
export function contourLines(grid: HeightGrid, options: ContourOptions): GeoJSON.FeatureCollection {
    let min = Infinity;
    let max = -Infinity;
    for (const h of grid.data) {
        min = Math.min(min, h);
        max = Math.max(max, h);
    }
    const features: GeoJSON.Feature[] = [];
    for (let step = Math.ceil(min / options.interval); step * options.interval <= max; step++) {
        const h = step * options.interval;
        for (const line of traceLevel(grid, h)) {
            let length = 0;
            for (let i = 1; i < line.length; i++) {
                length += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
            }
            if (length * options.cellM < options.minLengthM) {
                continue;
            }
            features.push({
                type: 'Feature',
                properties: { h, i: step % 5 === 0 ? 1 : 0 },
                geometry: { type: 'LineString', coordinates: simplify(line, 0.3).map(([x, y]) => options.toLngLat(x, y).map((v) => Math.round(v * 1e6) / 1e6)) },
            });
        }
    }
    return { type: 'FeatureCollection', features };
}
