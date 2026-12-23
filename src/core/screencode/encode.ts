import { fillCells } from '../roundcode/encode';
import { cellSize, TILE, tileLayout, type Wall } from './layout';

/** One tone per cell, as in the round code: bits take red, green and blue light away. */
export const encodeTile = (frame: Uint8Array): Uint8Array => fillCells(frame, tileLayout);

const COLOURS = Array.from({ length: 8 }, (_, tone) => `#${[1, 2, 4].map((bit) => (tone & bit ? '00' : 'ff')).join('')}`);

/** Fills the canvas with the wall, one frame per tile, row by row. */
export function drawWall(context: CanvasRenderingContext2D, wall: Wall, frames: readonly Uint8Array[], thick = 1): void {
    const { width, height } = context.canvas;
    const cell = cellSize(width, height, wall);
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, height);
    context.setTransform(cell, 0, 0, cell, (width - wall.columns * TILE * cell) / 2, (height - wall.rows * TILE * cell) / 2);
    const paths = COLOURS.map(() => new Path2D());
    frames.forEach((frame, n) => {
        const bits = encodeTile(frame);
        const left = (n % wall.columns) * TILE;
        const top = Math.floor(n / wall.columns) * TILE;
        tileLayout.at.forEach((row, y) => {
            for (let x = 0; x < TILE; x++) {
                const tone = row[x] < 0 ? 0 : bits[row[x]];
                if (!tone) {
                    continue;
                }
                let end = x;
                while (end + 1 < TILE && row[end + 1] >= 0 && bits[row[end + 1]] === tone) {
                    end += 1;
                }
                paths[tone].moveTo(left + x + 0.5, top + y + 0.5);
                paths[tone].lineTo(left + end + 0.501, top + y + 0.5);
                x = end;
            }
        });
    });
    context.lineCap = 'round';
    context.lineWidth = thick;
    paths.forEach((path, tone) => {
        if (tone) {
            context.strokeStyle = COLOURS[tone];
            context.stroke(path);
        }
    });
    context.fillStyle = context.strokeStyle = '#000';
    context.lineWidth = 1;
    for (let row = 0; row <= wall.rows; row++) {
        for (let column = 0; column <= wall.columns; column++) {
            for (const radius of [1.5, 3]) {
                context.beginPath();
                context.arc(column * TILE, row * TILE, radius, 0, 2 * Math.PI);
                if (radius === 3) {
                    context.stroke();
                } else {
                    context.fill();
                }
            }
        }
    }
}
