import { useMemo } from 'react';
import { Check, Lock, RotateCcw, Trash2, TriangleAlert } from 'lucide-react';
import { useT } from '../../i18n';
import { useUi } from '../../core/store/ui';
import { useProject, mutate } from '../../core/store/project';
import { alignActive, useAlign } from '../../map/align';
import { mapRef } from '../../map/MapView';
import { Button, IconButton, Switch } from '../../ui/components';
import { alignmentQuality, boundCount, formatError, removeControlPoint, type AlignmentQuality } from '../../core/images';
import { toastUndoable } from '../../core/actions';
import type { ImageOverlay } from '../../core/model/schema';

/** Every pair with its distance from the image's current position; a wrong one can be shown and deleted. */
function PairList({ image, quality }: { image: ImageOverlay; quality: AlignmentQuality }) {
    const t = useT();
    const focus = useAlign((state) => state.focusPair);
    const moveBound = useAlign((state) => state.moveBound);
    const points = image.controlPoints ?? [];
    // Two pairs always fit exactly; a distance of zero would only look like accuracy.
    const off = (index: number) => (points.length === 2 && quality.rmsM === null && image.fit?.method !== 'manual' ? '' : t('geo.pairOff', { m: formatError(quality.residualsM[index]) }));
    const show = (index: number) => {
        useAlign.setState({ focusPair: index });
        const map = mapRef.current;
        // Above the middle: this bar covers the lower part of the map.
        map?.easeTo({ center: points[index].lngLat, offset: [0, -map.getContainer().clientHeight / 5], duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300 });
    };
    return (
        <details className="pairs" data-testid="align-pairs">
            <summary className="pairs__summary">
                {t('geo.pairList')}
                {quality.suspect !== null ? <span className="badge badge--danger">{t('geo.pair', { n: quality.suspect + 1 })}: {t('geo.pairSuspect')}</span> : null}
            </summary>
            {points.length > 2 && points.length < quality.isolateFrom ? <p className="field__hint">{t('geo.isolate', { n: quality.isolateFrom })}</p> : null}
            <ul className="pairs__list">
                {points.map((_, index) => (
                    <li key={index} className={`pairs__row ${focus === index ? 'is-active' : ''} ${quality.suspect === index ? 'is-suspect' : ''}`}>
                        <button type="button" className="pairs__show" aria-label={[t('geo.pairShow', { n: index + 1 }), off(index), quality.suspect === index ? t('geo.pairSuspect') : ''].filter(Boolean).join(', ')} onClick={() => show(index)}>
                            <span>{t('geo.pair', { n: index + 1 })}</span>
                            <span className="num">{off(index)}</span>
                        </button>
                        {!image.locked ? (
                            <IconButton small label={t('geo.pairDelete', { n: index + 1 })} onClick={() => {
                                if (removeControlPoint(image.id, index, moveBound)) {
                                    useAlign.setState({ focusPair: null });
                                    toastUndoable(t('geo.pairDeleted', { n: index + 1 }));
                                }
                            }}><Trash2 size={16} /></IconButton>
                        ) : null}
                    </li>
                ))}
            </ul>
        </details>
    );
}

/** Step-by-step control-point alignment: image point, then the same place on the map. */
export function AlignBar() {
    const t = useT();
    const id = useUi((state) => state.imageEditId);
    // Re-render on everything alignActive() depends on.
    useUi((state) => state.mode);
    useUi((state) => state.streamer);
    useProject((state) => state.readOnly);
    const image = useProject((state) => state.project?.images.find((i) => i.id === id) ?? null);
    const project = useProject((state) => state.project);
    const pending = useAlign((state) => state.pendingPx);
    const moveBound = useAlign((state) => state.moveBound);
    const quality = useMemo(() => (image ? alignmentQuality(image) : null), [image]);
    if (!id || !image || !quality || !project || !alignActive()) {
        return null;
    }
    const pairs = image.controlPoints?.length ?? 0;
    const bound = boundCount(project, image.id);
    const aligned = Boolean(image.fit && image.fit.method !== 'manual');
    const done = () => useUi.getState().set({ imageEditId: null });
    return (
        <div className="alignbar hud" role="region" aria-label={t('align.title')} data-testid="alignbar">
            <div className="alignbar__head">
                <strong>{t('align.title')}</strong>
                <span className="muted">· {image.name}</span>
                <span className="spacer" />
                <span className="badge num">{t('align.pairs', { n: pairs })}</span>
                {quality.rmsM !== null ? (
                    <span className={`badge badge--${quality.tone} num`} data-testid="align-error" title={t('geo.errorTitle', { rms: formatError(quality.rmsM), max: formatError(quality.maxM ?? quality.rmsM) })}>
                        {quality.tone === 'ok' ? null : <TriangleAlert size={12} aria-hidden />}{t('geo.error', { m: formatError(quality.rmsM) })}
                    </span>
                ) : aligned ? <span className="badge">{t('geo.unmeasured')}</span> : null}
            </div>
            {image.locked ? (
                <p className="alignbar__step"><Lock size={16} /> {t('align.locked')}</p>
            ) : (
                <>
                    <p className="alignbar__step" aria-live="polite">
                        <span className="step-dot">{pending ? 2 : 1}</span>
                        {pending ? t('align.pickMap') : t('align.pickImage')}
                    </p>
                    {aligned && quality.rmsM === null && pairs === 2 ? <p className="field__hint">{t('align.exact')}</p> : null}
                    {quality.narrow ? <p className="alignbar__warn"><TriangleAlert size={16} aria-hidden /> {t('geo.narrow')}</p> : null}
                </>
            )}
            {pairs > 0 ? <PairList image={image} quality={quality} /> : null}
            <div className="alignbar__row">
                <label className="alignbar__opacity">
                    <span className="field__label">{t('common.opacity')}</span>
                    <input type="range" className="range" min={15} max={100} value={Math.round(image.opacity * 100)} onChange={(event) => mutate(t('common.opacity'), (draft) => {
                        const target = draft.images.find((i) => i.id === image.id);
                        if (target) {
                            target.opacity = Number(event.target.value) / 100;
                        }
                    }, { key: `img-op:${image.id}` })} />
                </label>
                {bound > 0 && !image.locked ? <Switch checked={moveBound} onChange={(value) => useAlign.setState({ moveBound: value })}>{t('align.moveElements')} ({bound})</Switch> : null}
            </div>
            <div className="alignbar__row alignbar__actions">
                {!image.locked ? (
                    <Button variant="ghost" disabled={pairs === 0 && !pending} onClick={() => {
                        useAlign.setState({ pendingPx: null, focusPair: null });
                        mutate(t('align.reset'), (draft) => {
                            const target = draft.images.find((i) => i.id === image.id);
                            if (target) {
                                delete target.controlPoints;
                                // The placement stays; its fit quality no longer applies.
                                target.fit = { method: 'manual' };
                            }
                        });
                    }}><RotateCcw size={16} /> {t('align.reset')}</Button>
                ) : null}
                <span className="spacer" />
                <Button variant="primary" onClick={done} data-testid="align-done"><Check size={16} /> {t('common.done')}</Button>
            </div>
            {!image.locked && pairs === 0 ? <p className="field__hint">{t('align.lead')}</p> : null}
        </div>
    );
}
