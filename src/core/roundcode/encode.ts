import { crc32, fixedTones, FORMATS, layoutOf, MARGIN, MASK_SEED, noiseBits, type RoundFormat, type RoundLayout, type RoundLook } from './layout';
import { addParity } from './reedSolomon';

export interface RoundCode {
    layout: RoundLayout;
    look: RoundLook;
    /** One per cell of the layout. Bit 0 (red), 1 (green) and 2 (blue) take that light away; black and white codes use 0 and 7. */
    bits: Uint8Array;
}

/** Without a format the smallest black and white one that fits; colour only when asked for. */
export function encodeRound(content: Uint8Array, look: RoundLook = 'lines', format?: RoundFormat): RoundCode {
    const fits = format ? [format] : FORMATS.filter((item) => !item.colour);
    const layout = fits.map((item) => layoutOf(item, look)).find((item) => item.capacity >= content.length);
    if (!layout) {
        throw new Error('round-too-large');
    }
    return { layout, look, bits: fillCells(content, layout) };
}

/** Content with length, checksum and repair as one tone per cell of the layout. */
export function fillCells(content: Uint8Array, layout: RoundLayout): Uint8Array {
    const framed = new Uint8Array(layout.capacity + 6);
    framed[0] = content.length >>> 8;
    framed[1] = content.length & 255;
    framed.set(content, 2);
    new DataView(framed.buffer).setUint32(framed.length - 4, crc32(framed.subarray(0, framed.length - 4)));
    let from = 0;
    const words = layout.blocks.map(({ length, parity }) => {
        from += length - parity;
        return addParity(framed.subarray(from - length + parity, from), parity);
    });
    const bits = new Uint8Array(layout.cells.length);
    const all = layout.planes === 3 ? 1 : 7;
    bits.set(fixedTones(layout));
    const cells = bits.length - layout.start;
    const mask = noiseBits(cells * layout.planes, MASK_SEED);
    for (let i = 0; i < mask.length; i++) {
        const n = i >> 3;
        // Neighbouring bytes belong to different blocks, so a reflection is shared between them.
        const byte = n < layout.bytes ? words[words.length - 1 - (n % words.length)][Math.floor(n / words.length)] : 0;
        bits[layout.start + (i % cells)] |= (((byte >> (7 - (i & 7))) & 1) ^ mask[i]) * (all << Math.floor(i / cells));
    }
    return bits;
}

const LOGO: [number, number][][] = [
    [[5, 36], [22, 4], [30, 4], [21, 21], [33, 21], [38, 30], [16, 30], [13, 36]],
    [[32, 7], [44, 36], [33, 36], [29, 27], [37, 27], [27, 7]],
];
/** White without the light that the bits take away. */
const COLOURS = Array.from({ length: 8 }, (_, tone) => `#${[1, 2, 4].map((bit) => (tone & bit ? '00' : 'ff')).join('')}`);
const fixed = (n: number) => n.toFixed(3).replace(/\.?0+$/, '');

export interface RoundDrawing {
    /** Half the side of the square picture, in cells; the origin is the centre. */
    size: number;
    /** Lines with round ends for each of the eight colours (index: the light that is missing). */
    lines: { path: string; tone: number }[];
    width: number;
    marks: readonly [number, number][];
    logo: string;
}
export interface RoundColours {
    ink?: string;
    paper?: string;
    /** Only for the logo. */
    accent?: string;
}

function drawing(code: RoundCode): RoundDrawing {
    const { layout: { cells, at, marks, format }, look, bits } = code;
    const width = look === 'dots' ? 0.86 : 0.8;
    const dark = (ring: number, index: number) => {
        const row = at[ring];
        const cell = row ? row[(index + row.length) % row.length] : -1;
        return cell >= 0 ? bits[cell] : 0;
    };
    const paths = new Array<string>(8).fill('');
    const point = (radius: number, turn: number) => `${fixed(radius * Math.sin(turn))} ${fixed(-radius * Math.cos(turn))}`;
    cells.forEach(({ ring, index, of, radius, x, y }, i) => {
        const tone = bits[i];
        if (!tone) {
            return;
        }
        if (look === 'rays') {
            if (at[ring - 1]?.length === of && dark(ring - 1, index) === tone) {
                return;
            }
            let end = ring;
            while (at[end + 1]?.length === of && dark(end + 1, index) === tone) {
                end += 1;
            }
            const turn = ((index + 0.5) / of) * 2 * Math.PI;
            paths[tone] += `M${point(radius, turn)}L${point(radius + end - ring + 0.001, turn)}`;
            return;
        }
        if (look === 'dots') {
            paths[tone] += `M${fixed(x)} ${fixed(y)}h.001`;
            return;
        }
        if (dark(ring, index - 1) === tone) {
            return;
        }
        let end = index;
        while (dark(ring, end + 1) === tone && end - index < of) {
            end += 1;
        }
        const turns = [index + 0.5, end + 0.5].map((n) => (n / of) * 2 * Math.PI);
        paths[tone] += end === index ? `M${fixed(x)} ${fixed(y)}h.001` : `M${point(radius, turns[0])}A${radius} ${radius} 0 ${turns[1] - turns[0] > Math.PI ? 1 : 0} 1 ${point(radius, turns[1])}`;
    });
    const size = format.outer + MARGIN;
    const scale = (format.inner - 1.5) / 27;
    const logo = LOGO.map((shape) => `M${shape.map(([x, y]) => `${fixed((x - 24.5) * scale)} ${fixed((y - 20) * scale)}`).join('L')}Z`).join('');
    return { size, width, marks, logo, lines: paths.map((path, tone) => ({ path, tone })).filter(({ path }) => path) };
}

const colourOf = (tone: number, ink: string) => (tone === 7 ? ink : COLOURS[tone]);

/** The code as SVG: rings of dots and lines. */
export function roundSvg(code: RoundCode, { ink = '#000', paper = '#fff', accent = ink }: RoundColours = {}): string {
    const { size, width, marks, logo, lines } = drawing(code);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-size} ${-size} ${2 * size} ${2 * size}"><circle r="${size}" fill="${paper}"/>`
        + `<g fill="none" stroke-width="${width}" stroke-linecap="round">${lines.map(({ path, tone }) => `<path d="${path}" stroke="${colourOf(tone, ink)}"/>`).join('')}</g>`
        + marks.map(([x, y]) => `<g transform="translate(${fixed(x)} ${fixed(y)})"><circle r="1.5" fill="${ink}"/><circle r="3" fill="none" stroke="${ink}"/></g>`).join('')
        + `<path d="${logo}" fill="${accent}"/></svg>`;
}

/** The same on a canvas of `side` pixels; the paper is left transparent. */
export function drawRound(context: CanvasRenderingContext2D, side: number, code: RoundCode, { ink = '#000', accent = ink }: RoundColours = {}): void {
    const { size, width, marks, logo, lines } = drawing(code);
    const scale = side / (2 * size);
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, side, side);
    context.setTransform(scale, 0, 0, scale, side / 2, side / 2);
    context.lineCap = 'round';
    context.lineWidth = width;
    for (const { path, tone } of lines) {
        context.strokeStyle = colourOf(tone, ink);
        context.stroke(new Path2D(path));
    }
    context.fillStyle = context.strokeStyle = ink;
    context.lineWidth = 1;
    for (const [x, y] of marks) {
        context.beginPath();
        context.arc(x, y, 1.5, 0, 2 * Math.PI);
        context.fill();
        context.beginPath();
        context.arc(x, y, 3, 0, 2 * Math.PI);
        context.stroke();
    }
    context.fillStyle = accent;
    context.fill(new Path2D(logo));
}
