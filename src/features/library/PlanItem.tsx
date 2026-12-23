import { useRef, useState, type FormEvent } from 'react';
import { Check, CloudDownload, Copy, History, MapPinOff, Pencil, Pin, PinOff, Share2, Trash2, TriangleAlert } from 'lucide-react';
import { formatBytes, relativeTime, useT } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { FORMAT_VERSION } from '../../core/model/schema';
import type { ProjectIndexRow } from '../../core/storage/db';
import type { AreaMeta } from '../../core/areas/types';
import { Button, ICON, IconButton } from '../../ui/components';
import { areaLabel } from '../areas/AreaCatalog';
import { useDownloads } from '../areas/downloads';
import type { MapState } from './model';
import { MapPreview } from './preview/MapPreview';
import { RowMenu, type MenuItem } from './RowMenu';

export interface PlanActions {
    open: (row: ProjectIndexRow) => void;
    rename: (row: ProjectIndexRow, name: string) => void;
    duplicate: (row: ProjectIndexRow) => void;
    share: (row: ProjectIndexRow) => void;
    pin: (row: ProjectIndexRow) => void;
    fromBackup: (row: ProjectIndexRow) => void;
    loadMap: (row: ProjectIndexRow) => void;
    remove: (row: ProjectIndexRow) => void;
}

interface Props {
    row: ProjectIndexRow;
    areas: readonly AreaMeta[];
    map: MapState;
    pinned: boolean;
    hasBackup: boolean;
    /** Show the base map only (after Streamer Safe). */
    shielded: boolean;
    actions: PlanActions;
}

/** Is this plan's map here? Said for every plan: in a field without signal it decides everything. */
export function MapStateText({ state }: { state: MapState }) {
    const t = useT();
    if (state.kind === 'none') {
        return <span className="map-state"><MapPinOff size={14} aria-hidden="true" /> {t('new.noAreaShort')}</span>;
    }
    if (state.kind === 'here') {
        return <span className="map-state map-state--ok"><Check size={14} strokeWidth={2.25} aria-hidden="true" /> {t('library.mapHere')}</span>;
    }
    return (
        <span className="map-state map-state--warn">
            <TriangleAlert size={14} aria-hidden="true" /> {state.kind === 'loadable' ? t('library.mapLoadable', { size: formatBytes(state.bytes) }) : t('library.mapMissing')}
        </span>
    );
}

function RenameForm({ row, onDone }: { row: ProjectIndexRow; onDone: (name: string | null) => void }) {
    const t = useT();
    // Enter, Escape and leaving the field all end the rename; only the first one counts.
    const settled = useRef(false);
    const finish = (name: string | null) => {
        if (!settled.current) {
            settled.current = true;
            onDone(name);
        }
    };
    return (
        <form className="plan-item__rename" onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            finish(new FormData(event.currentTarget).get('name') as string);
        }}>
            <input
                name="name"
                className="input"
                aria-label={t('common.rename')}
                defaultValue={row.name}
                maxLength={120}
                autoFocus
                onFocus={(event) => event.target.select()}
                onBlur={(event) => finish(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        finish(null);
                    }
                }}
            />
            <IconButton label={t('common.save')} type="submit"><Check {...ICON} /></IconButton>
        </form>
    );
}

function usePlanItem({ row, map, pinned, hasBackup, actions }: Props) {
    const t = useT();
    const [renaming, setRenaming] = useState(false);
    const root = useRef<HTMLElement | null>(null);
    const items: MenuItem[] = [
        { id: 'share', label: t('library.share'), icon: <Share2 size={16} />, run: () => actions.share(row) },
        { id: 'pin', label: t(pinned ? 'library.unpin' : 'library.pin'), icon: pinned ? <PinOff size={16} /> : <Pin size={16} />, run: () => actions.pin(row) },
        { id: 'rename', label: t('common.rename'), icon: <Pencil size={16} />, run: () => setRenaming(true) },
        { id: 'duplicate', label: t('common.duplicate'), icon: <Copy size={16} />, run: () => actions.duplicate(row) },
        ...(map.kind === 'loadable' ? [{ id: 'map', label: t('library.loadMap'), icon: <CloudDownload size={16} />, run: () => actions.loadMap(row) }] : []),
        ...(hasBackup ? [{ id: 'backup', label: t('library.restoreBackup'), icon: <History size={16} />, run: () => actions.fromBackup(row) }] : []),
        { id: 'delete', label: t('common.delete'), icon: <Trash2 size={16} />, run: () => actions.remove(row), danger: true },
    ];
    const rename = renaming ? (
        <RenameForm row={row} onDone={(name) => {
            setRenaming(false);
            if (name !== null) {
                actions.rename(row, name);
            }
            requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('.row-menu button')?.focus({ preventScroll: true }));
        }} />
    ) : null;
    return { root, rename, menu: <RowMenu label={t('library.moreFor', { name: row.name })} items={items} /> };
}

