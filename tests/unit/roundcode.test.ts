import { describe, expect, it } from 'vitest';
import { decodeRound, encodeRound, FORMATS, layoutOf, roundSvg, type RoundCode, type RoundLook } from '../../src/core/roundcode';
import { addParity, repair } from '../../src/core/roundcode/reedSolomon';

let state = 99;
const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
const bytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(random() * 256));

const MIX = [[0.78, 0.18, 0.04], [0.14, 0.72, 0.14], [0.04, 0.24, 0.72]];

/** A photo of the code: turned, tilted, unevenly lit, a little noisy. `mirror` swaps left and right. */
function photo({ layout, bits }: RoundCode, { turn = 0, tilt = 0, mirror = false, mix = MIX } = {}) {
    const side = 700;
    const { cells, marks, format } = layout;
    const near = new Map<string, number[]>();
    const key = (x: number, y: number) => `${Math.floor(x)},${Math.floor(y)}`;
    cells.forEach(({ x, y }, i) => {
        if (bits[i]) {
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const k = key(x + dx, y + dy);
                    near.set(k, [...(near.get(k) ?? []), i]);
                }
            }
        }
    });
    const data = new Uint8Array(side * side);
    const colour = [0, 1, 2].map(() => new Uint8Array(side * side));
    const scale = (2.5 * format.outer) / side;
    for (let py = 0; py < side; py++) {
        for (let px = 0; px < side; px++) {
            const u = (px - side / 2) * scale * (mirror ? -1 : 1);
            const v = (py - side / 2) * scale;
            const depth = 1 + (tilt * v) / (2.5 * format.outer);
            const x = (u * Math.cos(turn) + v * Math.sin(turn)) / depth;
            const y = (v * Math.cos(turn) - u * Math.sin(turn)) / depth;
            const cell = near.get(key(x, y))?.find((i) => Math.hypot(cells[i].x - x, cells[i].y - y) < 0.42);
            const mark = marks.some(([mx, my]) => {
                const far = Math.hypot(mx - x, my - y);
                return far < 1.5 || (far > 2.5 && far < 3.5);
            });
            const tone = mark ? 7 : cell === undefined ? 0 : bits[cell];
            const light = 0.6 + (0.4 * px) / side;
            const screen = [1, 2, 4].map((bit) => (tone & bit ? 0.02 : 0.75) * light);
            // Every sensor colour also sees some of the others.
            mix.forEach((share, p) => {
                const seen = share[0] * screen[0] + share[1] * screen[1] + share[2] * screen[2];
                colour[p][py * side + px] = 255 * seen ** (1 / 2.2) + random() * 12;
            });
            data[py * side + px] = 0.3 * colour[0][py * side + px] + 0.6 * colour[1][py * side + px] + 0.1 * colour[2][py * side + px];
        }
    }
    return { data, colour, width: side, height: side };
}

describe('repair bytes', () => {
    it('mend errors and gaps up to the limit', () => {
        for (let run = 0; run < 300; run++) {
            const parity = 2 * (1 + Math.floor(random() * 30));
            const word = addParity(bytes(10 + Math.floor(random() * (244 - parity))), parity);
            const gaps = Math.floor(random() * (parity + 1));
            const errors = Math.floor((parity - gaps) / 2);
            const places = Array.from(word.keys()).sort(() => random() - 0.5).slice(0, gaps + errors);
            const broken = word.slice();
            places.forEach((at) => {
                broken[at] ^= 1 + Math.floor(random() * 255);
            });
            expect(repair(broken, parity, places.slice(0, gaps))).toEqual(word);
        }
    });
});

describe('round code', () => {
    it.each(['lines', 'dots', 'rays'] as RoundLook[])('reads every size back exactly: %s', (look) => {
        for (const format of FORMATS.slice(0, 3)) {
            const content = bytes(layoutOf(format, look).capacity);
            expect(decodeRound(photo(encodeRound(content, look, format)))).toEqual({ seen: true, content });
        }
    });

    it('reads three bits per dot from a colour code, and refuses it without the colours', () => {
        for (const format of FORMATS.filter((item) => item.colour)) {
            const content = bytes(layoutOf(format, 'lines').capacity);
            const picture = photo(encodeRound(content, 'lines', format), { turn: 0.5, tilt: 0.15 });
            expect(decodeRound(picture).content).toEqual(content);
            expect(decodeRound({ ...picture, colour: undefined }).content).toBeNull();
        }
    });

    it('learns the colours of a camera that mixes them badly', () => {
        const format = FORMATS.find((item) => item.colour)!;
        const content = bytes(layoutOf(format, 'lines').capacity);
        const mix = [[0.5, 0.3, 0.06], [0.24, 0.56, 0.12], [0.06, 0.34, 0.34]];
        expect(decodeRound(photo(encodeRound(content, 'lines', format), { mix })).content).toEqual(content);
    });

    it('reads turned and tilted, in any direction', () => {
        const content = bytes(300);
        for (const turn of [0.4, 1.7, 3.1, 4.6]) {
            expect(decodeRound(photo(encodeRound(content), { turn, tilt: 0.3 })).content).toEqual(content);
        }
    });

    it('mends covered cells, and gives nothing when too much is gone', () => {
        const content = bytes(300);
        const code = encodeRound(content);
        const spoil = (share: number) => ({ ...code, bits: code.bits.map((bit, i) => (i > code.layout.sync && random() < share ? 7 - bit : bit)) });
        expect(decodeRound(photo(spoil(0.01))).content).toEqual(content);
        expect(decodeRound(photo(spoil(0.2)))).toEqual({ seen: true, content: null });
    });

    it('does not take a mirrored code, noise or an empty picture for content', () => {
        expect(decodeRound(photo(encodeRound(bytes(300)), { mirror: true })).content).toBeNull();
        expect(decodeRound({ data: bytes(400 * 400), width: 400, height: 400 })).toEqual({ seen: false, content: null });
        expect(decodeRound({ data: new Uint8Array(400 * 400), width: 400, height: 400 })).toEqual({ seen: false, content: null });
    });

    it('takes the smallest size that fits and refuses what fits none', () => {
        expect(encodeRound(bytes(40)).layout.format.name).toBe('S');
        expect(encodeRound(bytes(300)).layout.format.name).toBe('M');
        expect(() => encodeRound(bytes(5000))).toThrow('round-too-large');
        expect(encodeRound(new Uint8Array(0)).layout.format.name).toBe('S');
    });

    it('draws the data and four marks', () => {
        const svg = roundSvg(encodeRound(bytes(40)), { accent: '#b5430f' });
        expect(svg.match(/<g transform/g)).toHaveLength(4);
        expect(svg).not.toContain('NaN');
        expect(svg.match(/#b5430f/g)).toHaveLength(1);
    });
});
