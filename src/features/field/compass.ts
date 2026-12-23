import { create } from 'zustand';
import type { LngLat } from '../../core/model/schema';
import { magneticToTrue } from '../../core/geo/north';
import { iosScreenHeading, isCompassValid, screenHeading, shouldEmit, smoothAngle, wrap360 } from './logic';

/**
 * Device compass. Only north-referenced sources are shown as a heading; a relative gyro heading is
 * never presented as north. Both sources are MAGNETIC and are corrected to true north here:
 * iOS `webkitCompassHeading`, and `deviceorientationabsolute`, which Chromium feeds from Android's
 * rotation vector sensor ("Y points towards magnetic north", Android SensorEvent reference; the
 * W3C note names the same sensor). Whether a given phone model already corrects it needs a check
 * on that device.
 */
interface CompassState {
    active: boolean;
    /** True heading of the top of the screen, or null while there is no usable reading. */
    heading: number | null;
    /** The same as a hand compass would show it. */
    magnetic: number | null;
    /** Degrees, iOS only. Null where the browser does not say. */
    accuracy: number | null;
    source: 'ios' | 'absolute' | null;
    /** Why an active compass shows no heading: needs calibration, or sends nothing any more. */
    problem: 'invalid' | 'silent' | null;
    permission: 'unknown' | 'granted' | 'denied' | 'unsupported';
    headingUp: boolean;
}

export const useCompass = create<CompassState>(() => ({ active: false, heading: null, magnetic: null, accuracy: null, source: null, problem: null, permission: 'unknown', headingUp: false }));

type OrientationEvent = DeviceOrientationEvent & { webkitCompassHeading?: number; webkitCompassAccuracy?: number };
type PermissionApi = { requestPermission?: () => Promise<'granted' | 'denied'> };

/**
 * A heading older than this is dropped. Not shorter: Chromium leaves out readings that did not
 * change, so a phone lying still may be silent for a moment although its heading is right.
 */
const EXPIRE_MS = 6000;

let listening: { type: string; fn: (event: Event) => void }[] = [];
let smoothed: number | null = null;
let lastEventAt = 0;
let lastEmitAt = 0;
/** Any north-referenced event since the start, also an invalid one: the sensor exists. */
let heard = false;
/** Bumped by every start/stop, so a start that resolves after a stop never attaches a listener. */
let generation = 0;
let probe = 0;
let watchdog = 0;

/** Where the declination is taken; set by the GPS module (own position, else the map centre). */
let place: () => LngLat | null = () => null;
export function setCompassPlace(fn: () => LngLat | null) {
    place = fn;
}

function screenAngle(): number {
    const angle = screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0;
    return Number(angle) || 0;
}

function dropHeading(problem: 'invalid' | 'silent', accuracy: number | null = null) {
    smoothed = null;
    const state = useCompass.getState();
    if (state.heading !== null || state.problem !== problem) {
        useCompass.setState({ heading: null, magnetic: null, accuracy, problem });
    }
}

function update(magnetic: number, accuracy: number | null, source: 'ios' | 'absolute') {
    const now = performance.now();
    const dt = now - lastEventAt;
    lastEventAt = now;
    heard = true;
    if (!isCompassValid(accuracy)) {
        dropHeading('invalid', accuracy);
        return;
    }
    smoothed = smoothAngle(smoothed, magnetic, dt);
    const state = useCompass.getState();
    const accuracyMoved = Math.abs((state.accuracy ?? 0) - (accuracy ?? 0)) >= 5 && now - lastEmitAt >= 100;
    if (shouldEmit(state.magnetic, smoothed, now - lastEmitAt) || accuracyMoved) {
        lastEmitAt = now;
        const at = place();
        useCompass.setState({ magnetic: smoothed, heading: at ? magneticToTrue(smoothed, at) : wrap360(smoothed), accuracy, source, problem: null });
    }
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const onIos = (event: Event) => {
    const e = event as OrientationEvent;
    if (finite(e.webkitCompassHeading)) {
        update(iosScreenHeading(e.webkitCompassHeading, finite(e.beta) ? e.beta : null, finite(e.gamma) ? e.gamma : null, screenAngle()), finite(e.webkitCompassAccuracy) ? e.webkitCompassAccuracy : null, 'ios');
    }
};

const onAbsolute = (event: Event) => {
    const e = event as OrientationEvent;
    if (e.absolute && finite(e.alpha)) {
        update(screenHeading(e.alpha, finite(e.beta) ? e.beta : 0, finite(e.gamma) ? e.gamma : 0, screenAngle()), null, 'absolute');
    }
};

const onHidden = () => {
    if (document.hidden && useCompass.getState().active) {
        dropHeading('silent');
    }
};

/**
 * Must be called from a user gesture (iOS permission prompt). Resolves false when the sensor
 * is missing or not allowed; `onSilent` runs if no north-referenced event arrives in 3 s
 * (desktop without sensors, or a browser that only offers relative orientation).
 */
export async function startCompass(onSilent?: () => void): Promise<boolean> {
    if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) {
        useCompass.setState({ permission: 'unsupported' });
        return false;
    }
    const token = ++generation;
    const api = DeviceOrientationEvent as unknown as PermissionApi;
    if (typeof api.requestPermission === 'function') {
        const result = await api.requestPermission().catch(() => 'denied' as const);
        if (result !== 'granted') {
            useCompass.setState({ permission: 'denied' });
            return false;
        }
    }
    if (token !== generation) {
        // Stopped (workspace closed) while the permission prompt was open.
        return false;
    }
    detach();
    smoothed = null;
    heard = false;
    lastEventAt = performance.now();
    lastEmitAt = 0;
    const absolute = 'ondeviceorientationabsolute' in window;
    // Browsers that ask for permission (iOS) are read through `webkitCompassHeading`, also if they
    // gain the absolute event some day; each handler ignores events without its own north reading.
    listening = [];
    if (absolute) {
        listening.push({ type: 'deviceorientationabsolute', fn: onAbsolute });
    }
    if (!absolute || typeof api.requestPermission === 'function') {
        listening.push({ type: 'deviceorientation', fn: onIos });
    }
    listening.forEach(({ type, fn }) => window.addEventListener(type, fn));
    document.addEventListener('visibilitychange', onHidden);
    useCompass.setState({ active: true, permission: 'granted', heading: null, magnetic: null, accuracy: null, problem: null });
    probe = window.setTimeout(() => {
        if (token === generation && !heard) {
            stopCompass();
            useCompass.setState({ permission: 'unsupported' });
            onSilent?.();
        }
    }, 3000);
    watchdog = window.setInterval(() => {
        if (heard && performance.now() - lastEventAt > EXPIRE_MS) {
            dropHeading('silent');
        }
    }, 1000);
    return true;
}

function detach() {
    window.clearTimeout(probe);
    window.clearInterval(watchdog);
    document.removeEventListener('visibilitychange', onHidden);
    listening.forEach(({ type, fn }) => window.removeEventListener(type, fn));
    listening = [];
}

export function stopCompass() {
    generation += 1;
    detach();
    useCompass.setState({ active: false, heading: null, magnetic: null, accuracy: null, problem: null, headingUp: false });
}
