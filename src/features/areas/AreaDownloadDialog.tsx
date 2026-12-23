import { useEffect, useId, useRef, useState } from 'react';
import { useOnline } from '../../core/net';
import type { Map as MlMap } from 'maplibre-gl';
import { LocateFixed, Search, WifiOff } from 'lucide-react';
import { useT, formatBytes } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { useDialogs } from '../../core/store/dialogs';
import { Button, CountUp, Dialog, Field, ICON, IconButton, Segmented } from '../../ui/components';
import { MaplibreMap } from '../../map/engine';
import { areaKm2, cachedTiles, MAX_AREA_KM2 } from '../../core/areas/overpass';
import { defaultCountry, startField } from '../../core/areas/catalog';
import { areaCenter } from '../../core/areas/store';
import { searchPlaces, type PlaceResult } from '../../core/areas/search';
import { boundsSizeM, formatDistance, type Bounds } from '../../core/geo/geo';
import { toast } from '../../core/store/ui';
import { mapLocale, mapRef } from '../../map/ref';
import { DownloadBar } from './DownloadBar';
import { cancelAreaDownload, dismissDownload, downloadFraction, startAreaDownload, useDownloads, type PlanDraft } from './downloads';
import { FRAME_SIZES, frameMeters, frameZoom, sizeCovering, type FrameSize } from './frame';

function onlineStyle() {
    return {
        version: 8 as const,
        sources: {
            osm: {
                type: 'raster' as const,
                tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
                tileSize: 256,
                maxzoom: 19,
                attribution: '© OpenStreetMap-Mitwirkende',
            },
        },
        layers: [
            { id: 'bg', type: 'background' as const, paint: { 'background-color': '#dfe3df' } },
            { id: 'osm', type: 'raster' as const, source: 'osm' },
        ],
    };
}

export interface AreaDownloadPayload {
    /** Opened from «Neuer Plan»: go back there, also when nothing was downloaded. */
    returnTo?: 'newPlan';
    draft?: PlanDraft;
    /** A place to look for, typed elsewhere. It is searched only on pressing the button. */
    query?: string;
}

