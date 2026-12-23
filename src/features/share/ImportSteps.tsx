import { useEffect, useId, useState } from 'react';
import { useT, t as translate } from '../../i18n';
import { Button, Field } from '../../ui/components';
import { AreaOptions } from '../areas/AreaCatalog';
import { BUNDLED_AREAS, areaCenter, bundledArea, ensureArea, listAreas } from '../../core/areas/store';
import { defaultCountry, startChoice } from '../../core/areas/catalog';
import type { AreaMeta } from '../../core/areas/types';
import type { Bounds } from '../../core/geo/geo';
import { usePrefs } from '../../core/store/prefs';
import { createProject } from '../../core/model/factory';
import { LIMITS, MAX, type LngLat } from '../../core/model/schema';
import { closeProject, createAndOpen, useRoute } from '../../core/store/route';
import { canEdit } from '../../core/actions';
import { mutate, useProject } from '../../core/store/project';
import { addImageMap } from '../../core/images';
import { prepareImage } from '../../core/storage/assets';
import { toast } from '../../core/store/ui';
import { mapRef } from '../../map/ref';
import { areaErrorText } from '../areas/areaErrors';
import type { GeoImport } from './geoFiles';

interface StepProps {
    file: File;
    onDone: () => void;
    onError: (reason: string) => void;
}

const baseName = (file: File) => file.name.replace(/\.[^.]+$/, '').slice(0, MAX.projectName).trim();

/** The open plan, when its user may change it. */
function useEditablePlan() {
    const open = useRoute((state) => state.route.name === 'workspace');
    const project = useProject((state) => state.project);
    return open && project && canEdit() ? project : null;
}

function useInstalled(): AreaMeta[] | null {
    const [installed, setInstalled] = useState<AreaMeta[] | null>(null);
    useEffect(() => {
        void listAreas().then(setInstalled).catch(() => setInstalled([]));
    }, []);
    return installed;
}

/** Leave an open plan first; false when it could not be saved (then nothing is created). */
async function leavePlan(): Promise<boolean> {
    return useRoute.getState().route.name !== 'workspace' || closeProject();
}

/** A picture on its own: a new plan with it as image map, or one more map in the open plan. */
export function PictureStep({ file, onDone, onError }: StepProps) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const plan = useEditablePlan();
    const installed = useInstalled();
    const selectId = useId();
    const [choice, setChoice] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [url, setUrl] = useState<string | null>(null);
    const areaId = choice ?? (installed ? startChoice(defaultCountry(), locale, new Set(installed.map((area) => area.id)), navigator.onLine).areaId : '');

    useEffect(() => {
        const next = URL.createObjectURL(file);
        setUrl(next);
        return () => URL.revokeObjectURL(next);
    }, [file]);

    const run = async (work: () => Promise<void>) => {
        setBusy(true);
        try {
            await work();
        } catch (error) {
            console.warn('picture import failed', error);
            onError(translate('import.errorPicture'));
        } finally {
            setBusy(false);
        }
    };

    const inNewPlan = () => run(async () => {
        // Checked before anything is created: an unreadable picture must not leave an empty plan behind.
        await prepareImage(file);
        try {
            await ensureArea(areaId);
        } catch (error) {
            onError(areaErrorText(error));
            return;
        }
        const area = (await listAreas()).find((candidate) => candidate.id === areaId);
        if (!area || !(await leavePlan())) {
            return;
        }
        onDone();
        await createAndOpen(createProject({ name: baseName(file) || t('library.fallbackName'), areaId, center: areaCenter(area.bounds), zoom: 14 }));
        await addImageMap(file, { center: areaCenter(area.bounds), bounds: area.bounds });
    });

    const inThisPlan = () => run(async () => {
        const map = mapRef.current;
        if (map) {
            const b = map.getBounds();
            onDone();
            await addImageMap(file, { center: [map.getCenter().lng, map.getCenter().lat], bounds: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] });
        }
    });

    return (
        <div className="stack" data-testid="import-picture">
            {url ? <img className="import-picture" src={url} alt="" /> : null}
            <p className="dialog__lead">{t('import.pictureLead')}</p>
            <Field label={t('import.pictureArea')} htmlFor={selectId}>
                <select id={selectId} className="select" value={areaId} onChange={(event) => setChoice(event.target.value)}>
                    <AreaOptions installed={installed ?? []} />
                </select>
            </Field>
            <div className="row-gap wrap">
                <Button variant="primary" data-autofocus disabled={busy || !areaId} onClick={() => void inNewPlan()} data-testid="picture-new-plan">{t(busy ? 'import.working' : 'import.pictureNew')}</Button>
                {plan ? <Button disabled={busy} onClick={() => void inThisPlan()}>{t('import.intoPlan')}</Button> : null}
            </div>
        </div>
    );
}

