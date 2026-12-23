import { crc32, FORMATS, layoutOf, noiseBits, type RoundLayout, type RoundLook } from './layout';
import { MASK_SEED, SYNC_SEED } from './encode';
import { repair } from './reedSolomon';

interface Mark {
    x: number;
    y: number;
    /** Pixels per cell. */
    cell: number;
    hits: number;
}
/** Maps layout coordinates to the picture. */
type Projection = number[];

/** A grey picture, one byte per pixel or finer. */
export interface GreyPicture {
    data: ArrayLike<number>;
    width: number;
    height: number;
}

/** Averages over squares of 2 x reach + 1 pixels: sensor noise would tear the marks apart. */
function smooth({ data, width, height }: GreyPicture, reach: number): GreyPicture {
    if (reach === 0) {
        return { data, width, height };
    }
    const pass = (from: ArrayLike<number>, along: number, step: number, lines: number, jump: number) => {
        const out = new Float32Array(from.length);
        for (let line = 0; line < lines; line++) {
            const start = line * jump;
            let sum = 0;
            let count = 0;
            for (let i = -reach; i < along; i++) {
                if (i + reach < along) {
                    sum += from[start + (i + reach) * step];
                    count += 1;
                }
                if (i - reach - 1 >= 0) {
                    sum -= from[start + (i - reach - 1) * step];
                    count -= 1;
                }
                if (i >= 0) {
                    out[start + i * step] = sum / count;
                }
            }
        }
        return out;
    };
    return { data: pass(pass(data, width, 1, height, width), height, width, width, 1), width, height };
}

/** Dark or light compared with the surroundings, so shadows and reflections matter less. */
function darkness({ data, width, height }: GreyPicture): Uint8Array {
    const sums = new Float64Array((width + 1) * (height + 1));
    for (let y = 0; y < height; y++) {
        let row = 0;
        for (let x = 0; x < width; x++) {
            row += data[y * width + x];
            sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1] + row;
        }
    }
    const reach = Math.round(Math.min(width, height) / 24);
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        const y0 = Math.max(0, y - reach);
        const y1 = Math.min(height, y + reach + 1);
        for (let x = 0; x < width; x++) {
            const x0 = Math.max(0, x - reach);
            const x1 = Math.min(width, x + reach + 1);
            const mean = (sums[y1 * (width + 1) + x1] - sums[y0 * (width + 1) + x1] - sums[y1 * (width + 1) + x0] + sums[y0 * (width + 1) + x0]) / ((y1 - y0) * (x1 - x0));
            out[y * width + x] = data[y * width + x] < mean ? 1 : 0;
        }
    }
    return out;
}

/** Runs dark-light-dark-light-dark through a point, or null when they are not 1:1:3:1:1. Returns centre offset and cell size. */
function markRuns(dark: Uint8Array, start: number, step: number, before: number, after: number): { shift: number; cell: number } | null {
    const count = (direction: number, limit: number) => {
        const runs = [0, 0, 0];
        let state = 0;
        for (let i = direction > 0 ? 1 : 0; i <= limit; i++) {
            if (dark[start + direction * i * step] !== (state === 1 ? 0 : 1)) {
                state += 1;
                if (state === 3) {
                    return runs;
                }
            }
            runs[state] += 1;
        }
        return state === 2 ? runs : null;
    };
    const a = count(-1, before);
    const b = count(1, after);
    if (!a || !b) {
        return null;
    }
    const cell = (a[0] + a[1] + a[2] + b[0] + b[1] + b[2]) / 7;
    const near = (run: number, want: number) => Math.abs(run - want * cell) <= Math.max(1.5, cell * (want === 3 ? 1.1 : 0.65));
    return cell >= 1.5 && near(a[0] + b[0], 3) && [a[1], a[2], b[1], b[2]].every((run) => near(run, 1)) ? { shift: (b[0] - a[0] + 1) / 2, cell } : null;
}

