import { crc32, FORMATS, layoutOf, MARGIN, noiseBits, type RoundFormat, type RoundLayout, type RoundLook } from './layout';
import { addParity } from './reedSolomon';

export interface RoundCode {
    layout: RoundLayout;
    look: RoundLook;
    /** One per cell of the layout, 1 is dark. */
    bits: Uint8Array;
}

export const SYNC_SEED = 0x5ac7ac;
export const MASK_SEED = 0x1f2e3d;

export function encodeRound(content: Uint8Array, look: RoundLook = 'lines', format?: RoundFormat): RoundCode {
    const fits = format ? [format] : FORMATS;
    const layout = fits.map((item) => layoutOf(item, look)).find((item) => item.capacity >= content.length);
    if (!layout) {
        throw new Error('round-too-large');
    }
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
    bits.set(noiseBits(layout.sync, SYNC_SEED));
    const mask = noiseBits(bits.length - layout.sync, MASK_SEED);
    for (let i = 0; i < mask.length; i++) {
        const n = i >> 3;
        // Neighbouring bytes belong to different blocks, so a reflection is shared between them.
        const byte = n < layout.bytes ? words[words.length - 1 - (n % words.length)][Math.floor(n / words.length)] : 0;
        bits[layout.sync + i] = ((byte >> (7 - (i & 7))) & 1) ^ mask[i];
    }
    return { layout, look, bits };
}

const LOGO: [number, number][][] = [
    [[5, 36], [22, 4], [30, 4], [21, 21], [33, 21], [38, 30], [16, 30], [13, 36]],
    [[32, 7], [44, 36], [33, 36], [29, 27], [37, 27], [27, 7]],
];
const fixed = (n: number) => n.toFixed(3).replace(/\.?0+$/, '');

/** The code as SVG: rings of dots and lines, `ink` for the data, `accent` only for the logo and its ring. */
export function roundSvg(code: RoundCode, { ink = '#000', paper = '#fff', accent = ink }: { ink?: string; paper?: string; accent?: string } = {}): string {
    const { layout: { cells, at, marks, format }, look, bits } = code;
    const width = look === 'dots' ? 0.86 : 0.8;
    const dark = (ring: number, index: number) => {
        const row = at[ring];
        const cell = row ? row[(index + row.length) % row.length] : -1;
        return cell >= 0 && bits[cell] === 1;
    };
    const point = (radius: number, turn: number) => `${fixed(radius * Math.sin(turn))} ${fixed(-radius * Math.cos(turn))}`;
    let path = '';
    cells.forEach(({ ring, index, of, radius, x, y }, i) => {
        if (!bits[i]) {
            return;
        }
        if (look === 'rays') {
            if (at[ring - 1]?.length === of && dark(ring - 1, index)) {
                return;
            }
            let end = ring;
            while (at[end + 1]?.length === of && dark(end + 1, index)) {
                end += 1;
            }
            const turn = ((index + 0.5) / of) * 2 * Math.PI;
            path += `M${point(radius, turn)}L${point(radius + end - ring + 0.001, turn)}`;
            return;
        }
        if (look === 'dots') {
            path += `M${fixed(x)} ${fixed(y)}h.001`;
            return;
        }
        if (dark(ring, index - 1)) {
            return;
        }
        let end = index;
        while (dark(ring, end + 1) && end - index < of) {
            end += 1;
        }
        const turns = [index + 0.5, end + 0.5].map((n) => (n / of) * 2 * Math.PI);
        path += end === index ? `M${fixed(x)} ${fixed(y)}h.001` : `M${point(radius, turns[0])}A${radius} ${radius} 0 ${turns[1] - turns[0] > Math.PI ? 1 : 0} 1 ${point(radius, turns[1])}`;
    });
    const size = format.outer + MARGIN;
    const scale = (format.inner - 1.5) / 27;
    const logo = LOGO.map((shape) => `M${shape.map(([x, y]) => `${fixed((x - 24.5) * scale)} ${fixed((y - 20) * scale)}`).join('L')}Z`).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-size} ${-size} ${2 * size} ${2 * size}"><circle r="${size}" fill="${paper}"/>`
        + `<path d="${path}" fill="none" stroke="${ink}" stroke-width="${width}" stroke-linecap="round"/>`
        + marks.map(([x, y]) => `<g transform="translate(${fixed(x)} ${fixed(y)})"><circle r="1.5" fill="${ink}"/><circle r="3" fill="none" stroke="${ink}"/></g>`).join('')
        + `<path d="${logo}" fill="${accent}"/></svg>`;
}
