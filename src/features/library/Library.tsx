import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DatabaseBackup, Download, EyeOff, FileUp, Map as MapIcon, Plus, Radio, ScanLine, Search, Wifi, WifiOff } from 'lucide-react';
import { t, useT } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { Button, ICON, Segmented, useSmoothScroll, useStaggerIn } from '../../ui/components';
import { AppearanceToggle, BrandMark, LanguageToggle } from '../../ui/Brand';
import { showDialog } from '../../core/store/dialogs';
import { deleteProject, duplicateStored, listProjects, loadProject, plansWithBackup, restoreBackup, restoreDeleted, saveProject } from '../../core/storage/projects';
import { kvGet, type ProjectIndexRow } from '../../core/storage/db';
import { openProject } from '../../core/store/route';
import { toast } from '../../core/store/ui';
import { bundledArea, listAreas } from '../../core/areas/store';
import { defaultCountry, startChoice } from '../../core/areas/catalog';
import { areaLabel, useCountries } from '../areas/AreaCatalog';
import { installField } from '../areas/downloads';
import type { AreaMeta } from '../../core/areas/types';
import { checkForUpdate, usePwa } from '../../core/pwa';
import { useOnline } from '../../core/net';
import { astacFilename, exportAstac } from '../../core/files/astac';
import { shareFile } from '../../core/files/save';
import { showDamagedPlan } from '../share/SaveSafety';
import { UpdateBanner } from '../update/Update';
import { backupStatus } from '../../core/files/backup';
import { storageBreakdown, type StorageBreakdown } from '../../core/storage/usage';
import { backupAll, backupDue, protectStorage, remindLater, unsavedSince, usePersistence, type BackupState } from './backup';
import { DeviceCard } from './DeviceCard';
import { AreaShelf } from './AreaShelf';
import { LegacyBanner } from './LegacyBanner';
import { freeName, mapState, matches, readListPrefs, SEARCH_FROM, sortPlans, SORTS, writeListPrefs, type ListPrefs } from './model';
import { PlanCard, PlanHero, type PlanActions } from './PlanItem';
import { prunePreviews } from './preview/cache';
import { MapPreview } from './preview/MapPreview';
import { dropFromUndo, keepForUndo, useLibrarySession } from './session';

/** Why a stored plan did not open, in words (never a raw error). */
export function openFailed(error: unknown, plan?: { id: string; name: string }) {
    const code = error instanceof Error ? error.message : '';
    if (code === 'newer') {
        toast(t('library.errorNewer'), { tone: 'warn', action: { label: t('update.check'), run: () => void checkForUpdate(true) } });
    } else if (code === 'invalid') {
        if (plan) {
            showDamagedPlan({ id: plan.id, name: plan.name });
        } else {
            toast(t('library.errorInvalid'), { tone: 'danger' });
        }
    } else {
        toast(t('error.generic'), { tone: 'danger' });
    }
}

