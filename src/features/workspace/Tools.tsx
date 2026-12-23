import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
    Building2, Check, Circle, ClipboardPaste, Compass as CompassIcon, Cross, Crosshair, Diamond, Eraser, Flag, FlagTriangleRight, Hexagon, Magnet, MapPin, Mountain, MoreHorizontal,
    MousePointer2, PanelRight, Pencil, RotateCcw, Route, Ruler, Shield, SquareDashedMousePointer, Type, TriangleAlert, Undo2, X,
} from 'lucide-react';
import { useT } from '../../i18n';
import { useUi, DRAW_COLORS, setSnap, toast, type ToolId } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { MARKER_TYPES, ROUTE_STYLES, ZONE_CATEGORIES, armTool, canEdit, pasteAt } from '../../core/actions';
import { clipboard } from '../../core/clipboard';
import { shortcutHint } from '../../core/shortcuts/registry';
import { cancelDraft, canFinish, finishDraft, mapCenter, placeAtCenter, removeLastDraftPoint } from '../../map/interaction';
import { ICON, IconButton } from '../../ui/components';
import { MARKER_COLORS, ROUTE_COLORS, ZONE_COLORS } from '../../map/planFeatures';
import type { MarkerType } from '../../core/model/schema';
import { formatArea, formatDistance, pathLengthM } from '../../core/geo/geo';
import { bearingLabel } from '../../core/geo/bearingLabel';
import { alignActive } from '../../map/align';
import { PANELS } from '../panels/registry';
import { draftInfo } from './draftInfo';
import { focusMap } from './focus';
import { useMeasured } from './layout';

const TOOL_ICONS: Record<ToolId, typeof MapPin> = {
    select: MousePointer2, marker: MapPin, route: Route, zone: Hexagon, text: Type, draw: Pencil, erase: Eraser, bearing: CompassIcon, measure: Ruler,
};
const TOOL_ORDER: ToolId[] = ['select', 'marker', 'route', 'zone', 'text', 'draw', 'erase', 'bearing', 'measure'];
const DOCK_PRIMARY: ToolId[] = ['select', 'marker', 'route', 'zone', 'draw'];

/** Tools that set points: they snap, and they work with the crosshair. */
const POINT_TOOLS: ToolId[] = ['marker', 'route', 'zone', 'text', 'bearing', 'measure'];

export const MARKER_ICONS: Record<MarkerType, typeof MapPin> = {
    unit: Shield, enemy: Diamond, objective: Crosshair, medic: Cross, respawn: RotateCcw, danger: TriangleAlert, hq: Flag, custom: MapPin, poi: Building2, flag: FlagTriangleRight,
};

function useToolLabel() {
    const t = useT();
    const keybinds = usePrefs((state) => state.keybinds);
    return (tool: ToolId) => {
        const hint = shortcutHint(`tool.${tool}`, keybinds);
        return hint ? `${t(`tool.${tool}`)} (${hint})` : t(`tool.${tool}`);
    };
}

function toggleSnap() {
    const on = !useUi.getState().snap;
    setSnap(on);
    return on;
}

function SnapButton() {
    const t = useT();
    const snap = useUi((state) => state.snap);
    const hint = shortcutHint('edit.snap', usePrefs((state) => state.keybinds));
    return (
        <IconButton label={`${snap ? t('ws.snapOn') : t('ws.snapOff')}${hint ? ` (${hint})` : ''}`} pressed={snap} onPointerDown={(event) => event.preventDefault()} onClick={toggleSnap} data-testid="snap">
            <Magnet {...ICON} />
        </IconButton>
    );
}