export function AreaDownloadDialog() {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const open = useDialogs((state) => state.open === 'areaDownload');
    const payload = useDialogs((state) => state.payload as AreaDownloadPayload | null);
    const hide = useDialogs((state) => state.hide);
    const show = useDialogs((state) => state.show);
    const job = useDownloads((state) => state.job);
    const container = useRef<HTMLDivElement>(null);
    const frame = useRef<HTMLDivElement>(null);
    const map = useRef<MlMap | null>(null);
    const [bounds, setBounds] = useState<Bounds | null>(null);
    const [query, setQuery] = useState('');
    const [results, setResults] = useState<PlaceResult[] | null>(null);
    const [name, setName] = useState('');
    // The chosen frame size; null once the map was zoomed by hand.
    const [size, setSize] = useState<FrameSize | null>(2);
    const sizeRef = useRef<FrameSize | null>(2);
    const online = useOnline();
    const searchAbort = useRef<AbortController | null>(null);
    const [searching, setSearching] = useState(false);
    const [locating, setLocating] = useState(false);
    const nameId = useId();
    const searchId = useId();

    const chooseSize = (next: FrameSize | null) => {
        sizeRef.current = next;
        setSize(next);
    };

    const zoomFor = (meters: FrameSize, lat: number) => frameZoom(frameMeters(meters), frame.current?.clientWidth ?? 300, lat);

    useEffect(() => {
        if (!open) {
            return;
        }
        setQuery(payload?.query ?? '');
        chooseSize(2);
        // The dialog's body mounts on open; wait a frame for its layout.
        const id = requestAnimationFrame(() => {
            if (!container.current) {
                return;
            }
            const here = mapRef.current?.getCenter();
            const field = startField(defaultCountry(), locale);
            const start: [number, number] = here ? [here.lng, here.lat] : field ? areaCenter(field.bounds) : [8.54, 47.37];
            const instance = new MaplibreMap({
                container: container.current,
                style: onlineStyle(),
                center: start,
                zoom: zoomFor(2, start[1]),
                maxPitch: 0,
                dragRotate: false,
                attributionControl: { compact: true },
                locale: mapLocale(),
            });
            instance.touchZoomRotate.disableRotation();
            instance.keyboard.disableRotation();
            const update = () => {
                const box = frame.current?.getBoundingClientRect();
                const host = container.current?.getBoundingClientRect();
                if (!box || !host) {
                    return;
                }
                const a = instance.unproject([box.left - host.left, box.bottom - host.top]);
                const b = instance.unproject([box.right - host.left, box.top - host.top]);
                setBounds([a.lng, a.lat, b.lng, b.lat]);
            };
            // Metres per pixel change with the latitude and the frame's size on screen: keep the
            // chosen size true to the ground, and with it the number of parts to download.
            const settle = () => {
                if (sizeRef.current) {
                    const zoom = zoomFor(sizeRef.current, instance.getCenter().lat);
                    if (Math.abs(zoom - instance.getZoom()) > 0.0005) {
                        instance.jumpTo({ zoom });
                    }
                }
                update();
            };
            instance.on('zoomstart', (event) => {
                if ((event as { originalEvent?: Event }).originalEvent) {
                    chooseSize(null);
                }
            });
            instance.on('move', update);
            instance.on('moveend', settle);
            instance.on('resize', settle);
            map.current = instance;
            update();
        });
        return () => {
            cancelAnimationFrame(id);
            searchAbort.current?.abort();
            map.current?.remove();
            map.current = null;
            setBounds(null);
            setSearching(false);
            setLocating(false);
            setResults(null);
            setQuery('');
            setName('');
        };
        // Only when the dialog opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    // Finished while this dialog is in front: on to the plan, or done. (Closed: see DownloadChip.)
    useEffect(() => {
        if (!open || job?.state !== 'done' || !job.area) {
            return;
        }
        toast(t('area.saved', { name: job.area.name }), { tone: 'ok' });
        const { area } = job;
        dismissDownload();
        if (payload?.returnTo === 'newPlan') {
            show('newPlan', { areaId: area.id, draft: payload.draft });
        } else {
            hide();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, job]);

    /** Close. A running download goes on; from «Neuer Plan» the way back keeps what was typed. */
    function leave() {
        if (payload?.returnTo === 'newPlan' && job?.state !== 'running') {
            dismissDownload();
            show('newPlan', { draft: payload.draft });
        } else {
            hide();
        }
    }

    function goTo(center: [number, number], next: FrameSize) {
        chooseSize(next);
        map.current?.flyTo({ center, zoom: zoomFor(next, center[1]), duration: 600 });
    }

    async function runSearch() {
        if (searching) {
            return;
        }
        const controller = new AbortController();
        searchAbort.current = controller;
        setSearching(true);
        try {
            const found = await searchPlaces(query, locale, controller.signal);
            if (!controller.signal.aborted) {
                setResults(found);
            }
        } catch {
            if (!controller.signal.aborted) {
                toast(t('area.searchFailed'), { tone: 'warn' });
            }
        } finally {
            if (!controller.signal.aborted) {
                setSearching(false);
            }
        }
    }

    function pick(result: PlaceResult) {
        setResults(null);
        setName(result.name);
        goTo(result.center, result.bounds ? sizeCovering(result.bounds) : 2);
    }

    /** One look at the position, on this press only: it moves the map and is kept nowhere. */
    function locate() {
        setLocating(true);
        navigator.geolocation.getCurrentPosition((position) => {
            setLocating(false);
            goTo([position.coords.longitude, position.coords.latitude], sizeRef.current ?? 2);
        }, () => {
            setLocating(false);
            toast(t('area.locateFailed'), { tone: 'warn' });
        }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
    }

    const km2 = bounds ? areaKm2(bounds) : 0;
    const measured = bounds ? boundsSizeM(bounds) : null;
    const tooLarge = km2 > MAX_AREA_KM2;
    const running = job?.state === 'running' ? job : null;
    const fraction = running ? downloadFraction(running) : null;
    const resumable = bounds !== null && cachedTiles(bounds) > 0;

    return (
        <Dialog
            open={open}
            wide
            onClose={leave}
            title={t('area.title')}
            footer={running ? (
                <>
                    <Button variant="ghost" onClick={cancelAreaDownload}>{t('area.stop')}</Button>
                    <div className="spacer" />
                    <Button variant="primary" onClick={hide}>{t('area.inBackground')}</Button>
                </>
            ) : (
                <>
                    <span className="area-dl__size num" aria-live="polite">
                        {measured ? t('area.size', { w: formatDistance(measured.width), h: formatDistance(measured.height) }) : null}
                        {tooLarge ? <strong className="area-dl__warn"> · {t('area.tooLarge', { max: MAX_AREA_KM2 })}</strong> : null}
                    </span>
                    <div className="spacer" />
                    <Button variant="ghost" onClick={leave}>{t('common.cancel')}</Button>
                    <Button variant="primary" disabled={!online || tooLarge || !bounds} onClick={() => bounds && void startAreaDownload(name.trim() || query.trim() || t('area.defaultName'), bounds, payload?.returnTo ? payload.draft ?? null : undefined)} data-testid="download-area">
                        {resumable ? t('area.resume') : t('area.download')}
                    </Button>
                </>
            )}
        >
            <div className="area-dl">
                <p className="muted area-dl__lead">{t('area.leadShort')}</p>
                {!online ? (
                    <div className="notice notice--warn"><WifiOff {...ICON} /><span>{t('area.needsNetwork')}</span></div>
                ) : null}
                {job?.state === 'failed' ? <div className="notice notice--danger" role="alert" data-testid="download-failed"><span>{job.error}</span></div> : null}
                <div className="area-dl__stage">
                <form className="area-dl__search" role="search" onSubmit={(event) => {
                    event.preventDefault();
                    void runSearch();
                }}>
                    <label htmlFor={searchId} className="sr-only">{t('area.search')}</label>
                    <input id={searchId} className="input" value={query} placeholder={t('area.search')} onChange={(event) => setQuery(event.target.value)} />
                    <Button type="submit" disabled={!online || searching || !query.trim()}><Search {...ICON} /><span className="sr-only">{t('common.search')}</span></Button>
                    {results ? (
                        <ul className="menu area-dl__results">
                            {results.length === 0 ? <li className="menu__item muted">{t('area.noResults')}</li> : null}
                            {results.map((result, i) => (
                                <li key={`${result.name}-${i}`}>
                                    <button type="button" className="menu__item area-dl__result" onClick={() => pick(result)}>
                                        <span className="list-row__title">{result.name}</span>
                                        <span className="list-row__meta">{result.detail}</span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </form>
                <div className="area-dl__map">
                    <div ref={container} className="area-dl__canvas" />
                    <div ref={frame} className={`area-dl__frame ${tooLarge ? 'is-too-large' : ''}`} aria-hidden />
                    {'geolocation' in navigator ? (
                        <IconButton label={t('area.locate')} tipPos="left" className="area-dl__locate" disabled={locating} onClick={locate} data-testid="area-locate"><LocateFixed {...ICON} /></IconButton>
                    ) : null}
                    {running ? (
                        <div className="area-dl__busy" data-testid="download-running">
                            <strong>{running.phase === 'download' ? t('area.downloading') : running.phase === 'wait' ? t('area.retryIn', { s: running.bytes }) : t('area.converting')}</strong>
                            <span className="num">
                                {running.phase === 'download' && running.part && running.part.total > 1 ? `${t('area.part', { done: Math.min(running.part.done + 1, running.part.total), total: running.part.total })} · ` : ''}
                                {running.phase === 'wait' ? null : <CountUp value={running.bytes} format={(n) => formatBytes(Math.round(n))} />}
                            </span>
                            <DownloadBar fraction={fraction} />
                        </div>
                    ) : null}
                </div>
                </div>
                <div className="area-dl__row">
                    <Field label={t('area.frame')}>
                        <Segmented block value={size === null ? 'free' : String(size)} onChange={(value) => {
                            const center = map.current?.getCenter();
                            if (center) {
                                goTo([center.lng, center.lat], Number(value) as FrameSize);
                            }
                        }} options={FRAME_SIZES.map((km) => ({ value: String(km), label: `${km} km` }))} />
                    </Field>
                    <Field label={t('area.name')} htmlFor={nameId}>
                        <input id={nameId} className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder={t('area.namePlaceholder')} />
                    </Field>
                </div>
                <p className="field__hint area-dl__source">{t('area.attribution')} · Overpass API · Nominatim</p>
            </div>
        </Dialog>
    );
}
