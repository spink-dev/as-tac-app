import { useEffect, useState } from 'react';
import { Minus, Navigation2, PanelRight, Plus, Redo2, Undo2 } from 'lucide-react';
import { useT } from '../../i18n';
import { ICON, IconButton } from '../../ui/components';
import { mapRef, whenMapReady } from '../../map/MapView';
import { useUi } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { useLive } from '../../core/live/state';
import { toMgrs } from '../../core/geo/mgrs';
import { formatLngLat } from '../../core/geo/geo';
import type { LngLat } from '../../core/model/schema';
import { FieldHudButtons } from '../field/FieldHud';
import { useCompass } from '../field/compass';
import { PANELS } from '../panels/registry';
import { useTerrainHeight } from '../terrain/useTerrainHeight';
import { LOW, NARROW, useMedia } from './layout';

/** Compass rose that also resets the map to north-up. */
export function NorthButton() {
    const t = useT();
    const [bearing, setBearing] = useState(0);
    useEffect(() => whenMapReady((map) => {
        const update = () => setBearing(map.getBearing());
        map.on('rotate', update);
        update();
    }), []);
    return (
        <IconButton label={t('field.northUp')} tipPos="left" onClick={() => {
            // North-up wins over heading-up (the compass keeps showing the heading arrow).
            useCompass.setState({ headingUp: false });
            mapRef.current?.easeTo({ bearing: 0, duration: 300 });
        }}>
            <span className="north" style={{ transform: `rotate(${-bearing}deg)` }}>
                <Navigation2 size={20} strokeWidth={1.75} />
                <span className="north__n">N</span>
            </span>
        </IconButton>
    );
}

export function UndoButtons({ tipPos }: { tipPos: 'bottom' | 'left' }) {
    const t = useT();
    const canUndo = useProject((state) => state.past.length > 0);
    const canRedo = useProject((state) => state.future.length > 0);
    return (
        <>
            <IconButton label={t('common.undo')} tipPos={tipPos} disabled={!canUndo} data-testid="undo" onClick={() => {
                const label = useProject.getState().undo();
                if (label) {
                    useUi.getState().toast(`${t('common.undo')}: ${label}`);
                }
            }}>
                <Undo2 {...ICON} />
            </IconButton>
            <IconButton label={t('common.redo')} tipPos={tipPos} disabled={!canRedo} data-testid="redo" onClick={() => useProject.getState().redo()}>
                <Redo2 {...ICON} />
            </IconButton>
        </>
    );
}

/** The counterpart of the tool rail: every panel by name, one click away. */
function PanelRail() {
    const t = useT();
    const panel = useUi((state) => (state.sheet === 'closed' ? null : state.panel));
    const unread = useLive((state) => state.unread);
    return (
        <nav className="panelrail hud" aria-label={t('ws.panels')} data-testid="panel-rail">
            {PANELS.map(({ id, label, icon: Icon }) => (
                <button key={id} id={`rail-${id}`} type="button" className="panelrail__btn" aria-pressed={panel === id} onClick={() => useUi.getState().openPanel(id)}>
                    <Icon size={18} strokeWidth={1.75} />
                    <span>{t(label)}</span>
                    {id === 'live' && unread > 0 ? <span className="tab__badge num">{unread}</span> : null}
                </button>
            ))}
        </nav>
    );
}

/** Phones have no room for the rail: one button opens the panels, their tabs lead on from there. */
function PanelsButton() {
    const t = useT();
    const open = useUi((state) => state.panel !== null && state.sheet !== 'closed');
    return (
        <div className="hud hud--stack">
            <IconButton label={t('ws.panels')} tipPos="left" pressed={open} data-panels-button data-testid="panels-button" onClick={() => {
                const { panel, openPanel } = useUi.getState();
                openPanel(panel ?? 'layers');
            }}>
                <PanelRight {...ICON} />
            </IconButton>
        </div>
    );
}

export function usePanelRail(): boolean {
    const narrow = useMedia(NARROW);
    const low = useMedia(LOW);
    return !narrow && !low;
}

export function MapHud() {
    const t = useT();
    const mode = useUi((state) => state.mode);
    const readOnly = useProject((state) => state.readOnly);
    const narrow = useMedia(NARROW);
    const rail = usePanelRail();
    const editing = mode === 'plan' && !readOnly;
    return (
        <div className="hud-right" data-mode={mode}>
            <div className="hud hud--stack">
                <NorthButton />
                <span className="hud__sep only-fine" />
                <span className="only-fine">
                    <IconButton label={t('ws.zoomIn')} tipPos="left" onClick={() => mapRef.current?.zoomIn({ duration: 200 })}><Plus {...ICON} /></IconButton>
                </span>
                <span className="only-fine">
                    <IconButton label={t('ws.zoomOut')} tipPos="left" onClick={() => mapRef.current?.zoomOut({ duration: 200 })}><Minus {...ICON} /></IconButton>
                </span>
            </div>
            <FieldHudButtons />
            {narrow && editing ? <div className="hud hud--stack"><UndoButtons tipPos="left" /></div> : null}
            {mode === 'briefing' ? null : rail ? <PanelRail /> : !narrow || !editing ? <PanelsButton /> : null}
        </div>
    );
}

function niceScale(metersPerPixel: number, maxPx: number) {
    const max = metersPerPixel * maxPx;
    const pow = 10 ** Math.floor(Math.log10(max));
    const step = [5, 2, 1].map((n) => n * pow).find((n) => n <= max) ?? pow;
    return { meters: step, px: step / metersPerPixel };
}

/** Scale bar plus MGRS / lat-lng readout of the cursor (mouse) or the crosshair (touch, keyboard). */
export function Readout() {
    const cursor = useUi((state) => state.cursor);
    const input = useUi((state) => state.input);
    const coordFormat = usePrefs((state) => state.coordFormat);
    const set = usePrefs((state) => state.set);
    const [center, setCenter] = useState<LngLat | null>(null);
    const [scale, setScale] = useState<{ meters: number; px: number } | null>(null);
    useEffect(() => whenMapReady((map) => {
        const update = () => {
            const c = map.getCenter();
            setCenter([c.lng, c.lat]);
            const mpp = (40075016.686 * Math.cos((c.lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
            setScale(niceScale(mpp, 96));
        };
        map.on('move', update);
        update();
    }), []);
    const point = input === 'mouse' && cursor ? cursor : center;
    const height = useTerrainHeight(point);
    if (!point) {
        return null;
    }
    return (
        <button type="button" className="readout hud" onClick={() => set({ coordFormat: coordFormat === 'mgrs' ? 'latlng' : 'mgrs' })} title="MGRS ↔ WGS84" data-testid="readout">
            {scale ? (
                <span className="scalebar" aria-label={`${scale.meters} m`}>
                    <span className="scalebar__bar" style={{ width: scale.px }} />
                    <span className="num">{scale.meters >= 1000 ? `${scale.meters / 1000} km` : `${scale.meters} m`}</span>
                </span>
            ) : null}
            <span className="readout__coord data">{coordFormat === 'mgrs' ? toMgrs(point, 5) : formatLngLat(point)}</span>
            {height ? <span className="readout__height num" data-testid="readout-height">▲ {height}</span> : null}
        </button>
    );
}
