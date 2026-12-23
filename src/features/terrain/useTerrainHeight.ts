import { useEffect, useState } from 'react';
import { useProject } from '../../core/store/project';
import type { LngLat } from '../../core/model/schema';
import { heightReader, usableTerrain, useTerrain } from '../../core/terrain/store';
import type { HeightSample } from '../../core/terrain/sample';

/** Height as shown everywhere: decimetres where the data carries them, «~» for the coarse model. */
export function formatHeight(sample: HeightSample): string {
    return sample.z >= 14 ? `${sample.h.toFixed(1)} m` : `~${Math.round(sample.h)} m`;
}

/**
 * Ground height at a point of the open plan's area, e.g. «73.4 m»; null without stored terrain.
 * Reads one point at a time and always finishes with the newest, however fast the pointer moves.
 */
export function useTerrainHeight(point: LngLat | null): string | null {
    const areaId = useProject((state) => state.project?.areaId ?? null);
    const revision = useTerrain((state) => (areaId ? usableTerrain(state.sets[areaId])?.revision ?? null : null));
    const [height, setHeight] = useState<string | null>(null);
    const lng = point?.[0] ?? null;
    const lat = point?.[1] ?? null;
    useEffect(() => {
        if (!areaId || !revision || lng === null || lat === null) {
            setHeight(null);
            return;
        }
        let alive = true;
        heightReader(areaId, [[lng, lat]]).then((read) => read([lng, lat]), () => null).then((sample) => {
            if (alive) {
                setHeight(sample ? formatHeight(sample) : null);
            }
        });
        return () => {
            alive = false;
        };
    }, [areaId, revision, lng, lat]);
    return height;
}
