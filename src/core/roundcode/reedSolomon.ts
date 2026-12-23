/** Reed-Solomon over GF(256), polynomial 0x11d, first root 1. Repairs errors and known gaps (erasures). */
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = EXP[i + 255] = x;
    LOG[x] = i;
    x = x & 128 ? (x << 1) ^ 0x11d : x << 1;
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const div = (a: number, b: number) => (a ? EXP[LOG[a] + 255 - LOG[b]] : 0);

/** Lowest power first. */
function times(a: readonly number[], b: readonly number[], limit = Infinity): number[] {
    const out = new Array<number>(Math.min(limit, a.length + b.length - 1)).fill(0);
    a.forEach((x, i) => b.forEach((y, j) => {
        if (i + j < out.length) {
            out[i + j] ^= mul(x, y);
        }
    }));
    return out;
}

function valueAt(poly: readonly number[], x: number): number {
    let sum = 0;
    for (let i = poly.length - 1; i >= 0; i--) {
        sum = mul(sum, x) ^ poly[i];
    }
    return sum;
}

const generators = new Map<number, number[]>();
function generator(parity: number): number[] {
    let poly = generators.get(parity);
    if (!poly) {
        poly = [1];
        for (let i = 0; i < parity; i++) {
            poly = times(poly, [EXP[i], 1]);
        }
        generators.set(parity, poly);
    }
    return poly;
}

export function addParity(data: Uint8Array, parity: number): Uint8Array {
    const poly = generator(parity);
    const out = new Uint8Array(data.length + parity);
    out.set(data);
    for (let i = 0; i < data.length; i++) {
        const lead = out[i];
        for (let j = 0; lead && j < parity; j++) {
            out[i + j + 1] ^= mul(lead, poly[parity - 1 - j]);
        }
        out[i] = data[i];
    }
    return out;
}

function syndromes(word: Uint8Array, parity: number): number[] {
    return Array.from({ length: parity }, (_, j) => {
        let sum = 0;
        for (const byte of word) {
            sum = mul(sum, EXP[j]) ^ byte;
        }
        return sum;
    });
}

/** The repaired word, or null when there is too much damage. */
export function repair(received: Uint8Array, parity: number, gaps: readonly number[]): Uint8Array | null {
    const sums = syndromes(received, parity);
    if (sums.every((sum) => sum === 0)) {
        return received;
    }
    if (gaps.length > parity) {
        return null;
    }
    const last = received.length - 1;
    let known = [1];
    for (const gap of gaps) {
        known = times(known, [1, EXP[last - gap]]);
    }
    // Berlekamp-Massey for the errors at unknown places.
    const rest = times(sums, known, parity).slice(gaps.length);
    let locator = [1];
    let before = [1];
    let count = 0;
    let shift = 1;
    let scale = 1;
    for (let n = 0; n < rest.length; n++) {
        let gapTo = rest[n];
        for (let i = 1; i <= count; i++) {
            gapTo ^= mul(locator[i] ?? 0, rest[n - i]);
        }
        if (gapTo === 0) {
            shift += 1;
            continue;
        }
        const old = locator;
        const factor = div(gapTo, scale);
        const moved = [...new Array<number>(shift).fill(0), ...before.map((x) => mul(x, factor))];
        locator = Array.from({ length: Math.max(old.length, moved.length) }, (_, i) => (old[i] ?? 0) ^ (moved[i] ?? 0));
        if (2 * count <= n) {
            count = n + 1 - count;
            before = old;
            scale = gapTo;
            shift = 1;
        } else {
            shift += 1;
        }
    }
    if (2 * count > rest.length) {
        return null;
    }
    const all = times(locator, known);
    while (all.at(-1) === 0) {
        all.pop();
    }
    const evaluator = times(sums, all, parity);
    const slope = all.map((x, i) => (i % 2 ? x : 0)).slice(1);
    const out = received.slice();
    let found = 0;
    for (let at = 0; at <= last; at++) {
        const inverse = EXP[255 - ((last - at) % 255)];
        if (valueAt(all, inverse) === 0) {
            const under = valueAt(slope, inverse);
            if (under === 0) {
                return null;
            }
            out[at] ^= mul(EXP[last - at], div(valueAt(evaluator, inverse), under));
            found += 1;
        }
    }
    return found === all.length - 1 && syndromes(out, parity).every((sum) => sum === 0) ? out : null;
}
