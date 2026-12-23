import { useEffect, useRef, useState } from 'react';
import { Car, Download, Minus, Navigation2, PackageSearch, Play, Plus, QrCode, Route, ScanLine, Square, Tent, Trash2 } from 'lucide-react';
import { formatTime, t as translate, useT } from '../../i18n';
import { toast } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { showDialog } from '../../core/store/dialogs';
import { usePrefs } from '../../core/store/prefs';
import { canLog, logEvent } from '../../core/actions';
import { uid } from '../../core/model/factory';
import { distanceM, formatDistance } from '../../core/geo/geo';
import { Button, ICON, IconButton, Switch } from '../../ui/components';
import { liveFix, useGps } from './gps';
import { addSpot, MAX_SPOTS, setSpots, setTimer, stepMinutes, useFieldData, type Spot, type SpotKind, type TimerId } from './deviceData';
import { navigateToSpot, spotName, useNav } from './navigation';
import { exportOwnTrack, keepOwnTrack, ownTrackName, removeOwnTrack, useOwnTracks } from './ownTracks';
import type { OwnTrack } from '../../core/storage/ownTracks';
import { formatClock, shownDistance, USABLE_ACCURACY_M } from './logic';

const TIMERS: { id: TimerId; label: 'field.timerGame' | 'field.timerRespawn' }[] = [
    { id: 'game', label: 'field.timerGame' },
    { id: 'respawn', label: 'field.timerRespawn' },
];
const LOG = ['field.logHit', 'field.logRespawn', 'field.logSecured', 'field.logMedic'] as const;
const SPOT_ICONS = { car: Car, camp: Tent, item: PackageSearch } as const;

/** Re-render once a second while a timer runs. */
function useClock(on: boolean): number {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!on) {
            return;
        }
        setNow(Date.now());
        const id = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(id);
    }, [on]);
    return on ? Math.max(now, Date.now()) : now;
}

/**
 * Says when a timer ends while the app is open. The end times are stored, so one that ended behind
 * a locked screen is announced as soon as the page runs again, but not again after a reload.
 */
export function installTimerAlerts(): () => void {
    const open = new Set<string>();
    const check = () => {
        const now = Date.now();
        for (const { id, label } of TIMERS) {
            const end = useFieldData.getState().timers[id];
            if (end === null) {
                continue;
            }
            const key = `${id}:${end}`;
            if (end > now) {
                open.add(key);
            } else if (open.delete(key)) {
                toast(translate('field.timerEnded', { name: translate(label) }), { tone: 'warn' });
                navigator.vibrate?.([300, 150, 300]);
            }
        }
    };
    check();
    const id = window.setInterval(check, 1000);
    const unsub = useFieldData.subscribe(check);
    return () => {
        window.clearInterval(id);
        unsub();
    };
}

function stored(ok: boolean) {
    if (!ok) {
        toast(translate('field.notStored'), { tone: 'warn' });
    }
}

/** Running timers, readable while the tools are closed. */
export function TimerStrip() {
    const t = useT();
    const timers = useFieldData((state) => state.timers);
    const running = TIMERS.filter(({ id }) => timers[id] !== null);
    const now = useClock(running.length > 0);
    if (running.length === 0) {
        return null;
    }
    return (
        <div className="fieldtimers" data-testid="field-timers">
            {running.map(({ id, label }) => {
                const left = (timers[id] ?? now) - now;
                return <span key={id} className={`fieldtimers__item num ${left <= 0 ? 'is-over' : ''}`}>{t(label)} <strong>{formatClock(left)}</strong></span>;
            })}
        </div>
    );
}

function TimerRow({ id, label }: { id: TimerId; label: 'field.timerGame' | 'field.timerRespawn' }) {
    const t = useT();
    const end = useFieldData((state) => state.timers[id]);
    const minutes = useFieldData((state) => state.minutes[id]);
    const now = useClock(end !== null);
    const name = t(label);
    if (end !== null) {
        return (
            <div className="fieldtools__timer">
                <span className="fieldtools__name">{name}</span>
                <span className={`fieldtools__clock num ${end <= now ? 'is-over' : ''}`} data-testid={`timer-${id}`}>{formatClock(end - now)}</span>
                <Button
                    aria-label={`${name}: ${t('field.timerStop')}`}
                    data-testid={`timer-${id}-stop`}
                    onClick={() => {
                        stored(setTimer(id, null));
                        // A glove hits this by accident: the end time can be put back.
                        toast(t('field.timerStopped', { name }), { action: { label: t('field.undo'), run: () => stored(setTimer(id, end)) } });
                    }}
                >
                    <Square size={16} fill="currentColor" /> {t('field.timerStop')}
                </Button>
            </div>
        );
    }
    return (
        <div className="fieldtools__timer">
            <span className="fieldtools__name">{name}</span>
            <span className="fieldtools__stepper">
                <IconButton label={t('field.timerLess', { name })} tipPos="left" onClick={() => stepMinutes(id, -1)}><Minus {...ICON} /></IconButton>
                <span className="num">{minutes} min</span>
                <IconButton label={t('field.timerMore', { name })} tipPos="left" onClick={() => stepMinutes(id, 1)}><Plus {...ICON} /></IconButton>
            </span>
            <Button aria-label={`${name}: ${t('field.timerStart')}`} data-testid={`timer-${id}-start`} onClick={() => stored(setTimer(id, Date.now() + minutes * 60000))}>
                <Play size={16} fill="currentColor" /> {t('field.timerStart')}
            </Button>
        </div>
    );
}

