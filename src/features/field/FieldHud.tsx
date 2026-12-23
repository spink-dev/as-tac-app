import { useEffect, useRef, useState } from 'react';
import { Circle, Compass, Crosshair, Info, LocateFixed, LocateOff, Navigation2, SlidersHorizontal, X } from 'lucide-react';
import { t as translate, useT } from '../../i18n';
import { toast, useUi } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { ICON, IconButton, Button } from '../../ui/components';
import { isStale, liveFix, locateOnce, positionHidden, recordedPoints, startRecording, stopGps, stopRecording, useGps, installGpsLifecycle } from './gps';
import { startCompass, stopCompass, useCompass } from './compass';
import { mapRef, whenMapReady } from '../../map/MapView';
import type { MaplibreMap } from '../../map/engine';
import { setSourceData } from '../../map/planLayers';
import { EMPTY_FC, FONT } from '../../map/basemap';
import { PALETTES } from '../../map/palette';
import { circlePolygon, pointInPolygon } from '../../core/geo/geo';
import { toMgrs } from '../../core/geo/mgrs';
import { typeLabel } from '../../core/actions';
import { hasArea } from '../../core/areas/store';
import { NavCard, useBearingText } from './NavCard';
import { FieldTools, installTimerAlerts, TimerStrip } from './FieldTools';
import { installNavigation, navTarget, spotName, useNav } from './navigation';
import { useFieldData } from './deviceData';
import { openOwnTracks, useOwnTracks } from './ownTracks';
import type { OwnTrack } from '../../core/storage/ownTracks';
import { installWakeLock, setWakeWanted, useWake } from './wakelock';
import { AGE_SHOWN_MS, COMPASS_POOR_DEG, degreeDecimals, formatSpan, mgrsDigits, wedgeOpacity } from './logic';

const HEADING = 'field-heading';
const SPOTS = 'field-spots';

/**
 * Own layers of the field mode: the heading wedge (separate from the accuracy circle, so a turn of
 * the phone does not rebuild the circle) and the remembered places. Both sit below the position dot.
 */