/** Desktop: vertical rail. Phones: bottom dock with the five most used tools. */
export function ToolRail() {
    const t = useT();
    const tool = useUi((state) => state.tool);
    const mode = useUi((state) => state.mode);
    const readOnly = useProject((state) => state.readOnly);
    const panel = useUi((state) => state.panel);
    const sheet = useUi((state) => state.sheet);
    const label = useToolLabel();
    const [more, setMore] = useState(false);
    const measure = useMeasured('--dock-h');
    const snap = useUi((state) => state.snap);
    if (mode !== 'plan' || readOnly) {
        return null;
    }
    const button = (id: ToolId) => {
        const Icon = TOOL_ICONS[id];
        return (
            <IconButton key={id} label={label(id)} pressed={tool === id} onPointerDown={(event) => event.preventDefault()} onClick={() => {
                setMore(false);
                if (armTool(id)) {
                    // Enter now belongs to the map, not to this button again.
                    focusMap();
                }
            }} data-testid={`tool-${id}`}>
                <Icon {...ICON} />
            </IconButton>
        );
    };
    return (
        <>
            <nav className="rail hud" aria-label={t('ws.tools')}>
                {TOOL_ORDER.map(button)}
                <span className="rail__sep" />
                <SnapButton />
            </nav>
            <nav className="dock hud" aria-label={t('ws.tools')} ref={measure}>
                {DOCK_PRIMARY.map(button)}
                <div className="dock__more">
                    <IconButton label={t('common.more')} pressed={more || !DOCK_PRIMARY.includes(tool)} onClick={() => setMore(!more)} aria-expanded={more}>
                        <MoreHorizontal {...ICON} />
                    </IconButton>
                    {more ? (
                        <div className="menu dock__menu" role="menu">
                            {TOOL_ORDER.filter((id) => !DOCK_PRIMARY.includes(id)).map((id) => {
                                const Icon = TOOL_ICONS[id];
                                return (
                                    <button key={id} type="button" role="menuitem" className="menu__item" aria-current={tool === id} onClick={() => {
                                        setMore(false);
                                        armTool(id);
                                    }}>
                                        <Icon size={18} /> {t(`tool.${id}`)}
                                    </button>
                                );
                            })}
                            <button type="button" role="menuitemcheckbox" className="menu__item" aria-checked={snap} onClick={() => {
                                setMore(false);
                                toast(toggleSnap() ? t('ws.snapOn') : t('ws.snapOff'));
                            }}>
                                <Magnet size={18} /> {t('ws.snap')} {snap ? <Check size={16} /> : null}
                            </button>
                            {clipboard() ? (
                                <button type="button" role="menuitem" className="menu__item" onClick={() => {
                                    setMore(false);
                                    const center = mapCenter();
                                    if (center) {
                                        pasteAt(center);
                                    }
                                }}>
                                    <ClipboardPaste size={18} /> {t('ws.paste')}
                                </button>
                            ) : null}
                        </div>
                    ) : null}
                </div>
                <span className="dock__sep" />
                <IconButton label={t('ws.panels')} data-panels-button pressed={panel !== null && sheet !== 'closed'} onClick={() => useUi.getState().openPanel(panel && panel !== 'inspector' ? panel : 'layers')}>
                    <PanelRight {...ICON} />
                </IconButton>
            </nav>
        </>
    );
}

