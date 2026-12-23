import Dexie, { type Table } from 'dexie';
import type { TerrainContourRow, TerrainMeta, TerrainTileRow } from './types';

/**
 * Terrain lives in its own database: the area format, its exports and its migrations stay as they
 * are, and a problem with these optional megabytes can never touch plans.
 */
export class TerrainDatabase extends Dexie {
    sets!: Table<TerrainMeta, string>;
    tiles!: Table<TerrainTileRow, string>;
    contours!: Table<TerrainContourRow, string>;

    constructor(name = 'as-tac-terrain') {
        super(name);
        // Schema changes: add a version here, never edit an old one.
        this.version(1).stores({ sets: 'areaId', tiles: 'id, areaId', contours: 'areaId' });
    }
}

export const terrainDb = new TerrainDatabase();

export function tileRowId(areaId: string, key: string): string {
    return `${areaId}|${key}`;
}
