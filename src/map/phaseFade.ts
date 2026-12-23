import type { Map as MlMap } from 'maplibre-gl';
import type { PlanCollections } from './planFeatures';
import { PLAN_KEYS, planSource, setPlanData, shownPlanData } from './planLayers';

/**
 * Fade between two briefing phases: what leaves fades out, what is new fades in, and what is in both
 * stays exactly where it is. No movement is ever suggested. Opacity runs through feature state, so
 * no source is parsed again while it plays.
 */
export const FADE_MS = 220;
/** Beyond this many changed features a fade costs more than it explains. */
const MAX_FADING = 1500;

type Key = keyof PlanCollections;
type Change = { key: Key; id: string };

export interface PhaseDiff {
    entering: Change[];
    leaving: Change[];
    /** The new phase plus everything on its way out. */
    union: PlanCollections;
}

const idOf = (feature: GeoJSON.Feature) => String(feature.properties?.id);
const idsOf = (collection: GeoJSON.FeatureCollection) => new Set(collection.features.map(idOf));

export function diffPhases(before: PlanCollections, next: PlanCollections): PhaseDiff {
    const entering: Change[] = [];
    const leaving: Change[] = [];
    const union = { ...next };
    for (const key of PLAN_KEYS) {
        const had = idsOf(before[key]);
        const has = idsOf(next[key]);
        has.forEach((id) => !had.has(id) && entering.push({ key, id }));
        const gone = before[key].features.filter((feature) => !has.has(idOf(feature)));
        new Set(gone.map(idOf)).forEach((id) => leaving.push({ key, id }));
        if (gone.length > 0) {
            union[key] = { ...next[key], features: [...gone, ...next[key].features] };
        }
    }
    return { entering, leaving, union };
}

interface FadeState {
    /** Features carrying a fade value; cleared as soon as they are shown normally again. */
    touched: Map<string, Change>;
    run: number;
}

const states = new WeakMap<MlMap, FadeState>();

function stateOf(map: MlMap): FadeState {
    let state = states.get(map);
    if (!state) {
        state = { touched: new Map(), run: 0 };
        states.set(map, state);
    }
    return state;
}

function setFade(map: MlMap, state: FadeState, changes: Change[], fade: number) {
    for (const change of changes) {
        state.touched.set(`${change.key}:${change.id}`, change);
        map.setFeatureState({ source: planSource(change.key), id: change.id }, { fade });
    }
}

/** Show a plan at once; a fade still running ends here. */
export function showPlanData(map: MlMap, collections: PlanCollections): Promise<void> {
    const state = stateOf(map);
    state.run++;
    if (state.touched.size > 0) {
        const present = Object.fromEntries(PLAN_KEYS.map((key) => [key, idsOf(collections[key])])) as Record<Key, Set<string>>;
        for (const [name, change] of state.touched) {
            // What just left stays invisible until its source is parsed again; it must not flash up.
            if (present[change.key].has(change.id)) {
                map.removeFeatureState({ source: planSource(change.key), id: change.id });
                state.touched.delete(name);
            }
        }
    }
    return setPlanData(map, collections);
}

export async function fadePlanData(map: MlMap, next: PlanCollections): Promise<void> {
    const before = shownPlanData(map);
    if (!before) {
        return showPlanData(map, next);
    }
    const { entering, leaving, union } = diffPhases(before, next);
    if (entering.length + leaving.length === 0 || entering.length + leaving.length > MAX_FADING) {
        return showPlanData(map, next);
    }
    const state = stateOf(map);
    const loaded = showPlanData(map, union);
    const run = state.run;
    setFade(map, state, entering, 0);
    setFade(map, state, leaving, 1);
    await Promise.race([loaded, new Promise((resolve) => window.setTimeout(resolve, 250))]);
    let start = 0;
    const step = (now: number) => {
        // A newer render, or the map is gone.
        if (state.run !== run || !map.getSource('plan-points')) {
            return;
        }
        start ||= now;
        const k = Math.min(1, (now - start) / FADE_MS);
        const eased = 1 - (1 - k) ** 3;
        setFade(map, state, entering, eased);
        setFade(map, state, leaving, 1 - eased);
        if (k < 1) {
            requestAnimationFrame(step);
        } else {
            void showPlanData(map, next);
        }
    };
    requestAnimationFrame(step);
}
