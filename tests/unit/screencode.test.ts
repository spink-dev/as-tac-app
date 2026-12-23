import { describe, expect, it } from 'vitest';
import { FRAME_SIZE } from '../../src/core/relay/pages';
import { cellSize, decodeWall, EDGE, encodeTile, planWall, TILE, tileLayout, type Wall } from '../../src/core/screencode';

const frames = (count: number) => Array.from({ length: count }, (_, n) => Uint8Array.from({ length: FRAME_SIZE }, (_, i) => (i * 31 + n * 97 + ((i * i) >> 3)) & 255));

/** The wall as a camera would see it, turned by `angle`, `size` pixels per cell, without a screen or canvas. */
function photo(wall: Wall, content: readonly Uint8Array[], size: number, angle: number, hide?: (x: number, y: number) => boolean) {
    const tiles = content.map(encodeTile);
    const [w, h] = [wall.columns * TILE, wall.rows * TILE];
    const side = Math.ceil((Math.hypot(w, h) + 2 * EDGE) * size);
    const colour = [0, 1, 2].map(() => new Uint8Array(side * side).fill(235));
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    const toneAt = (x: number, y: number) => {
        const [nx, ny] = [Math.round(x / TILE), Math.round(y / TILE)];
        const far = Math.hypot(x - nx * TILE, y - ny * TILE);
        if (far < 4.6 && nx >= 0 && ny >= 0 && nx <= wall.columns && ny <= wall.rows) {
            return far < 1.5 || (far > 2.5 && far < 3.5) ? 7 : 0;
        }
        if (x < 0 || y < 0 || x >= w || y >= h) {
            return 0;
        }
        const cell = tileLayout.at[Math.floor(y % TILE)][Math.floor(x % TILE)];
        return cell < 0 ? 0 : tiles[Math.floor(y / TILE) * wall.columns + Math.floor(x / TILE)][cell];
    };
    for (let py = 0; py < side; py++) {
        for (let px = 0; px < side; px++) {
            const [dx, dy] = [(px + 0.5 - side / 2) / size, (py + 0.5 - side / 2) / size];
            const [x, y] = [dx * cos + dy * sin + w / 2, dy * cos - dx * sin + h / 2];
            const tone = hide?.(x, y) ? 7 : toneAt(x, y);
            colour.forEach((plane, c) => {
                plane[py * side + px] = tone & (1 << c) ? 20 : 235;
            });
        }
    }
    return { width: side, height: side, colour, data: colour[0].map((red, i) => (red * 77 + colour[1][i] * 150 + colour[2][i] * 29) >> 8) };
}
const same = (a: readonly Uint8Array[], b: readonly Uint8Array[]) => expect(a.map((frame) => frame.join()).sort()).toEqual(b.map((frame) => frame.join()).sort());

describe('code across the whole screen', () => {
    it('carries one frame of the round code per tile', () => {
        expect(tileLayout.capacity).toBeGreaterThanOrEqual(FRAME_SIZE);
    });
    it.each([0.05, Math.PI / 2, Math.PI + 0.1])('is read turned by %f, without knowing its size', (angle) => {
        const wall = { columns: 3, rows: 2 };
        const content = frames(6);
        const reading = decodeWall(photo(wall, content, 5, angle));
        expect(reading.seen).toBe(6);
        same(reading.frames, content);
    });
    it('gives the other tiles when one is covered', () => {
        const content = frames(6);
        same(decodeWall(photo({ columns: 3, rows: 2 }, content, 5, 0.03, (x, y) => x > TILE + 8 && x < 2 * TILE - 8 && y > 8 && y < TILE - 8)).frames, content.filter((_, n) => n !== 1));
    });
    it('finds nothing in noise', () => {
        let state = 9;
        const noise = () => Uint8Array.from({ length: 400 * 400 }, () => (state = (state * 1103515245 + 12345) % 2147483648) >> 16 & 255);
        const colour = [noise(), noise(), noise()];
        expect(decodeWall({ width: 400, height: 400, colour, data: colour[1] })).toEqual({ seen: 0, frames: [] });
    });
    it('fits every screen, with more tiles when finer', () => {
        for (const [width, height] of [[390, 760], [1440, 850], [1024, 768], [320, 500]]) {
            const count = (['coarse', 'normal', 'fine'] as const).map((fineness) => {
                const wall = planWall(width, height, fineness);
                const cell = cellSize(width, height, wall);
                expect(wall.columns * TILE * cell).toBeLessThan(width);
                expect(wall.rows * TILE * cell).toBeLessThan(height);
                return wall.columns * wall.rows;
            });
            expect(count[0]).toBeLessThan(count[1]);
            expect(count[1]).toBeLessThan(count[2]);
        }
    });
});
