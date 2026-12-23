/**
 * Exact, small packing of a height grid for the moving code. Each height is predicted from its
 * neighbours; what the prediction missed is written bit by bit with an adaptive arithmetic coder.
 *
 * Sender and receiver run the same model, so every number must come out equal in every browser.
 * Only + - * / and integer operations are used: IEEE 754 fixes their results. `Math.exp`, `Math.log`
 * and the like may differ between engines and must not be used here.
 */

/** Model version: any change to the arithmetic below needs a new one. */
export const PACK_VERSION = 1;

const NEIGHBOURS = 10;
const UNARY = 24;
const TAGS = 1 + 2 * UNARY;
const SIZE_A = 12 * 4;
const SIZE_B = 9 * 8 * 4;
const SIZE_C = 4 * 4 * 4 * 8;
const STEPS = 4096;
const SPAN = 12;

/** e^x from basic arithmetic only. */
function exp(x: number): number {
    const part = x / 1024;
    let term = 1;
    let sum = 1;
    for (let i = 1; i < 8; i++) {
        term = (term * part) / i;
        sum += term;
    }
    for (let i = 0; i < 10; i++) {
        sum *= sum;
    }
    return sum;
}

let tables: { squash: Float64Array; stretch: Float64Array } | null = null;

function makeTables() {
    if (tables) {
        return tables;
    }
    const squash = new Float64Array(STEPS + 1);
    for (let i = 0; i <= STEPS; i++) {
        squash[i] = 1 / (1 + exp(-((i / STEPS) * 2 * SPAN - SPAN)));
    }
    const stretch = new Float64Array(STEPS);
    let at = 0;
    for (let i = 0; i < STEPS; i++) {
        const p = (i + 0.5) / STEPS;
        while (at < STEPS && squash[at] < p) {
            at += 1;
        }
        stretch[i] = (at / STEPS) * 2 * SPAN - SPAN;
    }
    tables = { squash, stretch };
    return tables;
}

/** Predicts one bit from three contexts and learns from the outcome. */
class Model {
    private readonly p = new Float64Array(TAGS * (SIZE_A + SIZE_B + SIZE_C)).fill(0.5);
    private readonly n = new Float64Array(this.p.length);
    private readonly weights = new Float64Array(TAGS * 3).fill(0.4);
    private readonly tables = makeTables();
    private readonly slot = new Int32Array(3);
    private readonly input = new Float64Array(3);
    private tag = 0;
    private mixed = 0.5;

    /** Chance of a 1, as 1..65535. */
    predict(tag: number, a: number, b: number, c: number): number {
        const { slot, input, weights, tables: { squash, stretch } } = this;
        this.tag = tag * 3;
        slot[0] = tag * SIZE_A + a;
        slot[1] = TAGS * SIZE_A + tag * SIZE_B + b;
        slot[2] = TAGS * (SIZE_A + SIZE_B) + tag * SIZE_C + c;
        let sum = 0;
        for (let i = 0; i < 3; i++) {
            input[i] = stretch[Math.floor(this.p[slot[i]] * STEPS)];
            sum += input[i] * weights[this.tag + i];
        }
        const x = Math.max(-8, Math.min(8, sum));
        this.mixed = squash[Math.floor(((x + SPAN) / (2 * SPAN)) * STEPS)];
        return Math.max(1, Math.min(65535, Math.floor(this.mixed * 65536)));
    }

    learn(bit: number): void {
        const miss = bit - this.mixed;
        for (let i = 0; i < 3; i++) {
            this.weights[this.tag + i] += 0.003 * miss * this.input[i];
            const at = this.slot[i];
            this.n[at] += 1;
            const rate = Math.max(1 / (this.n[at] + 1.6), 0.004);
            this.p[at] = Math.max(0.0001, Math.min(0.9999, this.p[at] + (bit - this.p[at]) * rate));
        }
    }
}

/** Writes or reads one bit whose chance of being 1 is `p` / 65536; returns the bit. */
interface Coder {
    code: (bit: number, p: number) => number;
}

function middle(low: number, high: number, p: number): number {
    const range = high - low;
    return low + Math.floor(range / 65536) * p + Math.floor(((range % 65536) * p) / 65536);
}

class Writer implements Coder {
    private low = 0;
    private high = 0xffffffff;
    private bytes = new Uint8Array(1 << 16);
    private length = 0;

    private put(byte: number) {
        if (this.length === this.bytes.length) {
            const next = new Uint8Array(this.length * 2);
            next.set(this.bytes);
            this.bytes = next;
        }
        this.bytes[this.length++] = byte;
    }

    code(bit: number, p: number): number {
        const mid = middle(this.low, this.high, p);
        if (bit) {
            this.high = mid;
        } else {
            this.low = mid + 1;
        }
        while (((this.low ^ this.high) & 0xff000000) === 0) {
            this.put(this.high >>> 24);
            this.low = (this.low << 8) >>> 0;
            this.high = ((this.high << 8) | 255) >>> 0;
        }
        return bit;
    }

    finish(): Uint8Array {
        for (let i = 24; i >= 0; i -= 8) {
            this.put((this.high >>> i) & 255);
        }
        return this.bytes.slice(0, this.length);
    }
}

class Reader implements Coder {
    private low = 0;
    private high = 0xffffffff;
    private value = 0;
    private at = 0;
    private readonly bytes: Uint8Array;

    constructor(bytes: Uint8Array) {
        this.bytes = bytes;
        for (let i = 0; i < 4; i++) {
            this.value = ((this.value << 8) | this.next()) >>> 0;
        }
    }