function ensureLayers(map: MaplibreMap) {
    const p = PALETTES[usePrefs.getState().appearance];
    if (!map.getSource(HEADING)) {
        map.addSource(HEADING, { type: 'geojson', data: EMPTY_FC });
        map.addSource(SPOTS, { type: 'geojson', data: EMPTY_FC });
        const below = map.getLayer('gps-dot') ? 'gps-dot' : undefined;
        map.addLayer({
            id: SPOTS, type: 'circle', source: SPOTS,
            paint: { 'circle-radius': 7, 'circle-stroke-width': 3 },
        }, below);
        map.addLayer({
            id: `${SPOTS}-label`, type: 'symbol', source: SPOTS,
            layout: { 'text-field': ['get', 'name'] as never, 'text-font': FONT, 'text-size': 13, 'text-anchor': 'top', 'text-offset': [0, 0.9], 'text-optional': true },
            paint: { 'text-halo-width': 1.8 },
        }, below);
        map.addLayer({
            id: HEADING, type: 'symbol', source: HEADING,
            layout: { 'icon-image': `head|${p.gps}`, 'icon-rotate': ['get', 'rot'] as never, 'icon-rotation-alignment': 'map', 'icon-offset': [10, 0], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-size': 1.1 },
            paint: { 'icon-opacity': ['get', 'opacity'] as never },
        }, below);
    }
    map.setLayoutProperty(HEADING, 'icon-image', `head|${p.gps}`);
    map.setPaintProperty(SPOTS, 'circle-color', p.labelHalo);
    map.setPaintProperty(SPOTS, 'circle-stroke-color', p.gps);
    map.setPaintProperty(`${SPOTS}-label`, 'text-color', p.label);
    map.setPaintProperty(`${SPOTS}-label`, 'text-halo-color', p.labelHalo);
}

/**
 * Map-side rendering of own position, heading, navigation line, remembered places and own tracks.
 * Split by cost: a compass reading only touches the heading arrow and the map bearing; saved
 * tracks are rebuilt only when they change, not on every GPS fix.
 */
export function useFieldLayers() {
    useEffect(() => {
        let areaBounds: [number, number, number, number] | null = null;
        let warnedOutside = false;
        let savedTracks: GeoJSON.Feature[] = [];
        let savedFor: unknown = null;
        let ownLines: GeoJSON.Feature[] = [];
        let ownFor: OwnTrack[] | null = null;
        let lastBearingAt = 0;
        const hiddenNow = () => positionHidden();

        const renderHeadingArrow = () => {
            const map = mapRef.current;
            if (!map) {
                return;
            }
            const gps = useGps.getState();
            const fix = gps.active ? gps.fix : null;
            const heading = currentHeading();
            setSourceData(map, HEADING as never, !hiddenNow() && fix && heading
                ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { rot: heading.deg - 90, opacity: heading.opacity }, geometry: { type: 'Point', coordinates: fix.p } }] }
                : EMPTY_FC);
        };

        const renderNavLine = () => {
            const map = mapRef.current;
            if (!map) {
                return;
            }
            const gps = useGps.getState();
            const nav = useNav.getState();
            const target = navTarget();
            const from = gps.active ? gps.fix?.p : undefined;
            const to = target?.points[nav.key === target.key ? nav.route?.next ?? 0 : 0];
            setSourceData(map, 'nav', !hiddenNow() && useUi.getState().mode === 'field' && to && from ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [from, to] } }] } : EMPTY_FC);
        };

        const renderPosition = () => {
            const map = mapRef.current;
            if (!map) {
                return;
            }
            const gps = useGps.getState();
            const fix = gps.active ? gps.fix : null;
            if (hiddenNow() || !fix) {
                setSourceData(map, 'gps', EMPTY_FC);
            } else {
                const stale = isStale(fix, Math.max(gps.now, Date.now())) ? 1 : 0;
                setSourceData(map, 'gps', { type: 'FeatureCollection', features: [
                    { type: 'Feature', properties: { role: 'accuracy', stale }, geometry: { type: 'Polygon', coordinates: [circlePolygon(fix.p, Math.max(3, fix.accuracy), 48)] } },
                    { type: 'Feature', properties: { role: 'dot', stale }, geometry: { type: 'Point', coordinates: fix.p } },
                ] });
            }
            renderHeadingArrow();
            renderNavLine();
            if (fix && areaBounds && !warnedOutside && !hiddenNow()) {
                const [w, s, e, n] = areaBounds;
                if (!pointInPolygon(fix.p, [[w, s], [e, s], [e, n], [w, n]])) {
                    warnedOutside = true;
                    useUi.getState().toast(translate('field.outside'), { tone: 'warn' });
                }
            }
        };

        const renderSpots = () => {
            const map = mapRef.current;
            if (!map) {
                return;
            }
            const show = !hiddenNow() && useUi.getState().mode === 'field';
            setSourceData(map, SPOTS as never, show
                ? { type: 'FeatureCollection', features: useFieldData.getState().spots.map((spot) => ({ type: 'Feature', properties: { name: spotName(spot) }, geometry: { type: 'Point', coordinates: spot.p } })) }
                : EMPTY_FC);
        };

        const renderTracks = () => {
            const map = mapRef.current;
            if (!map) {
                return;
            }
            const project = useProject.getState().project;
            const recording = useGps.getState().recording;
            if (hiddenNow()) {
                setSourceData(map, 'tracks', EMPTY_FC);
                return;
            }
            const line = (points: { p: [number, number] }[]): GeoJSON.Feature => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: points.map((point) => point.p) } });
            if (savedFor !== project?.tracks) {
                savedFor = project?.tracks;
                savedTracks = (project?.tracks ?? []).map((track) => line(track.points));
            }
            // Paths kept outside the plan are shown only where they were recorded: in field mode.
            const own = useOwnTracks.getState();
            if (ownFor !== own.tracks) {
                ownFor = own.tracks;
                ownLines = own.tracks.flatMap((track) => track.segments.map(line));
            }
            const showOwn = useUi.getState().mode === 'field' && own.projectId === project?.id;
            const running = (recording?.segments ?? []).filter((segment) => segment.length > 1).map(line);
            setSourceData(map, 'tracks', { type: 'FeatureCollection', features: [...savedTracks, ...(showOwn ? ownLines : []), ...running] });
        };

        /** Compass update: heading arrow, and the map bearing in heading-up (throttled, never mid-move). */
        const renderHeading = () => {
            const map = mapRef.current;
            const compass = useCompass.getState();
            if (!map) {
                return;
            }
            renderHeadingArrow();
            // While following, the follow move carries the bearing; between fixes we still turn (not mid-move).
            if (!compass.headingUp || compass.heading === null || hiddenNow() || map.isMoving()) {
                return;
            }
            const now = performance.now();
            const delta = Math.abs(((map.getBearing() - compass.heading + 540) % 360) - 180);
            if (delta > 2 && now - lastBearingAt > 120) {
                lastBearingAt = now;
                map.easeTo({ bearing: compass.heading, duration: 100 });
            }
        };

        const updateWake = () => {
            const ui = useUi.getState();
            const navigating = ui.mode === 'field' && useGps.getState().active && navTarget() !== null;
            setWakeWanted(usePrefs.getState().keepAwake && (useGps.getState().recording !== null || navigating));
        };

        const loadBounds = (areaId: string | null | undefined) => {
            areaBounds = null;
            warnedOutside = false;
            if (areaId) {
                void hasArea(areaId).then((meta) => {
                    areaBounds = meta?.bounds ?? null;
                });
            }
        };
        loadBounds(useProject.getState().project?.areaId);
        void openOwnTracks(useProject.getState().project?.id ?? null).catch((error: unknown) => console.warn('own paths could not be read', error));
        const renderAll = () => {
            renderPosition();
            renderSpots();
            renderTracks();
        };
        const stopReady = whenMapReady((map) => {
            ensureLayers(map);
            renderAll();
        });
        let wasStale = false;
        const stopNavigationState = installNavigation();
        const stopWake = installWakeLock();
        const stopTimers = installTimerAlerts();
        const unsub = [
            useGps.subscribe((state, prev) => {
                // The clock ticks every second; the map changes only with the fix or when it goes stale.
                const stale = isStale(state.fix, state.now);
                if (state.fix !== prev.fix || state.active !== prev.active || stale !== wasStale) {
                    wasStale = stale;
                    renderPosition();
                }
                if (state.recording !== prev.recording) {
                    renderTracks();
                }
                if (state.active !== prev.active || (state.recording === null) !== (prev.recording === null)) {
                    updateWake();
                }
            }),
            useCompass.subscribe((state, prev) => {
                if (state.heading !== prev.heading || state.accuracy !== prev.accuracy || state.headingUp !== prev.headingUp) {
                    renderHeading();
                }
            }),
            useNav.subscribe((state, prev) => {
                if (state.key !== prev.key || state.route?.next !== prev.route?.next) {
                    renderNavLine();
                    updateWake();
                }
            }),
            useOwnTracks.subscribe(renderTracks),
            useFieldData.subscribe((state, prev) => {
                if (state.spots !== prev.spots) {
                    renderSpots();
                }
            }),
            usePrefs.subscribe((state, prev) => {
                if (state.keepAwake !== prev.keepAwake) {
                    updateWake();
                }
                if (state.appearance !== prev.appearance && mapRef.current?.getSource(HEADING)) {
                    ensureLayers(mapRef.current);
                }
                if (state.locale !== prev.locale) {
                    renderSpots();
                }
            }),
            useUi.subscribe((state, prev) => {
                if (state.navTargetId !== prev.navTargetId || state.streamer !== prev.streamer || state.mode !== prev.mode) {
                    renderAll();
                    updateWake();
                }
            }),
            useProject.subscribe((state, prev) => {
                if (state.project?.tracks !== prev.project?.tracks) {
                    renderTracks();
                }
                if (state.project?.areaId !== prev.project?.areaId) {
                    loadBounds(state.project?.areaId);
                }
            }),
            // Areas installed while the plan is open (e.g. downloaded later) count too.
            useGps.subscribe((state, prev) => {
                if (state.active && !prev.active && !areaBounds) {
                    loadBounds(useProject.getState().project?.areaId);
                }
            }),
        ];
        const stopLifecycle = installGpsLifecycle();
        return () => {
            stopReady();
            unsub.forEach((fn) => fn());
            stopLifecycle();
            stopNavigationState();
            stopTimers();
            stopWake();
            stopCompass();
        };
    }, []);
}