/** Subtype choices of the active tool, active team and ink settings. */
export function ContextBar() {
    const t = useT();
    // Only what it shows: the whole state changes with every movement of the pointer.
    const ui = useUi(useShallow((state) => ({
        mode: state.mode, tool: state.tool, set: state.set, activeTeamId: state.activeTeamId, markerType: state.markerType, routeStyle: state.routeStyle,
        zoneShape: state.zoneShape, zoneCategory: state.zoneCategory, drawColor: state.drawColor, drawWidth: state.drawWidth, eraserPx: state.eraserPx,
    })));
    const editable = useProject(() => canEdit());
    const teams = useProject((state) => state.project?.teams ?? []);
    if (ui.mode !== 'plan' || !editable || ui.tool === 'select') {
        return null;
    }
    const teamPicker = (ui.tool === 'marker' && ['unit', 'hq', 'enemy'].includes(ui.markerType)) || (ui.tool === 'route' && ui.routeStyle !== 'boundary');
    return (
        <div className="ctxbar hud" role="toolbar" aria-label={t(`tool.${ui.tool}`)}>
            {teamPicker ? (
                <>
                    <label className="ctx-select">
                        <span className="sr-only">{t('common.team')}</span>
                        <span className="dot" style={{ ['--dot' as string]: teams.find((team) => team.id === ui.activeTeamId)?.color ?? 'transparent' }} />
                        <select value={ui.activeTeamId ?? ''} onChange={(event) => ui.set({ activeTeamId: event.target.value || null })}>
                            <option value="">{t('common.team')}: –</option>
                            {teams.map((team) => <option key={team.id} value={team.id}>{team.unitNumber ? `${team.unitNumber} · ` : ''}{team.name}</option>)}
                        </select>
                    </label>
                    <span className="ctxbar__sep" />
                </>
            ) : null}
            {ui.tool === 'marker' ? MARKER_TYPES.map((type) => {
                const Icon = MARKER_ICONS[type];
                return (
                    <button key={type} type="button" className="ctx-chip" aria-pressed={ui.markerType === type} onClick={() => ui.set({ markerType: type })} title={t(`marker.${type}`)}>
                        <Icon size={16} strokeWidth={2} color={MARKER_COLORS[type]} />
                        <span>{t(`marker.${type}`)}</span>
                    </button>
                );
            }) : null}
            {ui.tool === 'route' ? ROUTE_STYLES.map((style) => (
                <button key={style} type="button" className="ctx-chip" aria-pressed={ui.routeStyle === style} onClick={() => ui.set({ routeStyle: style })}>
                    <span className={`line-swatch line-swatch--${style}`} style={{ color: ROUTE_COLORS[style] }} />
                    <span>{t(`route.${style}`)}</span>
                </button>
            )) : null}
            {ui.tool === 'zone' ? (
                <>
                    <button type="button" className="ctx-chip" aria-pressed={ui.zoneShape === 'polygon'} onClick={() => ui.set({ zoneShape: 'polygon', draft: null })}>
                        <Hexagon size={16} /> <span>{t('zone.polygon')}</span>
                    </button>
                    <button type="button" className="ctx-chip" aria-pressed={ui.zoneShape === 'circle'} onClick={() => ui.set({ zoneShape: 'circle', draft: null })}>
                        <Circle size={16} /> <span>{t('zone.circle')}</span>
                    </button>
                    <span className="ctxbar__sep" />
                    {ZONE_CATEGORIES.map((category) => (
                        <button key={category} type="button" className="ctx-chip" aria-pressed={ui.zoneCategory === category} onClick={() => ui.set({ zoneCategory: category })}>
                            <span className="dot" style={{ ['--dot' as string]: ZONE_COLORS[category] }} />
                            <span>{t(`zone.${category}`)}</span>
                        </button>
                    ))}
                </>
            ) : null}
            {ui.tool === 'draw' ? (
                <>
                    {DRAW_COLORS.map((color, i) => (
                        <button key={color} type="button" className="swatch" style={{ ['--swatch' as string]: color }} aria-label={color} aria-pressed={ui.drawColor === i} onClick={() => ui.set({ drawColor: i })} />
                    ))}
                    <span className="ctxbar__sep" />
                    {[2, 4, 8].map((width) => (
                        <button key={width} type="button" className="ctx-chip" aria-pressed={ui.drawWidth === width} onClick={() => ui.set({ drawWidth: width })} aria-label={`${width}px`}>
                            <span className="stroke-dot" style={{ width: width + 4, height: width + 4 }} />
                        </button>
                    ))}
                </>
            ) : null}
            {ui.tool === 'erase' ? [14, 22, 36].map((px) => (
                <button key={px} type="button" className="ctx-chip" aria-pressed={ui.eraserPx === px} onClick={() => ui.set({ eraserPx: px })} aria-label={`${px}px`}>
                    <span className="stroke-dot stroke-dot--ring" style={{ width: px * 0.7, height: px * 0.7 }} />
                </button>
            )) : null}
        </div>
    );
}

/** One line telling the user what the active tool expects next. */
export function HintBar() {
    const t = useT();
    const tool = useUi((state) => state.tool);
    const draft = useUi((state) => state.draft);
    const mode = useUi((state) => state.mode);
    const markerType = useUi((state) => state.markerType);
    const zoneShape = useUi((state) => state.zoneShape);
    const readOnly = useProject((state) => state.readOnly);
    const aligning = useUi((state) => state.imageEditId);
    const input = useUi((state) => state.input);
    const multi = useUi((state) => state.multi);
    const chip = useUi((state) => state.selection.length > 0 && !(state.panel && state.sheet !== 'closed'));
    useUi((state) => state.streamer);
    if (mode !== 'plan' || readOnly || (aligning && alignActive())) {
        return null;
    }
    const started = Boolean(draft && draft.points.length > 0);
    let text: string;
    switch (tool) {
        case 'select':
            text = multi ? t('ws.hint.multi') : input === 'touch' ? t('ws.hint.touch') : t('hint.select');
            break;
        case 'marker':
            text = t('hint.marker', { type: t(`marker.${markerType}`) });
            break;
        case 'route':
            text = started ? t('hint.route.more') : t('hint.route.first');
            break;
        case 'zone':
            text = zoneShape === 'circle' ? t('hint.zone.circle') : started ? t('hint.zone.more') : t('hint.zone.first');
            break;
        default:
            text = t(`hint.${tool}` as 'hint.text');
    }
    const toggle = tool === 'select' && input === 'touch';
    // The chip and the draft bar say more than the hint; on a phone there is room for one of them.
    const quiet = chip || started;
    return (
        <div className="hintrow">
            <div className={`hintbar ${quiet ? 'hintbar--quiet' : ''}`} role="status" aria-live="polite">{text}</div>
            {toggle ? (
                <button type="button" className="hud pillbtn" aria-pressed={multi} onClick={() => useUi.getState().set({ multi: !multi })} data-testid="multi">
                    <SquareDashedMousePointer size={18} /> {t('ws.multi')}
                </button>
            ) : null}
        </div>
    );
}

