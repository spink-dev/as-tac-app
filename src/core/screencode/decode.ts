import { findMarks, halve, project, readCells, readLayout, refine, smooth, syncMatch, type GreyPicture, type Mark, type Projection } from '../roundcode/decode';
import { noiseBits, SYNC_SEED } from '../roundcode/layout';
import { TILE, tileLayout } from './layout';

export interface WallReading {
    /** Tiles recognised, and the content of those that could be read. */
    seen: number;
    frames: Uint8Array[];
}

type Node = Mark & { column: number; row: number; found: boolean };
const NEXT = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
const key = (column: number, row: number) => `${column},${row}`;

/** Points of a mark in cells, and whether they are dark. */
const POINTS = [[0, 1, 1], [0.9, 6, 1], [2, 8, 0], [3, 12, 1], [4.2, 12, 0]].flatMap(([radius, count, dark]) => Array.from({ length: count }, (_, i) => [radius * Math.cos((2 * Math.PI * i) / count), radius * Math.sin((2 * Math.PI * i) / count), dark]));
const DARK = POINTS.reduce((sum, [, , dark]) => sum + dark, 0) / POINTS.length;

/** How much the place looks like a mark, -1 to 1. */
function likeness({ data, width, height }: GreyPicture, x: number, y: number, cell: number): number {
    let [sum, squares, both] = [0, 0, 0];
    for (const [dx, dy, dark] of POINTS) {
        const px = Math.round(x + dx * cell);
        const py = Math.round(y + dy * cell);
        const value = px >= 0 && py >= 0 && px < width && py < height ? data[py * width + px] : 128;
        sum += value;
        squares += value * value;
        both += value * (DARK - dark);
    }
    const spread = squares - (sum * sum) / POINTS.length;
    return spread > 0 ? both / Math.sqrt(spread * POINTS.length * DARK * (1 - DARK)) : 0;
}

/** Looks for a mark around the place where it should be. */
function search(picture: GreyPicture, x: number, y: number, cell: number): Mark | null {
    let best = { x, y, score: 0 };
    for (const [reach, step] of [[4, 0.6], [0.6, 0.2]]) {
        const { x: cx, y: cy } = best;
        for (let dy = -reach; dy <= reach; dy += step) {
            for (let dx = -reach; dx <= reach; dx += step) {
                const score = likeness(picture, cx + dx * cell, cy + dy * cell, cell);
                if (score > best.score) {
                    best = { x: cx + dx * cell, y: cy + dy * cell, score };
                }
            }
        }
    }
    if (best.score < 0.6) {
        return null;
    }
    const mark = { x: best.x, y: best.y, cell, hits: 1 };
    refine([mark], picture);
    return Math.hypot(mark.x - best.x, mark.y - best.y) < cell ? mark : { ...mark, x: best.x, y: best.y };
}

/** Puts the marks on a grid, starting from one and going from neighbour to neighbour; bends of the lens add up slowly enough. */
function mesh(picture: GreyPicture, marks: readonly Mark[], first: Mark): Map<string, Node> {
    const pitch = TILE * first.cell;
    const nearest = (x: number, y: number, reach: number) => {
        let best: Mark | null = null;
        let least = reach;
        for (const mark of marks) {
            const far = Math.hypot(mark.x - x, mark.y - y);
            if (far < least && mark.cell < 1.5 * first.cell && mark.cell > 0.67 * first.cell) {
                best = mark;
                least = far;
            }
        }
        return best;
    };
    const nodes = new Map<string, Node>();
    // The nearest mark at about the right distance gives the first direction.
    const side = marks.filter((mark) => mark !== first && Math.abs(Math.hypot(mark.x - first.x, mark.y - first.y) / pitch - 1) < 0.25)
        .sort((a, b) => Math.hypot(a.x - first.x, a.y - first.y) - Math.hypot(b.x - first.x, b.y - first.y))[0];
    if (!side) {
        return nodes;
    }
    const steps: [number, number][] = [[side.x - first.x, side.y - first.y], [first.y - side.y, side.x - first.x]];
    nodes.set(key(0, 0), { ...first, column: 0, row: 0, found: true });
    const queue: { node: Node; steps: [number, number][] }[] = [{ node: nodes.get(key(0, 0))!, steps }];
    for (let at = 0; at < queue.length; at++) {
        const { node, steps: own } = queue[at];
        for (const [dc, dr] of NEXT) {
            const place = key(node.column + dc, node.row + dr);
            const axis = dc ? 0 : 1;
            const sign = dc + dr;
            const [sx, sy] = own[axis];
            const x = node.x + sign * sx;
            const y = node.y + sign * sy;
            if (nodes.has(place) || x < 0 || y < 0 || x >= picture.width || y >= picture.height) {
                continue;
            }
            // Most marks were not found on their own; from here it is clear where to look.
            const cell = Math.hypot(sx, sy) / TILE;
            const mark = nearest(x, y, 0.2 * pitch) ?? search(picture, x, y, cell);
            if (!mark) {
                continue;
            }
            const next: Node = { ...mark, column: node.column + dc, row: node.row + dr, found: true };
            nodes.set(place, next);
            const turned: [number, number][] = [own[0], own[1]];
            turned[axis] = [sign * (mark.x - node.x), sign * (mark.y - node.y)];
            queue.push({ node: next, steps: turned });
        }
    }
    return nodes;
}