function StatusLog() {
    const t = useT();
    // Subscribed so that the buttons follow a role change; `canLog()` decides.
    useProject((state) => state.readOnly);
    const allowed = canLog();
    const last = useRef({ text: '', at: 0 });
    const log = (text: string) => {
        const now = Date.now();
        if (last.current.text === text && now - last.current.at < 2000) {
            // The second hit of a double tap with gloves.
            return;
        }
        const count = () => useProject.getState().project?.log.length ?? 0;
        const before = count();
        logEvent(text);
        if (count() > before) {
            last.current = { text, at: now };
            toast(t('field.logDone', { text }), { tone: 'ok' });
        } else {
            toast(t('field.logFailed'), { tone: 'warn' });
        }
    };
    return (
        <section className="fieldtools__group" aria-label={t('field.logTitle')}>
            <h3 className="fieldtools__title">{t('field.logTitle')}</h3>
            <div className="fieldtools__grid">
                {LOG.map((key) => <Button key={key} disabled={!allowed} onClick={() => log(t(key))} data-testid={key.replace('field.', '')}>{t(key)}</Button>)}
            </div>
            <p className="fieldtools__hint">{allowed ? t('field.logHint') : t('field.logLocked')}</p>
        </section>
    );
}

function Spots({ onNavigate }: { onNavigate: () => void }) {
    const t = useT();
    const spots = useFieldData((state) => state.spots);
    const locale = usePrefs((state) => state.locale);
    const active = useNav((state) => state.spotId);
    const gps = useGps();
    const fix = liveFix(gps);
    const coarse = fix !== null && fix.accuracy > USABLE_ACCURACY_M;
    const full = spots.length >= MAX_SPOTS;
    const save = (kind: SpotKind) => {
        const here = liveFix();
        if (!here) {
            return;
        }
        const ok = addSpot({ id: uid('spot'), kind, p: here.p, accuracy: Math.round(here.accuracy), at: Date.now() });
        toast(t('field.spotSaved', { name: spotName({ kind }), m: Math.round(here.accuracy) }), { tone: 'ok' });
        stored(ok);
    };
    const remove = (spot: Spot) => {
        stored(setSpots(useFieldData.getState().spots.filter((s) => s.id !== spot.id)));
        toast(t('field.spotDeleted', { name: spotName(spot) }), {
            action: { label: t('field.undo'), run: () => stored(setSpots([...useFieldData.getState().spots, spot].sort((a, b) => a.at - b.at))) },
        });
    };
    return (
        <section className="fieldtools__group" aria-label={t('field.spotsTitle')}>
            <h3 className="fieldtools__title">{t('field.spotsTitle')}</h3>
            <div className="fieldtools__grid fieldtools__grid--3">
                {(['car', 'camp', 'item'] as const).map((kind) => {
                    const Icon = SPOT_ICONS[kind];
                    return <Button key={kind} disabled={!fix || coarse || full} onClick={() => save(kind)} data-testid={`spot-${kind}`}><Icon {...ICON} size={18} /> {spotName({ kind })}</Button>;
                })}
            </div>
            <p className="fieldtools__hint">{full ? t('field.spotsFull', { n: MAX_SPOTS }) : !fix ? t('field.spotsNeedFix') : coarse ? t('field.spotsCoarse', { m: Math.round(fix.accuracy) }) : t('field.spotsHint')}</p>
            {spots.length > 0 ? (
                <ul className="fieldtools__spots">
                    {[...spots].reverse().map((spot) => {
                        const Icon = SPOT_ICONS[spot.kind];
                        const name = spotName(spot);
                        const away = fix ? shownDistance(distanceM(fix.p, spot.p), Math.max(fix.accuracy, spot.accuracy)) : null;
                        return (
                            <li key={spot.id} className="fieldtools__spot">
                                <Icon {...ICON} size={18} aria-hidden />
                                <span className="fieldtools__spotname">
                                    {name}
                                    <span className="fieldtools__hint num"> {formatTime(new Date(spot.at).toISOString(), locale)}{away ? ` · ${away.approx ? '≈ ' : ''}${formatDistance(away.meters)}` : ''}</span>
                                </span>
                                <IconButton label={t('field.spotGo', { name })} pressed={active === spot.id} tipPos="left" onClick={() => {
                                    navigateToSpot(spot.id);
                                    onNavigate();
                                }} data-testid="spot-go"><Navigation2 {...ICON} /></IconButton>
                                <IconButton label={t('field.spotDelete', { name })} tipPos="left" onClick={() => remove(spot)}><Trash2 {...ICON} /></IconButton>
                            </li>
                        );
                    })}
                </ul>
            ) : null}
        </section>
    );
}