/** Compass when it gives a north-referenced heading; GPS course only while actually moving. */
function currentHeading(): { deg: number; opacity: number } | null {
    const { heading, accuracy } = useCompass.getState();
    if (heading !== null) {
        return { deg: heading, opacity: wedgeOpacity(accuracy) };
    }
    const fix = liveFix();
    return fix && (fix.speed ?? 0) > 0.7 && fix.heading !== null ? { deg: fix.heading, opacity: 1 } : null;
}

/** Right-hand HUD buttons: locate/follow and compass. */
export function FieldHudButtons() {
    const t = useT();
    const active = useGps((state) => state.active);
    const follow = useGps((state) => state.follow);
    const stale = useGps((state) => state.active && isStale(state.fix, state.now));
    const compassActive = useCompass((state) => state.active);
    const headingUp = useCompass((state) => state.headingUp);
    const recording = useGps((state) => Boolean(state.recording));
    const streamer = useUi((state) => state.streamer);
    const mode = useUi((state) => state.mode);
    if (streamer !== 'off' || mode === 'briefing') {
        return null;
    }
    return (
        <div className="hud hud--stack">
            {recording && mode !== 'field' ? (
                // A running path recording stays reachable outside field mode.
                <IconButton label={t('field.trackStop')} className="is-recording" onClick={() => stopRecording(true)}><Circle size={18} fill="currentColor" /></IconButton>
            ) : null}
            <IconButton label={active ? t('field.follow') : t('field.locate')} pressed={active && follow} onClick={() => locateOnce()} data-testid="locate" className={stale ? 'is-stale' : ''}>
                {active ? <LocateFixed {...ICON} /> : <Crosshair {...ICON} />}
            </IconButton>
            {active ? (
                <IconButton label={recording ? t('field.gpsOffRecording') : t('field.gpsOff')} disabled={recording} onClick={() => stopGps()} data-testid="gps-off"><LocateOff {...ICON} /></IconButton>
            ) : null}
            <IconButton
                label={!compassActive ? t('field.compassOn') : headingUp ? t('field.compassOff') : t('field.headingUp')}
                pressed={compassActive}
                className={headingUp ? 'is-heading-up' : ''}
                onClick={async () => {
                    // Cycle: off → compass (heading arrow) → heading-up → off.
                    if (!compassActive) {
                        const ok = await startCompass(() => toast(t('field.compassDenied'), { tone: 'warn' }));
                        if (!ok) {
                            toast(t('field.compassDenied'), { tone: 'warn' });
                        }
                        return;
                    }
                    if (!useCompass.getState().headingUp) {
                        useCompass.setState({ headingUp: true });
                        return;
                    }
                    stopCompass();
                    mapRef.current?.easeTo({ bearing: 0, duration: 300 });
                }}
            >
                <Compass {...ICON} />
            </IconButton>
        </div>
    );
}

