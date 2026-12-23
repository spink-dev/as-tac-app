import { create } from 'zustand';
import { LIMITS, type LngLat } from '../../core/model/schema';
import { mapRef, setViewSaveGuard, whenMapReady } from '../../map/MapView';
import type { MaplibreMap } from '../../map/engine';
import { mutate, useProject } from '../../core/store/project';
import { uid, nowIso } from '../../core/model/factory';
import { toast, useUi } from '../../core/store/ui';
import { onBeforeClose } from '../../core/store/route';
import { onBeforeUpdate } from '../../core/pwa';
import { formatDateTime, t } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { distanceM } from '../../core/geo/geo';
import { setCompassPlace, useCompass } from './compass';
import { keepOwnTrack, exportOwnTrack } from './ownTracks';
import { acceptFix, fitSections, formatSpan, isGap, STALE_MS, USABLE_ACCURACY_M, type Fix } from './logic';

/**
 * Own position, device-local only. Nothing here is written to the plan or sent to peers
 * unless the user explicitly saves a recorded path. While Streamer Safe or a briefing is
 * on, the position is hidden everywhere — including the camera (no follow, no locate).
 */
export type { Fix };

export interface TrackPoint {
    p: LngLat;
    t: string;
    acc: number;
}

/** A running recording, in memory only. A gap starts a new segment instead of inventing a line. */
export interface Recording {
    startedAt: string;
    segments: TrackPoint[][];
    /** Length of the latest gap in ms, and how many there were. */
    lastGapMs: number;
    gaps: number;
    /** Started in a view-only plan: the path stays outside the plan, also if the plan becomes editable meanwhile. */
    deviceOnly: boolean;
}

interface GpsState {
    active: boolean;
    follow: boolean;
    fix: Fix | null;
    error: 'denied' | 'unavailable' | 'timeout' | null;
    recording: Recording | null;
    /** Set when saving the recording was refused (read-only, limits); offers "discard". */
    saveFailed: boolean;
    now: number;
}

export const useGps = create<GpsState>(() => ({ active: false, follow: false, fix: null, error: null, recording: null, saveFailed: false, now: Date.now() }));

// A recording exists only in memory until it is stopped: an update (reload) would lose it.
let storing = 0;
onBeforeUpdate(() => (useGps.getState().recording || storing > 0 ? t('update.blockedRecording') : null));

let watchId: number | null = null;
/** Last point the camera was centred on by follow: a view around it is the own position. */
let followedAt: LngLat | null = null;
let resumeOnVisible = false;
let ticker = 0;
/** Last usable fix during a recording; tells standing still (no new point) from a real gap. */
let lastUsable: Fix | null = null;
/** The page was hidden since the last usable fix: nobody knows the way in between. */
let hiddenSince = false;

const MAX_TRACK_POINTS = 50000;

// The declination is taken at the own position, else at the map centre (it varies very slowly).
setCompassPlace(() => {
    const own = useGps.getState().fix?.p;
    if (own) {
        return own;
    }
    const center = mapRef.current?.getCenter();
    return center ? [center.lng, center.lat] : null;
});

export function recordedPoints(recording: Recording | null): number {
    return recording ? recording.segments.reduce((sum, segment) => sum + segment.length, 0) : 0;
}

export function isStale(fix: Fix | null, now = Date.now()): boolean {
    return !fix || now - fix.at > STALE_MS;
}

/** A fix that may be shown as "here": GPS on and fresh. */
export function liveFix(state = useGps.getState()): Fix | null {
    return state.active && state.fix && !isStale(state.fix, Math.max(state.now, Date.now())) ? state.fix : null;
}

/** Streamer Safe and briefings hide the own position (shared screens). */
export function positionHidden(): boolean {
    const ui = useUi.getState();
    return ui.streamer !== 'off' || ui.mode === 'briefing';
}

function followCamera(fix: Fix) {
    const map = mapRef.current;
    if (!map || positionHidden()) {
        return;
    }
    const compass = useCompass.getState();
    // Heading-up and follow in one camera move, so neither cancels the other.
    const bearing = compass.headingUp && compass.heading !== null ? compass.heading : map.getBearing();
    followedAt = fix.p;
    map.easeTo({ center: fix.p, bearing, duration: 400 });
}