/** Paths recorded in a plan this device may not edit; also shown should the plan become editable later. */
function OwnPaths() {
    const t = useT();
    const tracks = useOwnTracks((state) => state.tracks);
    const viewOnly = useProject((state) => Boolean(state.readOnly));
    if (tracks.length === 0 && !viewOnly) {
        return null;
    }
    const failed = (error: unknown) => {
        console.warn('own path not changed', error);
        toast(translate('field.notStored'), { tone: 'warn' });
    };
    const remove = (track: OwnTrack) => void removeOwnTrack(track).then(() => {
        toast(translate('field.pathDeleted'), { action: { label: translate('field.undo'), run: () => void keepOwnTrack(track).catch(failed) } });
    }).catch(failed);
    return (
        <section className="fieldtools__group" aria-label={t('field.pathsTitle')} data-testid="own-paths">
            <h3 className="fieldtools__title">{t('field.pathsTitle')}</h3>
            <p className="fieldtools__hint">{t(tracks.length ? 'field.pathsHint' : 'field.pathsEmpty')}</p>
            {tracks.length > 0 ? (
                <ul className="fieldtools__spots">
                    {[...tracks].reverse().map((track) => {
                        const name = ownTrackName(track);
                        const meters = track.segments.reduce((sum, points) => sum + points.slice(1).reduce((d, point, i) => d + distanceM(points[i].p, point.p), 0), 0);
                        return (
                            <li key={track.id} className="fieldtools__spot" data-testid="own-path">
                                <Route {...ICON} size={18} aria-hidden />
                                <span className="fieldtools__spotname num">{name}<span className="fieldtools__hint num"> {formatDistance(meters)}</span></span>
                                <IconButton label={t('field.pathExportNamed', { name })} tipPos="left" onClick={() => void exportOwnTrack(track)} data-testid="own-path-export"><Download {...ICON} /></IconButton>
                                <IconButton label={t('field.spotDelete', { name })} tipPos="left" onClick={() => remove(track)} data-testid="own-path-delete"><Trash2 {...ICON} /></IconButton>
                            </li>
                        );
                    })}
                </ul>
            ) : null}
        </section>
    );
}

/** Secondary field tools, behind one control. `onNavigate` closes them, so the arrow is in view. */
export function FieldTools({ onNavigate }: { onNavigate: () => void }) {
    const t = useT();
    const keepAwake = usePrefs((state) => state.keepAwake);
    const set = usePrefs((state) => state.set);
    const root = useRef<HTMLDivElement>(null);
    useEffect(() => {
        // On a small screen the position fills the panel: show the tools that were just asked for.
        const scroller = root.current?.parentElement;
        if (root.current && scroller) {
            scroller.scrollTop = root.current.offsetTop - scroller.offsetTop;
        }
    }, []);
    return (
        <div className="fieldtools" ref={root} id="fieldtools" data-testid="fieldtools">
            <StatusLog />
            <section className="fieldtools__group" aria-label={t('field.timersTitle')}>
                <h3 className="fieldtools__title">{t('field.timersTitle')}</h3>
                {TIMERS.map((timer) => <TimerRow key={timer.id} {...timer} />)}
                <p className="fieldtools__hint">{t('field.timerHint')}</p>
            </section>
            <Spots onNavigate={onNavigate} />
            <OwnPaths />
            <section className="fieldtools__group" aria-label={t('field.planTitle')}>
                <h3 className="fieldtools__title">{t('field.planTitle')}</h3>
                <div className="fieldtools__grid">
                    <Button onClick={() => showDialog('share')} data-testid="field-relay-send"><QrCode {...ICON} size={18} /> {t('relay.send')}</Button>
                    <Button onClick={() => showDialog('qrReceive')} data-testid="field-relay-receive"><ScanLine {...ICON} size={18} /> {t('relay.receive')}</Button>
                </div>
            </section>
            <section className="fieldtools__group">
                <Switch checked={keepAwake} onChange={(next) => set({ keepAwake: next })}>{t('field.keepAwake')}</Switch>
                <p className="fieldtools__hint">{t('field.keepAwakeHint')} {t('field.lockPauses')}</p>
                <p className="fieldtools__hint">{t('mode.fieldLocked')} {t('live.gpsNever')}</p>
            </section>
        </div>
    );
}
