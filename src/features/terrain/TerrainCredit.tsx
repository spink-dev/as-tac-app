import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { usableTerrain, useTerrain } from '../../core/terrain/store';
import { creditText } from './terrainText';

/** Source line of the drawn ground, right above the OpenStreetMap credit. */
export function TerrainCredit() {
    const areaId = useProject((state) => state.project?.areaId ?? null);
    const meta = useTerrain((state) => (areaId ? usableTerrain(state.sets[areaId]) : null));
    const visible = useTerrain((state) => state.view.hillshade || state.view.contours);
    usePrefs((state) => state.locale);
    if (!meta || !visible) {
        return null;
    }
    return (
        <div className="terrain-credit" data-testid="terrain-credit">
            <span className="terrain-credit__long">{creditText(meta, true)}</span>
            <span className="terrain-credit__short">{creditText(meta, false)}</span>
        </div>
    );
}
