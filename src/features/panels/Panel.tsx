import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { createPortal } from 'react-dom';
import gsap from 'gsap';
import { Check, Ellipsis, X } from 'lucide-react';
import { useT } from '../../i18n';
import { useUi, type PanelId, type SheetSnap } from '../../core/store/ui';
import { useLive } from '../../core/live/state';
import { ICON, IconButton, prefersReducedMotion, useSmoothScroll } from '../../ui/components';
import { Inspector } from './Inspector';
import { LayersPanel } from './LayersPanel';
import { TeamsPanel } from './TeamsPanel';
import { SettingsPanel } from './SettingsPanel';
import { LogPanel } from './LogPanel';
import { PANEL_EXTENSIONS, PANELS, type PanelMeta } from './registry';

const CORE: Partial<Record<PanelId, ComponentType>> = { inspector: Inspector, layers: LayersPanel, teams: TeamsPanel, settings: SettingsPanel, log: LogPanel };

function componentOf(id: PanelId): ComponentType | undefined {
    return CORE[id] ?? PANEL_EXTENSIONS.find((extension) => extension.id === id)?.Component;
}

const SNAP_VH: Record<Exclude<SheetSnap, 'closed'>, number> = { peek: 0.34, half: 0.6, full: 0.92 };

function useNarrow() {
    const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 760px)').matches);
    useEffect(() => {
        const query = window.matchMedia('(max-width: 760px)');
        const update = () => setNarrow(query.matches);
        query.addEventListener('change', update);
        return () => query.removeEventListener('change', update);
    }, []);
    return narrow;
}

const showPanel = (id: PanelId) => useUi.getState().set({ panel: id });