const contains = (bounds: Bounds, [lng, lat]: LngLat) => lng >= bounds[0] && lng <= bounds[2] && lat >= bounds[1] && lat <= bounds[3];

/** Routes, points and areas from a GPX or KML file. */
export function GeoStep({ file, content, onDone, onError }: StepProps & { content: GeoImport }) {
    const t = useT();
    const plan = useEditablePlan();
    const installed = useInstalled();
    const [busy, setBusy] = useState(false);
    const center: LngLat = [(content.bounds[0] + content.bounds[2]) / 2, (content.bounds[1] + content.bounds[3]) / 2];
    // The base map it lies on: one on the device first, then a catalogue field.
    const area = installed?.find((candidate) => contains(candidate.bounds, center)) ?? BUNDLED_AREAS.find((candidate) => contains(candidate.bounds, center)) ?? null;

    const inNewPlan = async () => {
        setBusy(true);
        try {
            if (!(await leavePlan())) {
                return;
            }
            const project = createProject({ name: baseName(file) || t('library.fallbackName'), areaId: area?.id ?? null, center, zoom: 14 });
            project.elements.push(...content.elements);
            onDone();
            await createAndOpen(project);
        } catch (error) {
            console.warn('storing import failed', error);
            onError(translate('error.storage'));
        } finally {
            setBusy(false);
        }
    };

    const inThisPlan = () => {
        if (plan && plan.elements.length + content.elements.length > LIMITS.elements) {
            onError(translate('import.errorGeoRoom'));
            return;
        }
        if (mutate(t('import.geoTitle'), (draft) => {
            draft.elements.push(...content.elements);
        })) {
            onDone();
            mapRef.current?.fitBounds(content.bounds, { padding: 80, maxZoom: 17, duration: 0 });
            toast(t('import.geoAdded'), { tone: 'ok' });
        }
    };

    return (
        <div className="stack" data-testid="import-geo">
            <div className="import-summary">
                <strong className="import-summary__name">{file.name}</strong>
                <ul className="import-summary__counts num">
                    {content.lines ? <li>{t('import.geoLines', { n: content.lines })}</li> : null}
                    {content.points ? <li>{t('import.geoPoints', { n: content.points })}</li> : null}
                    {content.areas ? <li>{t('import.geoAreas', { n: content.areas })}</li> : null}
                </ul>
            </div>
            {content.skipped > 0 ? <p className="notice notice--warn">{t('import.skipped', { n: content.skipped })}</p> : null}
            {installed ? <p className="field__hint">{area ? t('import.geoOnArea', { name: bundledArea(area.id)?.name ?? area.name }) : t('import.geoNoArea')}</p> : null}
            <div className="row-gap wrap">
                <Button variant={plan ? 'secondary' : 'primary'} data-autofocus={plan ? undefined : ''} disabled={busy || !installed} onClick={() => void inNewPlan()} data-testid="geo-new-plan">{t('import.geoNew')}</Button>
                {plan ? <Button variant="primary" data-autofocus disabled={busy} onClick={inThisPlan} data-testid="geo-into-plan">{t('import.intoPlan')}</Button> : null}
            </div>
        </div>
    );
}