function findMarks(picture: GreyPicture, dark: Uint8Array): Mark[] {
    const { data, width, height } = picture;
    const marks: Mark[] = [];
    for (let y = 0; y < height; y++) {
        let from = -1;
        for (let x = 0; x <= width; x++) {
            const on = x < width && dark[y * width + x] === 1;
            if (on && from < 0) {
                from = x;
            }
            if (on || from < 0) {
                continue;
            }
            const middle = (from + x - 1) >> 1;
            const long = x - from >= 4;
            from = -1;
            const across = long ? markRuns(dark, y * width + middle, 1, middle, width - 1 - middle) : null;
            const down = across ? markRuns(dark, y * width + middle, width, y, height - 1 - y) : null;
            if (!across || !down || Math.max(across.cell, down.cell) > 1.6 * Math.min(across.cell, down.cell)) {
                continue;
            }
            const cell = (across.cell + down.cell) / 2;
            const my = y + down.shift;
            const mx = middle + across.shift;
            const same = marks.find((mark) => Math.hypot(mark.x - mx, mark.y - my) < 2 * cell);
            if (same) {
                same.x += (mx - same.x) / (same.hits + 1);
                same.y += (my - same.y) / (same.hits + 1);
                same.cell += (cell - same.cell) / (same.hits + 1);
                same.hits += 1;
            } else {
                marks.push({ x: mx, y: my, cell, hits: 1 });
            }
        }
    }
    // The middle of the dot by weight of its darkness, finer than a pixel.
    for (const mark of marks) {
        for (let round = 0; round < 2; round++) {
            const reach = Math.ceil(2 * mark.cell);
            const cx = Math.round(mark.x);
            const cy = Math.round(mark.y);
            if (cx < reach || cy < reach || cx >= width - reach || cy >= height - reach) {
                break;
            }
            let light = 0;
            for (let dy = -reach; dy <= reach; dy++) {
                for (let dx = -reach; dx <= reach; dx++) {
                    light = Math.max(light, data[(cy + dy) * width + cx + dx]);
                }
            }
            let [sum, sx, sy] = [0, 0, 0];
            for (let dy = -reach; dy <= reach; dy++) {
                for (let dx = -reach; dx <= reach; dx++) {
                    if (Math.hypot(cx + dx - mark.x, cy + dy - mark.y) <= 2 * mark.cell) {
                        const weight = light - data[(cy + dy) * width + cx + dx];
                        sum += weight;
                        sx += weight * dx;
                        sy += weight * dy;
                    }
                }
            }
            if (sum > 0) {
                mark.x = cx + sx / sum;
                mark.y = cy + sy / sum;
            }
        }
    }
    return marks.sort((a, b) => b.hits / b.cell - a.hits / a.cell).slice(0, 16);
}

/** Projection that takes the four `from` points to the four `to` points. */
function project(from: readonly (readonly [number, number])[], to: readonly Mark[]): Projection | null {
    const rows: number[][] = [];
    from.forEach(([x, y], i) => {
        const { x: u, y: v } = to[i];
        rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    });
    for (let i = 0; i < 8; i++) {
        let best = i;
        for (let j = i + 1; j < 8; j++) {
            best = Math.abs(rows[j][i]) > Math.abs(rows[best][i]) ? j : best;
        }
        if (Math.abs(rows[best][i]) < 1e-9) {
            return null;
        }
        [rows[i], rows[best]] = [rows[best], rows[i]];
        for (let j = 0; j < 8; j++) {
            const factor = j === i ? 0 : rows[j][i] / rows[i][i];
            for (let k = i; factor && k < 9; k++) {
                rows[j][k] -= factor * rows[i][k];
            }
        }
    }
    return rows.map((row, i) => row[8] / row[i]);
}

function sample({ data, width, height }: GreyPicture, [a, b, c, d, e, f, g, h]: Projection, x: number, y: number): number {
    const w = g * x + h * y + 1;
    const px = (a * x + b * y + c) / w;
    const py = (d * x + e * y + f) / w;
    const ix = Math.floor(px);
    const iy = Math.floor(py);
    if (!(ix >= 0 && iy >= 0 && ix < width - 1 && iy < height - 1)) {
        return NaN;
    }
    const at = iy * width + ix;
    const tx = px - ix;
    const ty = py - iy;
    return (data[at] * (1 - tx) + data[at + 1] * tx) * (1 - ty) + (data[at + width] * (1 - tx) + data[at + width + 1] * tx) * ty;
}