/** The recording with this fix added: thinned by distance, split at gaps, never beyond the cap. */
function record(recording: Recording, fix: Fix): Recording {
    if (fix.accuracy > USABLE_ACCURACY_M || recordedPoints(recording) >= MAX_TRACK_POINTS) {
        return recording;
    }
    const silence = lastUsable ? fix.at - lastUsable.at : 0;
    const gap = lastUsable !== null && isGap(silence, distanceM(lastUsable.p, fix.p), fix.accuracy, hiddenSince);
    lastUsable = fix;
    hiddenSince = false;
    const point: TrackPoint = { p: fix.p, t: new Date(fix.at).toISOString(), acc: Math.round(fix.accuracy) };
    const { segments } = recording;
    const current = segments[segments.length - 1];
    if (gap && current) {
        toast(t('field.gap', { span: formatSpan(silence) }), { tone: 'warn' });
        return { ...recording, segments: [...segments, [point]], lastGapMs: silence, gaps: recording.gaps + 1 };
    }
    const last = current?.[current.length - 1];
    if (last && distanceM(last.p, fix.p) < Math.max(3, fix.accuracy / 3)) {
        return recording;
    }
    return { ...recording, segments: current ? [...segments.slice(0, -1), [...current, point]] : [[point]] };
}

function onPosition(position: GeolocationPosition) {
    const now = Date.now();
    const fix: Fix = {
        p: [position.coords.longitude, position.coords.latitude],
        accuracy: position.coords.accuracy,
        heading: Number.isFinite(position.coords.heading) ? position.coords.heading : null,
        speed: Number.isFinite(position.coords.speed) ? position.coords.speed : null,
        // A receiver clock ahead of the phone must not make a fix look fresh for longer.
        at: Math.min(position.timestamp || now, now),
    };
    const state = useGps.getState();
    if (!acceptFix(state.fix, fix)) {
        // Much worse than the recent one: keep that; it ages visibly and is replaced soon enough.
        useGps.setState({ error: null, now });
        return;
    }
    useGps.setState({ fix, error: null, recording: state.recording ? record(state.recording, fix) : null, now });
    if (state.follow) {
        followCamera(fix);
    }
}

function onError(error: GeolocationPositionError) {
    const code = error.code === error.PERMISSION_DENIED ? 'denied' : error.code === error.TIMEOUT ? 'timeout' : 'unavailable';
    useGps.setState({ error: code });
    if (code === 'denied') {
        stopGps();
        toast(t('field.denied'), { tone: 'warn' });
    }
}

export function startGps(follow = true) {
    if (!('geolocation' in navigator)) {
        useGps.setState({ error: 'unavailable' });
        return;
    }
    if (watchId === null) {
        watchId = navigator.geolocation.watchPosition(onPosition, onError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
    }
    window.clearInterval(ticker);
    ticker = window.setInterval(() => useGps.setState({ now: Date.now() }), 1000);
    useGps.setState({ active: true, follow: follow && !positionHidden() });
}

/** GPS off: the last fix is dropped, so nothing keeps presenting it as current. */
export function stopGps() {
    if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }
    window.clearInterval(ticker);
    useGps.setState({ active: false, follow: false, fix: null, now: Date.now() });
}

/** First press starts GPS and follows; later presses toggle following. GPS stops only explicitly. */
export function locateOnce() {
    if (positionHidden()) {
        toast(t('field.hiddenNow'), { tone: 'warn' });
        return;
    }
    const state = useGps.getState();
    if (!state.active) {
        startGps(true);
        return;
    }
    const follow = !state.follow;
    useGps.setState({ follow });
    const fix = liveFix();
    if (follow && fix) {
        followCamera(fix);
    }
}

export function startRecording() {
    startGps(useGps.getState().follow);
    lastUsable = null;
    hiddenSince = false;
    useGps.setState({ recording: { startedAt: nowIso(), segments: [], lastGapMs: 0, gaps: 0, deviceOnly: Boolean(useProject.getState().readOnly) }, saveFailed: false });
}

/**
 * The path of a plan this device may not edit: kept in the device's own store. The recording ends at
 * once (the plan may be closing); if storing fails it comes back, or is offered as a file.
 */
function storeOnDevice(recording: Recording, segments: TrackPoint[][], projectId: string) {
    const track = { id: uid('path'), projectId, startedAt: recording.startedAt, endedAt: nowIso(), segments };
    useGps.setState({ recording: null, saveFailed: false });
    storing += 1;
    void keepOwnTrack(track).then(() => {
        toast(t('field.pathSaved', { n: recordedPoints({ ...recording, segments }) }), { tone: 'ok' });
    }, (error: unknown) => {
        console.warn('own path not stored', error);
        if (useProject.getState().project?.id === projectId && !useGps.getState().recording) {
            useGps.setState({ recording, saveFailed: true });
        }
        toast(t('field.pathSaveFailed'), { tone: 'danger', action: { label: t('field.pathExport'), run: () => void exportOwnTrack(track) } });
    }).finally(() => {
        storing -= 1;
    });
}