    private next(): number {
        // Damaged data must end, not read on for ever.
        if (this.at > this.bytes.length + 8) {
            throw new Error('terrain-pack');
        }
        return this.bytes[this.at++] ?? 0;
    }

    code(_bit: number, p: number): number {
        const mid = middle(this.low, this.high, p);
        const bit = this.value <= mid ? 1 : 0;
        if (bit) {
            this.high = mid;
        } else {
            this.low = mid + 1;
        }
        while (((this.low ^ this.high) & 0xff000000) === 0) {
            this.low = (this.low << 8) >>> 0;
            this.high = ((this.high << 8) | 255) >>> 0;
            this.value = ((this.value << 8) | this.next()) >>> 0;
        }
        return bit;
    }
}

/** Runs the model over the grid. Writing: `grid` is read. Reading: `grid` is filled. */
function run(grid: Int32Array, width: number, height: number, coder: Coder, writing: boolean): void {
    const model = new Model();
    const weights = new Float64Array(NEIGHBOURS);
    weights[0] = 0.75;
    weights[1] = 0.75;
    weights[2] = -0.5;
    const near = new Float64Array(NEIGHBOURS);
    const missed = new Float64Array(width * height);
    // Only cells that are already known: a missing one is replaced by the closest known one.
    const at = (x: number, y: number, own: number): number => {
        if (y < 0) {
            return own > 0 ? grid[own - 1] : 0;
        }
        return grid[y * width + (x < 0 ? 0 : x >= width ? width - 1 : x)];
    };
    const miss = (x: number, y: number): number => (x < 0 || x >= width || y < 0 ? 0 : Math.abs(missed[y * width + x]));
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const own = y * width + x;
            near[0] = x > 0 ? grid[own - 1] : at(0, y - 1, own);
            near[1] = at(x, y - 1, own);
            near[2] = at(x - 1, y - 1, own);
            near[3] = at(x + 1, y - 1, own);
            near[4] = x > 1 ? grid[own - 2] : near[0];
            near[5] = at(x, y - 2, own);
            near[6] = at(x + 2, y - 1, own);
            near[7] = at(x - 2, y - 1, own);
            near[8] = at(x - 1, y - 2, own);
            near[9] = at(x + 1, y - 2, own);
            const same = (near[0] === near[1] ? 1 : 0) + (near[1] === near[3] ? 2 : 0) + (near[0] === near[4] ? 4 : 0);
            const slope = (near[0] > near[2] ? 6 : near[0] < near[2] ? 3 : 0) + (near[1] > near[2] ? 2 : near[1] < near[2] ? 1 : 0);
            const mean = (near[0] + near[1] + near[2] + near[3]) / 4;
            let guess = mean;
            let energy = 4;
            for (let i = 0; i < NEIGHBOURS; i++) {
                near[i] -= mean;
                guess += weights[i] * near[i];
                energy += near[i] * near[i];
            }
            const left = miss(x - 1, y);
            const up = miss(x, y - 1);
            const activity = left * 2 + up * 2 + miss(x - 1, y - 1) + miss(x + 1, y - 1) + miss(x - 2, y) + miss(x, y - 2);
            let level = 0;
            for (let limit = 0.4; level < 11 && activity > limit; limit *= 1.55) {
                level += 1;
            }
            const base = Math.floor(guess);
            const quarter = Math.min(3, Math.floor((guess - base) * 4));
            const a = level * 4 + quarter;
            const b = (slope * 8 + same) * 4 + quarter;
            const c = ((Math.min(3, Math.floor(left)) * 4 + Math.min(3, Math.floor(up))) * 4 + quarter) * 8 + same;
            const bit = (tag: number, value: number): number => {
                const result = coder.code(value, model.predict(tag, a, b, c));
                model.learn(result);
                return result;
            };
            const delta = writing ? grid[own] - base : 0;
            // Which side of the prediction, then how far, one step at a time.
            const above = bit(0, delta > 0 ? 1 : 0);
            const size = above ? delta - 1 : -delta;
            let steps = 0;
            while (steps < UNARY && bit(1 + (above ? 0 : UNARY) + steps, size > steps ? 1 : 0)) {
                steps += 1;
            }
            if (steps === UNARY) {
                // Rare jumps: number of digits, then the digits.
                const rest = size - UNARY + 1;
                let digits = writing ? 31 - Math.clz32(rest) : 0;
                let count = 0;
                while (coder.code(count < digits ? 1 : 0, 32768)) {
                    count += 1;
                    if (count > 24) {
                        throw new Error('terrain-pack');
                    }
                }
                digits = count;
                let value = 1;
                for (let i = digits - 1; i >= 0; i--) {
                    value = value * 2 + coder.code((rest >>> i) & 1, 32768);
                }
                steps += value - 1;
            }
            const value = base + (above ? steps + 1 : -steps);
            grid[own] = value;
            const error = value - guess;
            missed[own] = error;
            const rate = (0.002 * NEIGHBOURS * error) / energy;
            for (let i = 0; i < NEIGHBOURS; i++) {
                weights[i] += rate * near[i];
            }
        }
    }
}

export function packGrid(grid: Int32Array, width: number, height: number): Uint8Array {
    const writer = new Writer();
    run(grid.slice(), width, height, writer, true);
    return writer.finish();
}

/** Whether the result is right is decided by its hash (see `transfer.ts`), not here. */
export function unpackGrid(bytes: Uint8Array, width: number, height: number): Int32Array {
    const grid = new Int32Array(width * height);
    run(grid, width, height, new Reader(bytes), false);
    return grid;
}
