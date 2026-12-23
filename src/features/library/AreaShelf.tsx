import { useId, useState, lazy, Suspense, type ComponentType } from 'react';
import { Download, ExternalLink, HardDrive, MapPlus, Search, Trash2 } from 'lucide-react';
import { formatBytes, useT } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { showDialog } from '../../core/store/dialogs';
import { toast } from '../../core/store/ui';
import { exportAreaFile } from '../../core/areas/files';
import { saveFile } from '../../core/files/save';
import { areaUsers, bundledArea, removeArea, restoreArea } from '../../core/areas/store';
import { countryName } from '../../core/areas/catalog';
import type { AreaMeta, BundledArea } from '../../core/areas/types';
import { Button, ICON, IconButton } from '../../ui/components';
import { CountrySelect, useCountries } from '../areas/AreaCatalog';
import { installField, useDownloads } from '../areas/downloads';
import { quietly } from '../../ui/onDemand';
import { searchFields } from './model';
import { MapPreview } from './preview/MapPreview';
import { useLibrarySession } from './session';

// Reading elevation data is not needed to show the start screen. Without it the line is simply missing.
const TerrainDownload = lazy(async (): Promise<{ default: ComponentType<{ area: AreaMeta }> }> => {
    let loaded: ComponentType<{ area: AreaMeta }> = () => null;
    await quietly(async () => {
        loaded = (await import('../terrain/TerrainDownload')).TerrainDownload;
    });
    return { default: loaded };
});

/** Plans that need an area: the stored ones and those whose deletion can still be undone. */
async function usersOf(id: string): Promise<string[]> {
    const undoable = useLibrarySession.getState().trash.flatMap((plan) => (plan.index?.areaId === id ? [plan.index.name] : []));
    return [...await areaUsers(id), ...undoable];
}

