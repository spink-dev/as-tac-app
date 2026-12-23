import { MARK, PARITY, type Cell, type RoundLayout } from '../roundcode/layout';

/**
 * A code for the whole screen: a wall of equal square tiles with a round mark at every corner.
 * Neighbours share their marks. Each tile carries one frame with its own repair and checksum, so the
 * reader needs neither the size of the wall nor all of it.
 */
export const TILE = 59;
/** From the outer marks to the edge of the drawing. */
export const EDGE = MARK + 1.5;
const MARK_FREE = 4.6;
/** Fixed cells, spread over the tile: dark and light to recognise it, then all eight colours to learn them. */
const SYNC = 60;
const TONES = 66;
const BLOCKS = 6;

export const tileLayout: RoundLayout = (() => {
    const half = TILE / 2;
    const marks: [number, number][] = [[-half, -half], [half, -half], [half, half], [-half, half]];
    const all: Cell[] = [];
    for (let row = 0; row < TILE; row++) {
        for (let index = 0; index < TILE; index++) {
            const [x, y] = [index + 0.5 - half, row + 0.5 - half];
            if (marks.every(([mx, my]) => Math.hypot(x - mx, y - my) > MARK_FREE)) {
                all.push({ ring: row, index, of: TILE, radius: 0, x, y });
            }
        }
    }
    const start = SYNC + TONES;
    const chosen = new Set(Array.from({ length: start }, (_, i) => Math.floor(((i + 0.5) * all.length) / start)));
    const spread = [...chosen];
    // Every other one is for recognition, so both kinds cover the whole tile.
    const order = [...spread.filter((_, i) => i % 2 === 0), ...spread.filter((_, i) => i % 2 === 1)];
    const cells = [...order.map((i) => all[i]), ...all.filter((_, i) => !chosen.has(i))];
    const at = Array.from({ length: TILE }, () => new Int32Array(TILE).fill(-1));
    cells.forEach(({ ring, index }, i) => {
        at[ring][index] = i;
    });
    const bytes = Math.floor(((cells.length - start) * 3) / 8);
    const parity = Math.round((bytes * PARITY) / BLOCKS / 2) * 2;
    return {
        format: { name: 'tile', inner: 0, outer: half, colour: true }, rays: false, cells, sync: SYNC, start, at, marks, bytes,
        blocks: Array.from({ length: BLOCKS }, (_, i) => ({ length: Math.floor((bytes + i) / BLOCKS), parity })),
        capacity: bytes - BLOCKS * parity - 6, planes: 3,
    };
})();

export interface Wall {
    columns: number;
    rows: number;
}

/** Camera pixels per cell the wall is planned for, with a 1920 x 1080 picture held the way of the screen. */
export const FINENESS = { fine: 4, normal: 5, coarse: 7 } as const;
export type Fineness = keyof typeof FINENESS;

/** As many tiles as such a camera can still tell apart when the screen fills most of its picture. */
export function planWall(width: number, height: number, fineness: Fineness = 'normal'): Wall {
    const long = Math.max(width, height);
    const short = Math.min(width, height);
    const camera = 0.92 * Math.min(1920 / long, 1080 / short);
    let best: Wall = { columns: 1, rows: 1 };
    for (let columns = 1; columns <= 12; columns++) {
        for (let rows = 1; rows <= 12; rows++) {
            if (cellSize(width, height, { columns, rows }) * camera >= FINENESS[fineness] && columns * rows > best.columns * best.rows) {
                best = { columns, rows };
            }
        }
    }
    return best;
}

/** Side of a cell when the wall fills the area. */
export function cellSize(width: number, height: number, { columns, rows }: Wall): number {
    return Math.min(width / (columns * TILE + 2 * EDGE), height / (rows * TILE + 2 * EDGE));
}