function readCells(picture: GreyPicture, projection: Projection, layout: RoundLayout, count: number): Float32Array {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
        const { x, y } = layout.cells[i];
        let sum = 2 * sample(picture, projection, x, y);
        for (const [dx, dy] of [[0.22, 0], [-0.22, 0], [0, 0.22], [0, -0.22]]) {
            sum += sample(picture, projection, x + dx, y + dy);
        }
        out[i] = sum / 6;
    }
    return out;
}

/** How well the innermost ring matches its fixed pattern, -1 to 1. */
function syncMatch(values: Float32Array, pattern: Uint8Array): number {
    let [mean, own] = [0, 0];
    values.forEach((value, i) => {
        mean += value / values.length;
        own += pattern[i] / values.length;
    });
    let [both, a, b] = [0, 0, 0];
    values.forEach((value, i) => {
        both += (mean - value) * (pattern[i] - own);
        a += (mean - value) ** 2;
        b += (pattern[i] - own) ** 2;
    });
    return both / Math.sqrt(a * b || 1);
}

/** Darkness of each cell between its surroundings' dark and light level: below 0 light, above 0 dark. */
function levels(values: Float32Array, layout: RoundLayout): Float32Array {
    // Zones hold enough cells for a dark and a light level each, also in the small code.
    const SIDE = Math.max(3, Math.min(9, Math.round(Math.sqrt(layout.cells.length / 70))));
    const span = (2 * layout.format.outer) / SIDE;
    const groups: number[][] = Array.from({ length: SIDE * SIDE }, () => []);
    const place = (v: number) => (v + layout.format.outer) / span;
    layout.cells.forEach(({ x, y }, i) => groups[Math.floor(place(y)) * SIDE + Math.floor(place(x))].push(values[i]));
    const middle = new Float32Array(SIDE * SIDE).fill(NaN);
    const width = new Float32Array(SIDE * SIDE).fill(NaN);
    groups.forEach((group, g) => {
        if (group.length < 12) {
            return;
        }
        let cut = group.reduce((sum, value) => sum + value, 0) / group.length;
        for (let round = 0; round < 6; round++) {
            let [low, lows, high] = [0, 0, 0];
            for (const value of group) {
                if (value < cut) {
                    low += value;
                    lows += 1;
                } else {
                    high += value;
                }
            }
            const a = low / (lows || 1);
            const b = high / (group.length - lows || 1);
            cut = (a + b) / 2;
            width[g] = Math.max(1e-3, b - a);
        }
        middle[g] = cut;
    });
    return Float32Array.from(values, (value, i) => {
        const gx = place(layout.cells[i].x) - 0.5;
        const gy = place(layout.cells[i].y) - 0.5;
        let [sum, cut, wide] = [0, 0, 0];
        for (let y = Math.floor(gy); y <= Math.floor(gy) + 1; y++) {
            for (let x = Math.floor(gx); x <= Math.floor(gx) + 1; x++) {
                const g = y * SIDE + x;
                if (x >= 0 && y >= 0 && x < SIDE && y < SIDE && !Number.isNaN(middle[g])) {
                    const weight = (1 - Math.abs(gx - x)) * (1 - Math.abs(gy - y)) + 1e-6;
                    sum += weight;
                    cut += weight * middle[g];
                    wide += weight * width[g];
                }
            }
        }
        return sum ? (cut - value) / wide : 0;
    });
}

function unpack(level: Float32Array, layout: RoundLayout): Uint8Array | null {
    const mask = noiseBits(level.length - layout.sync, MASK_SEED);
    const { blocks, bytes, sync } = layout;
    const words = blocks.map(({ length }) => new Uint8Array(length));
    const trust = blocks.map(({ length }) => new Float32Array(length));
    for (let n = 0; n < bytes; n++) {
        const block = blocks.length - 1 - (n % blocks.length);
        const place = Math.floor(n / blocks.length);
        let byte = 0;
        let weakest = Infinity;
        for (let i = 0; i < 8; i++) {
            const value = level[sync + n * 8 + i];
            byte = (byte << 1) | ((value > 0 ? 1 : 0) ^ mask[n * 8 + i]);
            weakest = Math.min(weakest, Math.abs(value));
        }
        words[block][place] = byte;
        trust[block][place] = weakest;
    }
    const framed = new Uint8Array(layout.capacity + 6);
    let at = 0;
    for (let b = 0; b < blocks.length; b++) {
        const { length, parity } = blocks[b];
        const doubtful = Array.from(trust[b].keys()).sort((i, j) => trust[b][i] - trust[b][j]);
        let good: Uint8Array | null = null;
        // Treat the least certain bytes as missing: that costs half as much repair as a wrong one.
        for (let share = 0; share <= 0.85 && !good; share += 0.17) {
            good = repair(words[b], parity, doubtful.slice(0, Math.floor(parity * share)));
        }
        if (!good) {
            return null;
        }
        framed.set(good.subarray(0, length - parity), at);
        at += length - parity;
    }
    const length = framed[0] * 256 + framed[1];
    const sum = new DataView(framed.buffer).getUint32(framed.length - 4);
    return length <= layout.capacity && sum === crc32(framed.subarray(0, framed.length - 4)) ? framed.slice(2, 2 + length) : null;
}