/** Base maps on this device, and the catalogue of prepared fields to add. */
export function AreaShelf({ areas, country, onCountry, refresh }: { areas: readonly AreaMeta[]; country: string; onCountry: (country: string) => void; refresh: () => Promise<void> }) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const countries = useCountries();
    const searchId = useId();
    const [query, setQuery] = useState('');
    const searching = query.trim().length > 0;
    const fields = searching ? searchFields(query, locale) : countries.find((group) => group.country === country)?.areas ?? [];

    async function uninstall(area: AreaMeta) {
        const names = await usersOf(area.id);
        if (names.length > 0) {
            const shown = names.slice(0, 2).map((name) => `«${name}»`).join(', ');
            toast(names.length > 2 ? t('library.areaUsedMore', { name: area.name, plans: shown, n: names.length - 2 }) : t('library.areaUsed', { name: area.name, plans: shown }), { tone: 'warn' });
            return;
        }
        const row = await removeArea(area.id);
        await refresh();
        if (row) {
            toast(t('library.areaRemoved', { name: area.name }), { action: { label: t('common.undo'), run: () => void restoreArea(row).then(refresh) } });
        }
    }

    return (
        <section aria-labelledby="areas-title" className="lib__card shelf">
            <div className="row-gap">
                <h2 id="areas-title" className="lib__h">{t('library.areas')}</h2>
                <div className="spacer" />
                <Button small variant="ghost" onClick={() => showDialog('areaDownload')}>
                    <Download size={16} /> {t('area.download')}
                </Button>
            </div>
            <h3 className="lib__sub">{t('area.installedTitle')}</h3>
            {areas.length === 0 ? (
                <p className="field__hint">{t('area.noneInstalled')}</p>
            ) : (
                <ul className="area-list" data-testid="area-installed">
                    {areas.map((area) => (
                        <li key={area.id} className="area-item">
                            <div className="area-row">
                                <MapPreview areaId={area.id} installed={area} size={0.4} className="area-row__map" />
                                <div className="list-row__main">
                                    <span className="list-row__title">{area.name}</span>
                                    <span className="list-row__meta">{[bundledArea(area.id)?.place, formatBytes(area.byteSize).replace(' ', '\u00a0')].filter(Boolean).join(' · ')}</span>
                                </div>
                                <IconButton label={t('library.planOnArea', { name: area.name })} tipPos="left" onClick={() => showDialog('newPlan', { areaId: area.id })}>
                                    <MapPlus {...ICON} />
                                </IconButton>
                                <IconButton label={t('library.exportArea', { name: area.name })} tipPos="left" onClick={() => void exportAreaFile(area.id).then(({ blob, filename }) => saveFile(blob, filename)).catch(() => toast(t('error.generic'), { tone: 'danger' }))}>
                                    <Download {...ICON} />
                                </IconButton>
                                <IconButton label={t('library.removeArea', { name: area.name })} tipPos="left" onClick={() => void uninstall(area)}>
                                    <Trash2 {...ICON} />
                                </IconButton>
                            </div>
                            <Suspense fallback={null}><TerrainDownload area={area} /></Suspense>
                        </li>
                    ))}
                </ul>
            )}
            <h3 className="lib__sub">{t('library.fields')}</h3>
            <div className="lib-search">
                <label htmlFor={searchId} className="sr-only">{t('library.searchFields')}</label>
                <Search size={18} aria-hidden="true" />
                <input id={searchId} type="search" className="input" value={query} placeholder={t('library.searchFields')} onChange={(event) => setQuery(event.target.value)} data-testid="field-search" />
            </div>
            {searching ? null : <CountrySelect value={country} onChange={onCountry} />}
            <p className="sr-only" role="status">{searching ? t('library.fieldHits', { n: fields.length }) : ''}</p>
            <ul className="area-list" data-testid="area-catalog">
                {fields.map((field) => <FieldRow key={field.id} field={field} here={areas.some((area) => area.id === field.id)} country={searching ? countryName(field.country, locale) : null} />)}
            </ul>
            {searching ? (
                <div className="shelf__elsewhere">
                    <p className="field__hint">{fields.length === 0 ? t('library.noFieldHit') : t('library.fieldElsewhere')}</p>
                    <Button small onClick={() => showDialog('areaDownload', { query: query.trim() })}><Search size={16} /> {t('library.searchOnMap')}</Button>
                </div>
            ) : null}
            <p className="field__hint">{t('area.attribution')}</p>
        </section>
    );
}

function FieldRow({ field, here, country }: { field: BundledArea; here: boolean; country: string | null }) {
    const t = useT();
    const progress = useDownloads((state) => state.installs[field.id]);
    return (
        <li className="area-row">
            <MapPreview areaId={field.id} size={0.4} className="area-row__map" />
            <div className="list-row__main">
                <span className="list-row__title">{field.name}</span>
                <span className="list-row__meta">{[field.place, country, formatBytes(field.bytes).replace(' ', '\u00a0')].filter(Boolean).join(' · ')}</span>
                {progress !== undefined ? (
                    <div className="progress" role="progressbar" aria-label={t('area.installNamed', { name: field.name })} aria-valuenow={Math.round(progress * 100)}><div className="progress__bar" style={{ transform: `scaleX(${Math.max(0.04, progress)})` }} /></div>
                ) : null}
            </div>
            {field.website ? (
                <a className="icon-btn" href={field.website} target="_blank" rel="noopener noreferrer" aria-label={t('area.website', { name: field.name })} data-tip={t('area.website', { name: field.name })} data-tip-pos="left">
                    <ExternalLink {...ICON} />
                </a>
            ) : null}
            {here ? (
                <span className="badge badge--ok">{t('area.installed')}</span>
            ) : (
                <Button small onClick={() => void installField(field.id)} disabled={progress !== undefined} aria-label={t('area.installNamed', { name: field.name })} data-testid="area-install">
                    <HardDrive size={16} /> {t('area.installShort')}
                </Button>
            )}
        </li>
    );
}