/** Tapping an object in the field offers navigation to it right in the field panel. */
function SelectedTarget() {
    const t = useT();
    const selection = useUi((state) => state.selection);
    const navTargetId = useUi((state) => state.navTargetId);
    const element = useProject((state) => (selection.length === 1 ? state.project?.elements.find((e) => e.id === selection[0]) : undefined));
    if (!element || element.id === navTargetId) {
        return null;
    }
    return (
        <div className="fieldpanel__row fieldpanel__target">
            <span className="fieldpanel__targetname">{element.label || typeLabel(element)}</span>
            <IconButton label={t('panel.inspector')} onClick={() => useUi.getState().openPanel('inspector')}><Info {...ICON} /></IconButton>
            <Button variant="primary" onClick={() => useUi.getState().set({ navTargetId: element.id })} data-testid="field-navigate">
                <Navigation2 size={16} /> {t('inspector.navigate')}
            </Button>
        </div>
    );
}

/** Own position on a row of its own: as many digits as the accuracy supports, with its age. */
function OwnPosition() {
    const t = useT();
    const gps = useGps();
    const format = usePrefs((state) => state.coordFormat);
    const heading = useCompass((state) => state.heading);
    const bearingText = useBearingText();
    const { fix } = gps;
    if (!gps.active || !fix) {
        return (
            <button type="button" className="fieldpanel__locate" onClick={() => locateOnce()}>
                <Crosshair size={22} /> {gps.active ? (gps.error === 'unavailable' ? t('field.unavailable') : t('field.noFix')) : t('field.locate')}
            </button>
        );
    }
    const now = Math.max(gps.now, Date.now());
    const age = now - fix.at;
    const stale = isStale(fix, now);
    const decimals = degreeDecimals(fix.accuracy);
    const look = heading !== null ? bearingText(heading, fix.p) : null;
    return (
        <div className={`fieldpanel__pos ${stale ? 'is-stale' : ''}`}>
            <span className="fieldpanel__coord data">{format === 'mgrs' ? toMgrs(fix.p, mgrsDigits(fix.accuracy)) : `${fix.p[1].toFixed(decimals)}, ${fix.p[0].toFixed(decimals)}`}</span>
            <span className={`fieldpanel__meta num ${stale ? 'is-stale' : ''}`} data-testid="fix-meta">
                {[
                    t('field.accuracy', { m: Math.round(fix.accuracy) }),
                    age >= AGE_SHOWN_MS ? t('field.age', { span: formatSpan(age) }) : null,
                    stale && gps.error === 'unavailable' ? t('field.unavailable') : null,
                    look ? t('field.look', { bearing: look.main }) : null,
                    look?.hand ? t('field.handCompass', { bearing: look.hand }) : null,
                ].filter(Boolean).join(' · ')}
            </span>
        </div>
    );
}