/** Save (or discard) the recording. Returns true when a track was stored, or is being stored on this device. */
export function stopRecording(save: boolean): boolean {
    const recording = useGps.getState().recording;
    if (!recording) {
        return false;
    }
    if (!save) {
        useGps.setState({ recording: null, saveFailed: false });
        return false;
    }
    // A lone point between two gaps is no path.
    const recorded = recording.segments.filter((segment) => segment.length > 1);
    if (recorded.length === 0) {
        useGps.setState({ recording: null, saveFailed: false });
        toast(t('field.trackTooShort'));
        return false;
    }
    const { project, readOnly } = useProject.getState();
    if (project && (readOnly || recording.deviceOnly)) {
        storeOnDevice(recording, recorded, project.id);
        return true;
    }
    // Many gaps must not fill the plan's track limit and get the whole recording refused: the longest
    // sections are kept. With no slot free at all the save below fails and says so.
    const free = LIMITS.tracks - (project?.tracks.length ?? 0);
    const segments = free > 0 ? fitSections(recorded, free) : recorded;
    // Own tracks are local records, not plan edits: no undo step (an undo would delete the path).
    const saved = mutate(t('field.track'), (draft) => {
        const name = formatDateTime(recording.startedAt, usePrefs.getState().locale);
        const single = segments.length === 1;
        // The plan format has no segments: each stretch between two gaps is a track of its own.
        segments.forEach((points, index) => {
            draft.tracks.push({
                id: uid('trk'),
                name: single ? name : `${name} (${index + 1}/${segments.length})`,
                startedAt: single ? recording.startedAt : points[0].t,
                endedAt: single ? nowIso() : points[points.length - 1].t,
                points: [...points],
            });
        });
    }, { noHistory: true });
    if (!saved) {
        useGps.setState({ saveFailed: true });
        toast(t('field.trackSaveFailed'), { tone: 'warn' });
        return false;
    }
    useGps.setState({ recording: null, saveFailed: false });
    const n = segments.reduce((sum, points) => sum + points.length, 0);
    if (segments.length < recorded.length) {
        toast(t('field.trackSavedSome', { parts: segments.length, left: recorded.length - segments.length }), { tone: 'warn' });
        return true;
    }
    toast(segments.length === 1 ? t('field.trackSaved', { n }) : t('field.trackSavedParts', { n, parts: segments.length }), { tone: 'ok' });
    return true;
}

/**
 * GPS pauses while the app is hidden (battery, privacy) and resumes only if it was on.
 * Entering Streamer Safe or a briefing stops following and heading-up. A running recording
 * is saved before the plan closes.
 */
export function installGpsLifecycle(): () => void {
    const onVisibility = () => {
        if (document.hidden) {
            hiddenSince = true;
            resumeOnVisible = useGps.getState().active;
            if (watchId !== null) {
                navigator.geolocation.clearWatch(watchId);
                watchId = null;
            }
        } else if (resumeOnVisible) {
            resumeOnVisible = false;
            startGps(useGps.getState().follow);
        }
    };
    document.addEventListener('visibilitychange', onVisibility);
    const stopFollow = () => {
        if (useGps.getState().follow) {
            useGps.setState({ follow: false });
        }
    };
    const stopHeadingUp = (event: { originalEvent?: unknown }) => {
        // Only a rotation by the user ends heading-up, not our own camera moves.
        if (event.originalEvent && useCompass.getState().headingUp) {
            useCompass.setState({ headingUp: false });
        }
    };
    let map: MaplibreMap | null = null;
    const stopReady = whenMapReady((ready) => {
        map = ready;
        ready.on('dragstart', stopFollow);
        ready.on('rotatestart', stopHeadingUp);
    });
    const unsubUi = useUi.subscribe((state, prev) => {
        if ((state.streamer !== prev.streamer || state.mode !== prev.mode) && positionHidden()) {
            useGps.setState({ follow: false });
            useCompass.setState({ headingUp: false });
        }
    });
    // Never remember a camera that is just the own position (rule 5): not while following, and
    // not afterwards either while the view is still centred on the last followed point.
    setViewSaveGuard(() => {
        if (useGps.getState().follow) {
            return false;
        }
        const current = mapRef.current?.getCenter();
        return !followedAt || !current || distanceM([current.lng, current.lat], followedAt) > 50;
    });
    const stopBeforeClose = onBeforeClose(() => {
        if (useGps.getState().recording) {
            stopRecording(true);
        }
    });
    return () => {
        document.removeEventListener('visibilitychange', onVisibility);
        stopReady();
        unsubUi();
        stopBeforeClose();
        setViewSaveGuard(null);
        map?.off('dragstart', stopFollow);
        map?.off('rotatestart', stopHeadingUp);
        stopGps();
        useGps.setState({ recording: null, fix: null, saveFailed: false });
    };
}
