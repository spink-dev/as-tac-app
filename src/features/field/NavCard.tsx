import { useEffect, useRef, useState } from 'react';
import { Check, CircleDashed, Navigation2, X } from 'lucide-react';
import { useT } from '../../i18n';
import { useUi } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { ICON, IconButton } from '../../ui/components';
import { mapRef } from '../../map/MapView';
import { bearingDeg, distanceM, formatBearing, formatDistance, formatMils } from '../../core/geo/geo';
import { bearingIn, type NorthRef } from '../../core/geo/north';
import { typeLabel } from '../../core/actions';
import type { LngLat } from '../../core/model/schema';
import { isStale, useGps } from './gps';
import { useCompass } from './compass';
import { useFieldData } from './deviceData';
import { navTarget, spotName, stopNavigation, targetAccuracy, useNav } from './navigation';
import { AGE_SHOWN_MS, arrowReference, etaSeconds, formatSpan, routeProgress, shownDistance, signed } from './logic';

const REF_LABEL = { true: 'field.refTrue', grid: 'field.refGrid', magnetic: 'field.refMagnetic' } as const;

/** Writes a true bearing with its reference: "031° geogr.", plus the hand-compass value where it differs. */
export function useBearingText() {
    const t = useT();
    const unit = usePrefs((state) => state.bearingUnit);
    const ref = usePrefs((state) => state.northRef);
    return (trueDeg: number, at: LngLat) => {
        const write = (r: NorthRef) => `${(unit === 'mil' ? formatMils : formatBearing)(bearingIn(trueDeg, r, at))} ${t(REF_LABEL[r])}`;
        return { main: write(ref), hand: ref === 'magnetic' ? null : write('magnetic') };
    };
}

/** Camera of the map while the card is open: the start without GPS, and the arrow without a heading. */
function useMapView(on: boolean) {
    const [view, setView] = useState<{ center: LngLat; bearing: number } | null>(null);
    useEffect(() => {
        const map = mapRef.current;
        if (!map || !on) {
            return;
        }
        const update = () => setView({ center: [map.getCenter().lng, map.getCenter().lat], bearing: map.getBearing() });
        update();
        map.on('move', update);
        return () => {
            map.off('move', update);
        };
    }, [on]);
    return view;
}

export function NavCard() {
    const t = useT();
    const bearingText = useBearingText();
    // Subscriptions that decide the target; `navTarget()` reads them together.
    const navTargetId = useUi((state) => state.navTargetId);
    const nav = useNav();
    useProject((state) => state.project?.elements);
    useFieldData((state) => state.spots);
    const gps = useGps();
    const heading = useCompass((state) => state.heading);
    const accuracy = useCompass((state) => state.accuracy);
    const view = useMapView(Boolean(navTargetId || nav.spotId));
    const angle = useRef(0);
    const target = navTarget();
    if (!target) {
        return null;
    }
    const name = target.kind === 'spot' ? spotName(target.spot) : target.element.label || typeLabel(target.element);
    const now = Math.max(gps.now, Date.now());
    const fix = gps.active ? gps.fix : null;
    const stale = fix !== null && isStale(fix, now);
    const age = fix ? now - fix.at : 0;
    // With GPS on, only the own position counts, however old; the map centre is a start only without GPS.
    const origin = gps.active ? fix?.p ?? null : view?.center ?? null;
    const isRoute = target.points.length > 1;
    const progress = !isRoute || !origin ? null : fix && nav.key === target.key && nav.route ? nav.route : routeProgress(origin, target.points, 0, null);
    const to = target.points[progress?.next ?? 0];
    const arrived = fix !== null && !stale && nav.key === target.key && nav.arrived;
    const distance = origin ? shownDistance(distanceM(origin, to), targetAccuracy(target, fix?.accuracy ?? 0)) : null;
    const bearing = origin && distance && !distance.approx && !arrived ? bearingDeg(origin, to) : null;
    const reference = arrowReference({ heading, accuracy }, stale ? null : fix, view?.bearing ?? 0);
    if (bearing !== null) {
        // Continuous angle: always turn the short way, also across 180° (no full spin in the transition).
        angle.current += signed(bearing - reference.deg - angle.current);
    }
    const text = bearing !== null && origin ? bearingText(bearing, origin) : null;
    const eta = fix && !stale && !arrived ? etaSeconds(progress?.remainingM ?? distance?.meters ?? 0, nav.speed) : null;
    const offRoute = Boolean(fix && progress?.offRoute);
    const warn = offRoute && progress ? t('field.offRoute', { distance: formatDistance(shownDistance(progress.crossTrackM, fix?.accuracy ?? 0).meters) }) : null;
    const details = [
        progress && !arrived ? t('field.waypoint', { n: progress.next + 1, total: target.points.length }) : null,
        progress && !arrived ? t('field.remaining', { distance: formatDistance(shownDistance(progress.remainingM, fix?.accuracy ?? 0).meters) }) : null,
        eta !== null ? t('field.eta', { span: eta < 90 ? '1 min' : formatSpan(eta * 1000) }) : null,
        text?.hand ? t('field.handCompass', { bearing: text.hand }) : null,
        distance?.approx && !arrived ? t('field.tooCoarse') : null,
        bearing !== null ? t(reference.source === 'compass' ? 'field.arrowCompass' : reference.source === 'course' ? 'field.arrowCourse' : 'field.arrowMap') : null,
    ].filter((item): item is string => item !== null && item !== undefined);
    const from = !gps.active ? t('field.mapCenter') : fix && age >= AGE_SHOWN_MS ? t('field.age', { span: formatSpan(age) }) : null;
    return (
        <div className={`navcard ${stale ? 'is-stale' : ''} ${arrived ? 'is-arrived' : ''}`} data-testid="navcard" data-arrow={bearing !== null ? reference.source : 'none'}>
            <span className="navcard__arrow" style={bearing !== null ? { transform: `rotate(${angle.current}deg)` } : undefined} aria-hidden>
                {arrived ? <Check size={30} strokeWidth={2.5} /> : bearing !== null ? <Navigation2 size={30} strokeWidth={2} fill="currentColor" /> : <CircleDashed size={26} strokeWidth={2} />}
            </span>
            <div className="navcard__main">
                <span className="navcard__title">{t('field.navTo', { name })}</span>
                {distance ? (
                    <span className="navcard__value num" data-testid="nav-value">
                        {arrived ? `${t('field.arrived')} · ` : ''}{distance.approx && !arrived ? '≈ ' : ''}{formatDistance(distance.meters)}{text ? ` · ${text.main}` : ''}
                    </span>
                ) : (
                    <span className="navcard__value navcard__value--wait">{gps.error === 'unavailable' ? t('field.unavailable') : t('field.noFix')}</span>
                )}
                {from ? <span className="navcard__meta" data-testid="nav-from">{from}</span> : null}
                {warn ? <span className="navcard__meta" data-testid="nav-off">{warn}</span> : null}
                {details.length > 0 ? <span className="navcard__details num">{details.map((item) => <span key={item}>{item}</span>)}</span> : null}
                <span className="sr-only" role="status">{arrived ? t('field.arrived') : warn ? t('field.offRoute', { distance: '' }).trim() : ''}</span>
            </div>
            <IconButton label={t('field.navStop')} tipPos="left" onClick={stopNavigation}><X {...ICON} /></IconButton>
        </div>
    );
}