function Badges({ row, pinned }: { row: ProjectIndexRow; pinned: boolean }) {
    const t = useT();
    const newer = (row.formatVersion ?? 1) > FORMAT_VERSION;
    if (!row.live && !newer && !pinned) {
        return null;
    }
    return (
        <span className="plan-item__badges">
            {pinned ? <span className="badge"><Pin size={12} aria-hidden="true" /> {t('library.pinned')}</span> : null}
            {row.live ? <span className="badge badge--accent">{t('library.live')}</span> : null}
            {newer ? <span className="badge badge--warn" title={t('library.errorNewer')}>{t('library.newer')}</span> : null}
        </span>
    );
}

/** The plan last worked on, as a large map: one press and it is open again. */
export function PlanHero(props: Props) {
    const { row, areas, map, pinned, shielded, actions } = props;
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const loading = useDownloads((state) => (row.areaId ? state.installs[row.areaId] !== undefined : false));
    const { root, rename, menu } = usePlanItem(props);
    return (
        <article className="plan-hero" ref={root} aria-labelledby={`plan-${row.id}`} data-testid="plan-hero">
            {/* The picture opens the plan too; the button below says so in words. */}
            <button type="button" className="plan-hero__map" tabIndex={-1} aria-hidden="true" onClick={() => actions.open(row)}>
                <MapPreview large areaId={row.areaId} installed={areas.find((area) => area.id === row.areaId)} plan={shielded ? undefined : row} />
            </button>
            <div className="plan-hero__bar">
                <div className="plan-hero__text">
                    {rename ?? <h2 id={`plan-${row.id}`} className="plan-hero__title">{row.name}</h2>}
                    <p className="plan-item__meta">
                        <span>{row.areaId ? areaLabel(row.areaId, areas) : t('new.noAreaShort')}</span>
                        <span>{t('library.elements', { n: row.elementCount })}</span>
                        <span>{t('library.updated', { when: relativeTime(row.updatedAt, locale) })}</span>
                    </p>
                    <div className="plan-hero__state">
                        {map.kind === 'none' ? null : <MapStateText state={map} />}
                        {map.kind === 'loadable' ? <Button small disabled={loading} onClick={() => actions.loadMap(row)}>{t(loading ? 'new.installing' : 'library.loadMap')}</Button> : null}
                        <Badges row={row} pinned={pinned} />
                    </div>
                </div>
                <div className="plan-hero__do">
                    <Button variant="primary" onClick={() => actions.open(row)} aria-label={t('library.continueWith', { name: row.name })} data-testid="open-plan">{t('library.continue')}</Button>
                    {menu}
                </div>
            </div>
        </article>
    );
}

export function PlanCard(props: Props) {
    const { row, areas, map, pinned, shielded, actions } = props;
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const { root, rename, menu } = usePlanItem(props);
    const text = (
        <>
            <span className="plan-card__title">{row.name}</span>
            <span className="plan-item__meta">
                <span>{row.areaId ? areaLabel(row.areaId, areas) : t('new.noAreaShort')}</span>
                <span>{t('library.updated', { when: relativeTime(row.updatedAt, locale) })}</span>
            </span>
            {map.kind === 'none' ? null : <MapStateText state={map} />}
            <Badges row={row} pinned={pinned} />
        </>
    );
    const preview = <MapPreview areaId={row.areaId} installed={areas.find((area) => area.id === row.areaId)} plan={shielded ? undefined : row} className="plan-card__map" />;
    return (
        <li className="plan-card" ref={root as React.RefObject<HTMLLIElement | null>} data-testid="plan-card">
            {rename ? (
                <div className="plan-card__open">
                    {preview}
                    <div className="plan-card__text">{rename}</div>
                </div>
            ) : (
                <button type="button" className="plan-card__open" onClick={() => actions.open(row)} data-testid="open-plan">
                    {preview}
                    <span className="plan-card__text">{text}</span>
                </button>
            )}
            {rename ? null : menu}
        </li>
    );
}