/** «Hier setzen»: the next point goes where the crosshair is. Also for gloves and the keyboard. */
function PlaceHere() {
    const t = useT();
    const input = useUi((state) => state.input);
    const streamer = useUi((state) => state.streamer);
    if (input === 'mouse' || streamer !== 'off') {
        return null;
    }
    return (
        <button type="button" className="btn btn--sm" onPointerDown={(event) => event.preventDefault()} onClick={() => placeAtCenter()} data-testid="place-here">
            <Crosshair size={18} /> <span className="placehere__label">{t('ws.placeHere')}</span>
        </button>
    );
}

/** The armed tool's actions: distances, place here, finish. Without a draft it is «Hier setzen» and «Fertig». */
export function DraftBar() {
    const t = useT();
    const draft = useUi((state) => state.draft);
    const measure = useUi((state) => state.measure);
    const tool = useUi((state) => state.tool);
    const mode = useUi((state) => state.mode);
    const input = useUi((state) => state.input);
    const streamer = useUi((state) => state.streamer);
    const readOnly = useProject((state) => state.readOnly);
    const unit = usePrefs((state) => state.bearingUnit);
    const northRef = usePrefs((state) => state.northRef);
    if (measure && !draft && streamer === 'off') {
        return (
            <div className="draftbar hud">
                <span className="draftbar__info num"><Ruler size={16} /> {formatDistance(pathLengthM(measure))}</span>
                {PANELS.some((panel) => panel.id === 'terrain') ? (
                    <button type="button" className="btn btn--sm" onClick={() => useUi.getState().openPanel('terrain')}><Mountain size={18} /> {t('ws.profile')}</button>
                ) : null}
                <PlaceHere />
                <IconButton label={t('common.close')} onClick={() => cancelDraft()}><X {...ICON} /></IconButton>
            </div>
        );
    }
    if (!draft || draft.tool === 'draw' || draft.points.length === 0) {
        if (mode !== 'plan' || readOnly || tool === 'select' || input !== 'touch') {
            return null;
        }
        return (
            <div className="draftbar hud" data-testid="armedbar">
                {POINT_TOOLS.includes(tool) ? <PlaceHere /> : null}
                <button type="button" className="btn btn--primary btn--sm" onClick={() => useUi.getState().setTool('select')} data-testid="tool-done">
                    <Check size={18} /> {t('common.done')}
                </button>
            </div>
        );
    }
    const info = draftInfo(draft);
    return (
        <div className="draftbar hud" data-testid="draftbar">
            {streamer === 'off' ? (
                <span className="draftbar__info num" data-testid="draft-info">
                    {info.leg ? (
                        <>
                            <span className={info.leg.live ? 'is-live' : ''}>{bearingLabel(info.leg.bearing, info.leg.from, unit, northRef)} · {formatDistance(info.leg.meters)}</span>
                            <strong>{info.crosses ? t('geo.crosses') : info.areaM2 !== null ? formatArea(info.areaM2) : `Σ ${formatDistance(info.totalM)}`}</strong>
                        </>
                    ) : t('ws.firstPoint')}
                </span>
            ) : null}
            <span className="draftbar__actions">
                <IconButton label={t('draft.cancel')} onPointerDown={(event) => event.preventDefault()} onClick={() => cancelDraft()}><X {...ICON} /></IconButton>
                <IconButton label={t('draft.undoPoint')} onPointerDown={(event) => event.preventDefault()} onClick={() => removeLastDraftPoint()}><Undo2 {...ICON} /></IconButton>
                <PlaceHere />
                {canFinish(draft.tool, draft.points.length) ? (
                    <button type="button" className="btn btn--primary btn--sm" onPointerDown={(event) => event.preventDefault()} onClick={() => finishDraft()} data-testid="finish-draft">
                        <Check size={18} /> {t('draft.finish')}
                    </button>
                ) : null}
            </span>
        </div>
    );
}