/** «Mehr»: the panels without a tab of their own. While one of them is open, the button carries its name. */
function MorePanels({ defs, active, unread }: { defs: PanelMeta[]; active: PanelMeta; unread: number }) {
    const t = useT();
    const [open, setOpen] = useState(false);
    const button = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const current = defs.find((def) => def.id === active.id);
    const Icon = current?.icon ?? Ellipsis;
    const badge = unread > 0 && active.id !== 'live';

    useLayoutEffect(() => {
        const anchor = button.current?.getBoundingClientRect();
        const element = menu.current;
        if (!open || !anchor || !element) {
            return;
        }
        // Outside the panel (which clips), below the button where it fits, otherwise above it.
        const { offsetWidth: width, offsetHeight: height } = element; // unaffected by the opening animation
        const below = anchor.bottom + 4;
        element.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, anchor.right - width))}px`;
        element.style.top = `${below + height + 8 <= window.innerHeight ? below : Math.max(8, anchor.top - height - 4)}px`;
        (element.querySelector<HTMLElement>('[aria-checked="true"]') ?? element.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus();
        const outside = (event: PointerEvent) => {
            const target = event.target as Node;
            if (!element.contains(target) && !button.current?.contains(target)) {
                setOpen(false);
            }
        };
        const close = () => setOpen(false);
        window.addEventListener('pointerdown', outside, true);
        window.addEventListener('resize', close);
        return () => {
            window.removeEventListener('pointerdown', outside, true);
            window.removeEventListener('resize', close);
        };
    }, [open]);

    const close = () => {
        setOpen(false);
        button.current?.focus();
    };
    return (
        <>
            <button ref={button} type="button" className={`tab tab--more ${current ? 'is-current' : ''}`} aria-haspopup="menu" aria-expanded={open} aria-label={current ? `${t(current.label)}, ${t('panel.more')}` : t('panel.more')} data-testid="panel-more" onClick={() => setOpen(!open)}>
                <Icon size={18} strokeWidth={1.75} />
                <span className="tab__label">{current ? t(current.label) : t('common.more')}</span>
                {badge ? <span className="tab__badge num">{unread}</span> : null}
            </button>
            {open ? createPortal(
                <div ref={menu} className="menu menu--panels" role="menu" aria-label={t('panel.more')} onBlur={(event) => {
                    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== button.current) {
                        setOpen(false);
                    }
                }} onKeyDown={(event) => {
                    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
                    const index = items.indexOf(document.activeElement as HTMLElement);
                    const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : null;
                    event.stopPropagation();
                    if (next !== null) {
                        event.preventDefault();
                        items[(next + items.length) % items.length]?.focus();
                    } else if (event.key === 'Escape' || event.key === 'Tab') {
                        event.preventDefault();
                        close();
                    }
                }}>
                    {defs.map((def) => {
                        const ItemIcon = def.icon;
                        const selected = def.id === active.id;
                        return (
                            <button key={def.id} type="button" role="menuitemradio" aria-checked={selected} tabIndex={-1} className="menu__item" data-panel={def.id} onClick={() => {
                                showPanel(def.id);
                                close();
                            }}>
                                <ItemIcon {...ICON} />
                                <span className="menu__label">{t(def.label)}</span>
                                {def.id === 'live' && unread > 0 ? <span className="tab__badge num">{unread}</span> : null}
                                {selected ? <Check size={16} strokeWidth={2} aria-hidden /> : null}
                            </button>
                        );
                    })}
                </div>, document.body) : null}
        </>
    );
}

/** Desktop: right-hand panel. Phone: bottom sheet with three snap points (GSAP). With `rail`, the workspace rail switches panels and the head shows only the title. */
export function PanelHost({ rail = false }: { rail?: boolean }) {
    const t = useT();
    const panel = useUi((state) => state.panel);
    const sheet = useUi((state) => state.sheet);
    const mode = useUi((state) => state.mode);
    const unread = useLive((state) => state.unread);
    const narrow = useNarrow();
    const ref = useRef<HTMLElement>(null);
    const drag = useRef<{ startY: number; startH: number } | null>(null);
    const body = useSmoothScroll<HTMLDivElement>();
    const defs = PANELS.filter((def) => componentOf(def.id));
    const tabs = defs.filter((def) => def.primary);
    const open = panel !== null && sheet !== 'closed' && mode !== 'briefing';
    const active = defs.find((def) => def.id === panel) ?? defs[0];

    useEffect(() => {
        document.getElementById(`tab-${active.id}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [active.id, open]);

    useEffect(() => {
        const element = ref.current;
        if (!element || !narrow) {
            if (element) {
                gsap.set(element, { clearProps: 'height' });
            }
            return;
        }
        const target = open ? window.innerHeight * (SNAP_VH[sheet as Exclude<SheetSnap, 'closed'>] ?? SNAP_VH.peek) : 0;
        if (prefersReducedMotion()) {
            gsap.set(element, { height: target });
        } else {
            gsap.to(element, { height: target, duration: 0.32, ease: 'expo.out', overwrite: true });
        }
    }, [open, sheet, narrow]);

    const onPointerDown = (event: React.PointerEvent) => {
        if (!narrow || !ref.current) {
            return;
        }
        (event.target as HTMLElement).setPointerCapture(event.pointerId);
        drag.current = { startY: event.clientY, startH: ref.current.getBoundingClientRect().height };
    };
    const onPointerMove = (event: React.PointerEvent) => {
        if (!drag.current || !ref.current) {
            return;
        }
        const height = Math.max(0, Math.min(window.innerHeight * 0.95, drag.current.startH - (event.clientY - drag.current.startY)));
        gsap.set(ref.current, { height });
    };
    const onPointerUp = (event: React.PointerEvent) => {
        if (!drag.current || !ref.current) {
            return;
        }
        const moved = event.clientY - drag.current.startY;
        const height = ref.current.getBoundingClientRect().height / window.innerHeight;
        drag.current = null;
        if (Math.abs(moved) < 6) {
            const order: SheetSnap[] = ['peek', 'half', 'full'];
            useUi.getState().set({ sheet: order[(order.indexOf(sheet) + 1) % order.length] });
            return;
        }
        // Nearest snap point; a flick far below the peek closes the sheet.
        const options: [SheetSnap, number][] = [['closed', 0], ['peek', SNAP_VH.peek], ['half', SNAP_VH.half], ['full', SNAP_VH.full]];
        const nearest = options.reduce((best, option) => (Math.abs(option[1] - height) < Math.abs(best[1] - height) ? option : best));
        if (nearest[0] === 'closed') {
            useUi.getState().openPanel(null);
        } else {
            useUi.getState().set({ sheet: nearest[0] });
            gsap.to(ref.current, { height: window.innerHeight * SNAP_VH[nearest[0] as Exclude<SheetSnap, 'closed'>], duration: 0.28, ease: 'expo.out' });
        }
    };

    if (!open && !narrow) {
        return null;
    }
    const Body = componentOf(active.id);
    const TitleIcon = active.icon;
    const labelledByTab = !rail && active.primary;
    return (
        <aside ref={ref} className={`panel ${open ? 'is-open' : ''}`} aria-label={t(active.label)} aria-hidden={!open} data-testid="panel">
            <div className="panel__grip" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
                <span className="panel__handle" />
            </div>
            <div className="panel__head">
                {rail ? (
                    <h2 className="panel__title"><TitleIcon {...ICON} aria-hidden /> {t(active.label)}</h2>
                ) : (
                    <>
                        <div className="tabs" role="tablist" aria-label={t('panel.tabs')} onKeyDown={(event) => {
                            // Roving focus: arrows / Home / End move between tabs and activate them.
                            const index = tabs.findIndex((def) => def.id === active.id);
                            const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? index + 1
                                : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? Math.max(index, 0) - 1
                                    : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
                            if (next === null) {
                                return;
                            }
                            event.preventDefault();
                            event.stopPropagation();
                            const target = tabs[(next + tabs.length) % tabs.length];
                            showPanel(target.id);
                            requestAnimationFrame(() => document.getElementById(`tab-${target.id}`)?.focus());
                        }}>
                            {tabs.map((def, index) => {
                                const Icon = def.icon;
                                const selected = def.id === active.id;
                                return (
                                    <button key={def.id} id={`tab-${def.id}`} type="button" role="tab" className="tab" aria-selected={selected} aria-controls="panel-body" tabIndex={selected || (!active.primary && index === 0) ? 0 : -1} onClick={() => showPanel(def.id)}>
                                        <Icon size={18} strokeWidth={1.75} />
                                        <span className="tab__label">{t(def.label)}</span>
                                    </button>
                                );
                            })}
                        </div>
                        <MorePanels defs={defs.filter((def) => !def.primary)} active={active} unread={unread} />
                    </>
                )}
                <IconButton label={t('common.close')} onClick={() => useUi.getState().openPanel(null)}><X {...ICON} /></IconButton>
            </div>
            <div className="panel__body" ref={body}>
                <div className="panel__content" role={labelledByTab ? 'tabpanel' : 'group'} id="panel-body" aria-labelledby={labelledByTab ? `tab-${active.id}` : undefined} aria-label={labelledByTab ? undefined : t(active.label)} tabIndex={0}>
                    {open && Body ? <Body /> : null}
                </div>
            </div>
        </aside>
    );
}
