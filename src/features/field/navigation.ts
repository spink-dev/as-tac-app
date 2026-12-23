import { create } from 'zustand';
import type { Element, LngLat } from '../../core/model/schema';
import { distanceM } from '../../core/geo/geo';
import { useProject } from '../../core/store/project';
import { useUi } from '../../core/store/ui';
import { elementAnchor } from '../../map/planFeatures';
import { t } from '../../i18n';
import { useFieldData, type Spot } from './deviceData';
import { useGps } from './gps';
import { addSpeedSample, isArrived, routeProgress, smoothedSpeed, type Fix, type RouteProgress, type SpeedSample } from './logic';

/** Where the field navigation leads: a plan object (`ui.navTargetId`) or a remembered place. */
export type NavTarget = { key: string } & ({ kind: 'element'; element: Element; points: LngLat[] } | { kind: 'spot'; spot: Spot; points: LngLat[] });

interface NavState {
    spotId: string | null;
    /** The target the progress below belongs to. */
    key: string | null;
    route: RouteProgress | null;
    arrived: boolean;
    samples: SpeedSample[];
    speed: number | null;
}

const IDLE = { key: null, route: null, arrived: false };

export const useNav = create<NavState>(() => ({ spotId: null, ...IDLE, samples: [], speed: null }));

export function navTarget(): NavTarget | null {
    const { spotId } = useNav.getState();
    const spot = spotId ? useFieldData.getState().spots.find((s) => s.id === spotId) : undefined;
    if (spot) {
        return { key: `spot:${spot.id}`, kind: 'spot', spot, points: [spot.p] };
    }
    const id = useUi.getState().navTargetId;
    const element = id ? useProject.getState().project?.elements.find((e) => e.id === id) : undefined;
    return element ? { key: `element:${element.id}`, kind: 'element', element, points: element.kind === 'route' && element.points.length > 1 ? element.points : [elementAnchor(element)] } : null;
}

export function navigateToSpot(id: string) {
    useUi.getState().set({ navTargetId: null });
    useNav.setState({ spotId: id, ...IDLE });
    follow(useGps.getState().fix);
}

export function stopNavigation() {
    useUi.getState().set({ navTargetId: null });
    useNav.setState({ spotId: null, ...IDLE });
}

/** Accuracy of the way to the target: a place remembered with a coarse fix stays that coarse. */
export function targetAccuracy(target: NavTarget, own: number): number {
    return target.kind === 'spot' ? Math.max(own, target.spot.accuracy) : own;
}

/** Take one fix into account for the current target. */
function follow(fix: Fix | null) {
    const target = navTarget();
    if (!target) {
        if (useNav.getState().key !== null) {
            useNav.setState(IDLE);
        }
        return;
    }
    const state = useNav.getState();
    const same = state.key === target.key;
    if (!fix) {
        if (!same) {
            useNav.setState({ ...IDLE, key: target.key });
        }
        return;
    }
    // An edited route may have fewer points than the remembered progress.
    const prev = same && state.route && state.route.next < target.points.length ? state.route : null;
    const route = target.points.length > 1 ? routeProgress(fix.p, target.points, fix.accuracy, prev) : null;
    const arrived = route ? route.arrived : isArrived(distanceM(fix.p, target.points[0]), targetAccuracy(target, fix.accuracy), same && state.arrived);
    useNav.setState({ key: target.key, route, arrived });
}

export function installNavigation(): () => void {
    const unsub = [
        useGps.subscribe((state, prev) => {
            if (state.fix === prev.fix) {
                return;
            }
            if (state.fix) {
                const samples = addSpeedSample(useNav.getState().samples, state.fix);
                useNav.setState({ samples, speed: smoothedSpeed(samples) });
            } else {
                useNav.setState({ samples: [], speed: null });
            }
            follow(state.fix);
        }),
        useUi.subscribe((state, prev) => {
            if (state.navTargetId !== prev.navTargetId) {
                if (state.navTargetId) {
                    // A plan object replaces a remembered place as the target.
                    useNav.setState({ spotId: null });
                }
                follow(useGps.getState().fix);
            }
        }),
        useProject.subscribe((state, prev) => {
            if (state.project?.elements !== prev.project?.elements && useUi.getState().navTargetId) {
                follow(useGps.getState().fix);
            }
        }),
        useFieldData.subscribe((state, prev) => {
            if (state.spots !== prev.spots && useNav.getState().spotId && !navTarget()) {
                stopNavigation();
            }
        }),
    ];
    return () => {
        unsub.forEach((fn) => fn());
        useNav.setState({ spotId: null, ...IDLE, samples: [], speed: null });
    };
}

export function spotName(spot: Pick<Spot, 'kind'>): string {
    return t(spot.kind === 'car' ? 'field.spotCar' : spot.kind === 'camp' ? 'field.spotCamp' : 'field.spotItem');
}