export function Library() {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const [projects, setProjects] = useState<ProjectIndexRow[] | null>(null);
    const [areas, setAreas] = useState<AreaMeta[]>([]);
    const [lastId, setLastId] = useState<string | null>(null);
    const [storage, setStorage] = useState<StorageBreakdown | null>(null);
    const [backup, setBackup] = useState<(BackupState & { since: number }) | null>(null);
    const [later, setLater] = useState(false);
    const refused = usePersistence((state) => state.refused);
    const [storageProblem, setStorageProblem] = useState<'newer' | 'unavailable' | null>(null);
    const [backups, setBackups] = useState<Set<string>>(new Set());
    const [list, setList] = useState(readListPrefs);
    const [query, setQuery] = useState('');
    // Phones show one of the two; wide screens both side by side.
    const [tab, setTab] = useState<'plans' | 'areas'>('plans');
    const countries = useCountries();
    const [country, setCountry] = useState(() => defaultCountry());
    const online = useOnline();
    const pwa = usePwa();
    const shielded = useLibrarySession((state) => state.shielded);
    const scroller = useSmoothScroll<HTMLDivElement>();
    const listRef = useStaggerIn<HTMLUListElement>([projects === null]);
    const title = useRef<HTMLHeadingElement>(null);
    // The first suggestion: the start field of the country the catalogue shows (offline with none of
    // its fields on the device, Mahlwinkel).
    const start = bundledArea(startChoice(country, locale, new Set(areas.map((area) => area.id)), online).areaId);

    const refresh = useCallback(async () => {
        try {
            const [p, a, last] = await Promise.all([listProjects(), listAreas(), kvGet<string | null>('lastProject', null).catch(() => null)]);
            setProjects(p);
            setAreas(a);
            setLastId(last);
            setBackups(await plansWithBackup().catch(() => new Set<string>()));
            setStorageProblem(null);
            // Measuring may take a moment: nobody waits for it, and a failure is no storage problem.
            void Promise.all([backupStatus(), storageBreakdown()]).then(([status, measured]) => {
                setBackup({ ...status, since: unsavedSince(status) });
                setStorage(measured);
                return p.length + a.length > 0 ? protectStorage(measured.persisted) : undefined;
            }).catch((error: unknown) => console.warn('storage could not be measured', error));
            void prunePreviews(new Set(p.map((row) => row.id)), new Set(a.map((area) => area.id)));
        } catch (error) {
            console.error('local storage unavailable', error);
            // A database from a newer app this one cannot open, or no storage at all (private window, disk full).
            setStorageProblem((error as { name?: string })?.name === 'VersionError' || (error as { name?: string })?.name === 'UpgradeError' ? 'newer' : 'unavailable');
            setProjects((current) => current ?? []);
        }
    }, []);

    useEffect(() => {
        void refresh();
        const onChange = () => void refresh();
        window.addEventListener('focus', onChange);
        window.addEventListener('as-tac:library-changed', onChange);
        return () => {
            window.removeEventListener('focus', onChange);
            window.removeEventListener('as-tac:library-changed', onChange);
        };
    }, [refresh]);

    const changeList = (patch: Partial<ListPrefs>) => {
        const next = { ...list, ...patch };
        setList(next);
        writeListPrefs(next);
    };

    const actions: PlanActions = {
        open: (row) => void openProject(row.id).catch((error: unknown) => openFailed(error, row)),
        async remove(row) {
            // The stored rows themselves, so undo also works for plans this version can't open.
            const removed = await deleteProject(row.id);
            keepForUndo(removed);
            await refresh();
            title.current?.focus({ preventScroll: true });
            // Deleting here ends nothing for the others; say where the owner finds it again.
            const paths = removed.ownTracks?.length ?? 0;
            const done = t(removed.link?.role === 'owner' ? 'library.deletedOnline' : 'library.deleted');
            toast(paths > 0 ? `${done.replace(/\.$/, '')}. ${t('field.pathsGone', { n: paths })}` : done, {
                action: {
                    label: t('common.undo'),
                    run: () => {
                        dropFromUndo(removed);
                        void restoreDeleted(removed).then(refresh);
                    },
                },
            });
        },
        async fromBackup(row) {
            try {
                const copy = await restoreBackup(row.id);
                toast(t('library.restoredBackup', { name: copy.name }), { tone: 'ok' });
            } catch (error) {
                openFailed(error);
            }
            await refresh();
        },
        async duplicate(row) {
            await duplicateStored(row.id, freeName(row.name, new Set(plans.map((plan) => plan.name)))).catch(openFailed);
            await refresh();
        },
        async share(row) {
            try {
                const project = await loadProject(row.id);
                const { blob } = await exportAstac(project, { includeArea: true });
                if (await shareFile(blob, astacFilename(project), project.name) === 'refused') {
                    toast(t('library.savedInstead'));
                }
            } catch (error) {
                openFailed(error);
            }
        },
        async rename(row, name) {
            const trimmed = name.trim();
            if (!trimmed || trimmed === row.name) {
                return;
            }
            // The change date stays: a new name is no work on the plan and must not reorder the list.
            await loadProject(row.id).then((project) => saveProject({ ...project, name: trimmed })).catch(openFailed);
            await refresh();
        },
        pin: (row) => changeList({ pins: list.pins.includes(row.id) ? list.pins.filter((id) => id !== row.id) : [...list.pins, row.id] }),
        loadMap: (row) => {
            if (row.areaId) {
                void installField(row.areaId);
            }
        },
    };

    const pins = useMemo(() => new Set(list.pins), [list.pins]);
    const plans = projects ?? [];
    const fieldOf = (row: ProjectIndexRow) => (row.areaId ? areaLabel(row.areaId, areas) : t('new.noAreaShort'));
    const searchable = plans.length >= SEARCH_FROM;
    const searching = searchable && query.trim().length > 0;
    const hero = searching ? null : plans.find((row) => row.id === lastId) ?? plans[0] ?? null;
    const shown = sortPlans(plans.filter((row) => row !== hero && (!searching || matches(query, row.name, fieldOf(row), bundledArea(row.areaId)?.place))), list.sort, pins, fieldOf, locale);
    const item = (row: ProjectIndexRow) => ({ row, areas, map: mapState(row.areaId, areas, pwa.offlineReady), pinned: pins.has(row.id), hasBackup: backups.has(row.id), shielded, actions });

    const statusText = pwa.offlineReady ? t('library.appOffline') : online ? t('common.online') : t('common.offline');
    const openActions = (
        <>
            <Button onClick={() => showDialog('import')}>
                <FileUp {...ICON} /> {t('library.open')}
            </Button>
            <Button onClick={() => showDialog('qrReceive')} data-testid="library-receive">
                <ScanLine {...ICON} /> {t('relay.receive')}
            </Button>
            <Button onClick={() => showDialog('join')}>
                <Radio {...ICON} /> {t('library.join')}
            </Button>
        </>
    );

    return (
        <div className="lib" ref={scroller}>
            <div className="lib__inner">
                <header className="lib__head">
                    <div className="lib__brand">
                        <BrandMark size={30} />
                        <span className="lib__word">AS-TAC</span>
                    </div>
                    <div className="spacer" />
                    <span className={`badge lib__status ${pwa.offlineReady ? 'badge--ok' : ''}`} title={statusText}>
                        {online ? <Wifi size={14} strokeWidth={2} aria-hidden="true" /> : <WifiOff size={14} strokeWidth={2} aria-hidden="true" />}
                        <span className="lib__status-text">{statusText}</span>
                    </span>
                    <LanguageToggle />
                    <AppearanceToggle />
                </header>

                <UpdateBanner />
                {storageProblem ? (
                    <div className="notice notice--danger update-banner" role="alert" data-testid="storage-problem">
                        <span className="spacer">{t(storageProblem === 'newer' ? 'storage.newer' : 'error.storage')}</span>
                        {storageProblem === 'newer' ? <Button small onClick={() => void checkForUpdate(true)}>{t('update.check')}</Button> : null}
                    </div>
                ) : null}

                <LegacyBanner onImported={() => void refresh()} />

                {shielded && plans.length > 0 ? (
                    <div className="notice update-banner" data-testid="shielded">
                        <EyeOff {...ICON} />
                        <span className="spacer">{t('library.shielded')}</span>
                        <Button small onClick={() => useLibrarySession.setState({ shielded: false })}>{t('library.unshield')}</Button>
                    </div>
                ) : null}

                <div className="lib__tabs">
                    <Segmented block label={t('library.view')} value={tab} onChange={setTab} options={[{ value: 'plans', label: t('library.title') }, { value: 'areas', label: t('library.tabAreas') }]} />
                </div>

                <div className="lib__grid" data-tab={tab}>
                    <section className="lib__plans" aria-labelledby="plans-title">
                        <h1 id="plans-title" className="sr-only" tabIndex={-1} ref={title}>{t('library.title')}</h1>
                        {projects === null ? (
                            <div className="skeleton lib__loading" />
                        ) : plans.length === 0 ? (
                            <div className="lib__empty">
                                {start ? <MapPreview large areaId={start.id} installed={areas.find((area) => area.id === start.id)} className="lib__empty-map" /> : null}
                                <div className="lib__empty-text">
                                    <h2>{t('library.empty.title')}</h2>
                                    <p>{t('library.empty.body', { n: countries.reduce((sum, group) => sum + group.areas.length, 0), countries: countries.length })}</p>
                                    <div className="row-gap wrap">
                                        {start ? (
                                            <Button variant="primary" aria-label={t('library.startOn', { name: start.name })} onClick={() => showDialog('newPlan', { areaId: start.id })}>
                                                <MapIcon {...ICON} /> {start.name.split(' · ')[0]}
                                            </Button>
                                        ) : null}
                                        <Button onClick={() => showDialog('newPlan', { country })}>
                                            <MapIcon {...ICON} /> {t('library.pickField')}
                                        </Button>
                                        <Button variant="ghost" onClick={() => showDialog('areaDownload')}>
                                            <Download {...ICON} /> {t('new.downloadArea')}
                                        </Button>
                                    </div>
                                </div>
                            </div>
                        ) : hero ? <PlanHero key={hero.id} {...item(hero)} /> : null}

                        <div className="lib__actions">
                            <Button onClick={() => showDialog('newPlan')} data-testid="new-plan">
                                <Plus {...ICON} /> {t('library.new')}
                            </Button>
                            {openActions}
                        </div>

                        {refused && plans.length > 0 && storage && !storage.persisted ? (
                            <p className="notice notice--warn lib__phone" data-testid="persist-refused-phone">{t('device.notPersistent')}</p>
                        ) : null}

                        {backup && !later && backupDue(backup, backup.since) ? (
                            <div className="notice update-banner backup-reminder" data-testid="backup-reminder">
                                <DatabaseBackup {...ICON} />
                                <span className="spacer">{t('backup.reminder', { n: backup.changed })}</span>
                                <Button small onClick={() => void backupAll(areas).then(refresh)}>{t('backup.all')}</Button>
                                <Button small variant="ghost" onClick={() => {
                                    remindLater();
                                    setLater(true);
                                }}>{t('backup.later')}</Button>
                            </div>
                        ) : null}

                        {searchable ? (
                            <div className="lib__tools">
                                <div className="lib-search">
                                    <label htmlFor="plan-search" className="sr-only">{t('library.search')}</label>
                                    <Search size={18} aria-hidden="true" />
                                    <input id="plan-search" type="search" className="input" value={query} placeholder={t('library.search')} onChange={(event) => setQuery(event.target.value)} data-testid="plan-search" />
                                </div>
                                <Segmented label={t('library.sort')} value={list.sort} onChange={(sort) => changeList({ sort })} options={SORTS.map((sort) => ({ value: sort, label: t(`library.sort.${sort}`) }))} />
                                <p className="sr-only" role="status">{searching ? t('library.hits', { n: shown.length }) : ''}</p>
                            </div>
                        ) : null}
                        {shown.length > 0 ? (
                            <>
                                {searching ? null : <h2 className="lib__h">{t('library.others')}</h2>}
                                <ul className="plan-grid" ref={listRef}>
                                    {shown.map((row) => <PlanCard key={row.id} {...item(row)} />)}
                                </ul>
                            </>
                        ) : searching ? <p className="muted">{t('library.noHit', { query: query.trim() })}</p> : null}
                    </section>

                    <aside className="lib__side">
                        <AreaShelf areas={areas} country={country} onCountry={setCountry} refresh={refresh} />
                        <DeviceCard storage={storage} backup={backup} areas={areas} refresh={refresh} />
                    </aside>
                </div>
            </div>
        </div>
    );
}
