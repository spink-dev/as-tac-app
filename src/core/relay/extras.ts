import { parcelUse, sameSection, storeAreaParcel, type AreaParcel } from '../areas/parcel';
import { hasArea } from '../areas/store';
import type { AreaMeta } from '../areas/types';
import type { Bounds } from '../geo/geo';
import { checkTerrain, findTerrainArea, hasAsFine, storeTerrain, type TerrainParcel } from '../terrain/transfer';

/** What came along with a plan, or without one. */
export interface Extras {
    area: AreaParcel | null;
    terrain: TerrainParcel | null;
}

export interface ExtrasOffer extends Extras {
    /** `have`: the same or more is already here. */
    map: 'new' | 'more' | 'have' | null;
    ground: 'new' | 'have' | 'no-map' | null;
    useful: boolean;
}

export async function lookAtExtras({ area, terrain }: Extras): Promise<ExtrasOffer> {
    const map = area ? parcelUse(await hasArea(area.head.id), area.head) : null;
    let ground: ExtrasOffer['ground'] = null;
    if (terrain) {
        const arrives = area && map !== 'have' && sameSection(area.head.bounds, terrain.head.bounds) ? { id: area.head.id, bounds: area.head.bounds as Bounds } : null;
        const target = arrives ?? await findTerrainArea(terrain.head);
        ground = !target ? 'no-map' : await hasAsFine(target, terrain.head) ? 'have' : 'new';
    }
    return { area, terrain, map, ground, useful: map === 'new' || map === 'more' || ground === 'new' };
}

export interface ExtrasTaken {
    map: AreaMeta | null;
    ground: boolean;
}

/** Looks again at this moment, checks everything, and only then stores: first the map, then the ground that needs it. */
export async function takeExtras(extras: Extras): Promise<ExtrasTaken> {
    const offer = await lookAtExtras(extras);
    const tiles = offer.ground === 'new' ? await checkTerrain(extras.terrain!) : null;
    const map = extras.area && (offer.map === 'new' || offer.map === 'more') ? await storeAreaParcel(extras.area) : null;
    if (tiles) {
        const target = await findTerrainArea(extras.terrain!.head);
        if (!target) {
            throw new Error('terrain-other-area');
        }
        await storeTerrain(target, extras.terrain!, tiles);
    }
    if (map && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('as-tac:library-changed'));
    }
    return { map, ground: tiles !== null };
}