export interface RoundReading {
    /** Whether a code was recognised, also when its content could not be read. */
    seen: boolean;
    content: Uint8Array | null;
}

/** Finds and reads one round code in a grey picture. Everything comes from the picture alone. */
export function decodeRound(picture: GreyPicture, looks: readonly RoundLook[] = ['lines', 'rays']): RoundReading {
    let seen = false;
    // Small marks need the sharp picture, large ones in poor light the smooth one.
    for (const reach of [1, 2, 0, 3]) {
        const reading = attempt(picture, smooth(picture, reach), looks);
        if (reading.content) {
            return reading;
        }
        seen ||= reading.seen;
    }
    return { seen, content: null };
}

function attempt(picture: GreyPicture, soft: GreyPicture, looks: readonly RoundLook[]): RoundReading {
    const marks = findMarks(soft, darkness(soft));
    const layouts = looks.flatMap((look) => FORMATS.map((format) => layoutOf(format, look)));
    const found: { match: number; projection: Projection; layout: RoundLayout }[] = [];
    for (let a = 0; a < marks.length; a++) {
        for (let b = a + 1; b < marks.length; b++) {
            for (let c = b + 1; c < marks.length; c++) {
                for (let d = c + 1; d < marks.length; d++) {
                    const four = [marks[a], marks[b], marks[c], marks[d]];
                    const cell = four.reduce((sum, mark) => sum + mark.cell / 4, 0);
                    if (four.some((mark) => mark.cell > 1.5 * cell || mark.cell < 0.67 * cell)) {
                        continue;
                    }
                    const cx = four.reduce((sum, mark) => sum + mark.x / 4, 0);
                    const cy = four.reduce((sum, mark) => sum + mark.y / 4, 0);
                    four.sort((p, q) => Math.atan2(p.y - cy, p.x - cx) - Math.atan2(q.y - cy, q.x - cx));
                    const across = [Math.hypot(four[0].x - four[2].x, four[0].y - four[2].y), Math.hypot(four[1].x - four[3].x, four[1].y - four[3].y)];
                    // The diagonals halve each other, nearly also when tilted.
                    if (Math.hypot(four[0].x + four[2].x - four[1].x - four[3].x, four[0].y + four[2].y - four[1].y - four[3].y) > 0.2 * Math.min(...across) || Math.max(...across) > 1.7 * Math.min(...across)) {
                        continue;
                    }
                    for (const layout of layouts) {
                        const expected = 2 * layout.marks[1][0] * cell;
                        if (Math.max(...across) > 1.4 * expected || Math.max(...across) < 0.7 * expected) {
                            continue;
                        }
                        for (let turn = 0; turn < 4; turn++) {
                            const projection = project(layout.marks, [0, 1, 2, 3].map((i) => four[(i + turn) % 4]));
                            const match = projection ? syncMatch(readCells(picture, projection, layout, layout.sync), noiseBits(layout.sync, SYNC_SEED)) : 0;
                            if (projection && match > 0.55) {
                                found.push({ match, projection, layout });
                            }
                        }
                    }
                }
            }
        }
    }
    found.sort((a, b) => b.match - a.match);
    for (const { projection, layout } of found.slice(0, 3)) {
        const content = unpack(levels(readCells(picture, projection, layout, layout.cells.length), layout), layout);
        if (content) {
            return { seen: true, content };
        }
    }
    return { seen: found.length > 0, content: null };
}