/** A mark that was missed lies where its three neighbours of a tile say, give or take a cell. */
function complete(nodes: Map<string, Node>, picture: GreyPicture): void {
    for (const { column, row } of [...nodes.values()]) {
        for (const [dc, dr] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            const place = key(column + dc, row + dr);
            const a = nodes.get(key(column, row))!;
            const b = nodes.get(key(column + dc, row));
            const c = nodes.get(key(column, row + dr));
            if (nodes.has(place) || !b?.found || !c?.found || !a.found) {
                continue;
            }
            const guess: Node = { x: b.x + c.x - a.x, y: b.y + c.y - a.y, cell: a.cell, hits: 0, column: column + dc, row: row + dr, found: false };
            if (guess.x > 0 && guess.y > 0 && guess.x < picture.width && guess.y < picture.height) {
                refine([guess], picture);
                nodes.set(place, guess);
            }
        }
    }
}

const LEARN = 1200;
const sync = noiseBits(tileLayout.sync, SYNC_SEED);

/** Finds the tiles in a colour picture and reads each on its own. */
export function decodeWall(picture: GreyPicture, tries = 3): WallReading {
    let best: WallReading = { seen: 0, frames: [] };
    // `tries`: how many ways of smoothing to look for marks in.
    for (const reach of (picture.width * picture.height > 480_000 ? [-1, 1, 2] : [1, 0, 2]).slice(0, tries)) {
        const marks = findMarks(reach < 0 ? halve(picture) : smooth(picture, reach), 160);
        if (reach < 0) {
            for (const mark of marks) {
                mark.x = mark.x * 2 + 0.5;
                mark.y = mark.y * 2 + 0.5;
                mark.cell *= 2;
            }
        }
        if (marks.length < 3) {
            continue;
        }
        refine(marks, picture);
        const reading = readMarks(picture, marks);
        if (reading.seen > best.seen || reading.frames.length > best.frames.length) {
            best = reading;
        }
        if (best.seen) {
            break;
        }
    }
    return best;
}

function readMarks(picture: GreyPicture, all: readonly Mark[]): WallReading {
    // Real marks are met on every line through their dot, look-alikes in the data only on a few.
    const strength = (mark: Mark) => mark.hits / mark.cell;
    const marks = all.filter((mark) => strength(mark) > 0.5 * strength(all[Math.min(2, all.length - 1)]));
    let nodes = new Map<string, Node>();
    for (const first of marks.slice(0, 6)) {
        const grid = mesh(picture, marks, first);
        nodes = grid.size > nodes.size ? grid : nodes;
    }
    complete(nodes, picture);
    const tiles: Mark[][] = [];
    for (const { column, row } of nodes.values()) {
        const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([dc, dr]) => nodes.get(key(column + dc, row + dr)));
        if (corners.every((corner) => corner)) {
            tiles.push(corners as Mark[]);
        }
    }
    // All tiles are turned the same way, so the turn is decided together.
    const turns = [0, 1, 2, 3].map((turn) => tiles.map((tile) => {
        const projection = project(tileLayout.marks, tileLayout.marks.map((_, i) => tile[(i + turn) % 4]));
        const match = projection ? syncMatch(readCells(picture, projection, tileLayout, tileLayout.sync), sync) : 0;
        return { projection, match: Number.isFinite(match) ? match : 0 };
    }));
    const total = (turn: { match: number }[]) => turn.reduce((sum, { match }) => sum + match, 0);
    const right = turns.reduce((a, b) => (total(b) > total(a) ? b : a));
    const seen = right.filter(({ match, projection }) => projection && match > 0.45) as { projection: Projection; match: number }[];
    const frames = seen.map(({ projection }) => readLayout(picture, projection, tileLayout, LEARN)).filter((content) => content !== null);
    return { seen: seen.length, frames };
}