/** What the screen and the sensors do right now; empty while there is nothing to say. */
function FieldNotices() {
    const t = useT();
    const recording = useGps((state) => state.recording);
    const wake = useWake((state) => state.state);
    const compass = useCompass();
    const notes: { text: string; warn?: boolean }[] = [];
    if (compass.active && (compass.problem === 'invalid' || (compass.accuracy !== null && compass.accuracy > COMPASS_POOR_DEG))) {
        notes.push({ text: t('field.compassUnreliable'), warn: true });
    } else if (compass.active && compass.problem === 'silent') {
        notes.push({ text: t('field.compassSilent'), warn: true });
    }
    if (recording?.deviceOnly) {
        notes.push({ text: t('field.pathDeviceOnly') });
    }
    if (recording && recording.gaps > 0) {
        const span = formatSpan(recording.lastGapMs);
        notes.push({ text: recording.gaps === 1 ? t('field.gapNote', { span }) : t('field.gapsNote', { n: recording.gaps, span }), warn: true });
    }
    if (wake === 'failed' || wake === 'unsupported') {
        notes.push({ text: t(wake === 'failed' ? 'field.wakeFailed' : 'field.wakeUnsupported'), warn: true });
    }
    if (recording || wake !== 'off') {
        notes.push({ text: `${wake === 'on' ? `${t('field.wakeOn')} ` : ''}${t('field.lockPauses')}` });
    }
    if (notes.length === 0) {
        return null;
    }
    return <div className="fieldpanel__notes" data-testid="field-notes">{notes.map((note) => <p key={note.text} className={note.warn ? 'is-warn' : ''}>{note.text}</p>)}</div>;
}

/** Bottom field panel: navigation, big readable own position, recording; everything else behind "tools". */
export function FieldPanel() {
    const t = useT();
    const mode = useUi((state) => state.mode);
    const streamer = useUi((state) => state.streamer);
    const recording = useGps((state) => state.recording);
    const saveFailed = useGps((state) => state.saveFailed);
    const [tools, setTools] = useState(false);
    const scroller = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!tools && scroller.current) {
            scroller.current.scrollTop = 0;
        }
    }, [tools]);
    if (mode !== 'field' || streamer !== 'off') {
        return null;
    }
    return (
        <div className={`fieldpanel hud ${tools ? 'is-tools' : ''}`} data-testid="fieldpanel">
            <div className="fieldpanel__scroll" ref={scroller}>
                <NavCard />
                <SelectedTarget />
                <OwnPosition />
                <TimerStrip />
                <FieldNotices />
                {tools ? <FieldTools onNavigate={() => setTools(false)} /> : null}
            </div>
            <div className="fieldpanel__actions">
                {recording ? (
                    <>
                        <Button variant="danger" aria-label={t('field.trackStop')} onClick={() => stopRecording(true)} data-testid="record-stop"><Circle size={14} fill="currentColor" /> {t('field.stopShort')} <span className="num">{recordedPoints(recording)}</span></Button>
                        {saveFailed ? <Button variant="ghost" onClick={() => stopRecording(false)}>{t('field.trackDiscard')}</Button> : null}
                    </>
                ) : (
                    <Button aria-label={t('field.track')} onClick={() => startRecording()} title={t('field.trackPrivacy')} data-testid="record-start"><Circle size={14} /> {t('field.recordShort')}</Button>
                )}
                <Button aria-expanded={tools} aria-controls="fieldtools" onClick={() => setTools(!tools)} data-testid="field-tools">
                    {tools ? <X size={18} /> : <SlidersHorizontal size={18} />} {tools ? t('field.toolsClose') : t('field.tools')}
                </Button>
            </div>
        </div>
    );
}
