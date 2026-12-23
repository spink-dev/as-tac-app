import { useEffect, useMemo, useState } from 'react';
import { EyeOff, Mountain, Ruler } from 'lucide-react';
import { armTool } from '../../core/actions';
import { hasArea } from '../../core/areas/store';
import type { AreaMeta } from '../../core/areas/types';
import { formatDistance } from '../../core/geo/geo';
import type { LngLat, Project } from '../../core/model/schema';
import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { useUi } from '../../core/store/ui';
import { buildProfile, type Profile } from '../../core/terrain/profile';
import type { HeightSample } from '../../core/terrain/sample';
import { lineOfSight } from '../../core/terrain/sight';
import { heightReader, loadTerrain, setTerrainView, usableTerrain, useTerrain } from '../../core/terrain/store';
import type { TerrainMeta } from '../../core/terrain/types';
import { useT } from '../../i18n';
import { Button, Segmented, Switch } from '../../ui/components';
import { registerPanel } from '../panels/registry';
import { ProfileChart } from './ProfileChart';
import { TerrainDownload } from './TerrainDownload';
import { creditedSources, terrainErrorText } from './terrainText';

const POSES = { prone: 0.3, kneeling: 1, standing: 1.7 } as const;
type Pose = keyof typeof POSES;

interface Subject {
    title: string | null;
    kind: 'measure' | 'pair' | 'element';
    points: LngLat[];
}

/** The line in question: a finished measurement, else the selected route, bearing or two objects. */
export function terrainSubject(project: Project | null, measure: LngLat[] | null, selection: string[]): Subject | null {
    if (measure && measure.length >= 2) {
        return { title: null, kind: 'measure', points: measure };
    }
    const chosen = (project?.elements ?? []).filter((element) => selection.includes(element.id));
    if (chosen.length === 1) {
        const element = chosen[0];
        const name = element.label?.trim() || null;
        if (element.kind === 'route') {
            return { title: name, kind: 'element', points: element.points };
        }
        if (element.kind === 'bearing') {
            return { title: name, kind: 'element', points: [element.start, element.end] };
        }
    }
    if (chosen.length === 2) {
        const points = chosen.flatMap((element) => (element.kind === 'marker' || element.kind === 'text' ? [element.pos] : []));
        if (points.length === 2) {
            return { title: null, kind: 'pair', points };
        }
    }
    return null;
}

function measureLine() {
    if (armTool('measure')) {
        useUi.getState().set({ measure: null });
        // On a phone the sheet covers the map that is about to be tapped.
        if (window.matchMedia('(max-width: 760px)').matches) {
            useUi.getState().openPanel(null);
        }
    }
}

function PosePicker({ label, value, onChange }: { label: string; value: Pose; onChange: (pose: Pose) => void }) {
    const t = useT();
    return (
        <div className="field">
            <span className="field__label">{label}</span>
            <Segmented block label={label} value={value} onChange={onChange} options={(Object.keys(POSES) as Pose[]).map((pose) => ({ value: pose, label: t(`terrain.pose.${pose}`), title: `${POSES[pose]} m` }))} />
        </div>
    );
}

function Line({ meta, subject }: { meta: TerrainMeta; subject: Subject }) {
    const t = useT();
    const { points } = subject;
    const [state, setState] = useState<{ profile: Profile | null; read: (point: LngLat) => HeightSample | null } | { error: string } | null>(null);
    const [from, setFrom] = useState<Pose>('standing');
    const [to, setTo] = useState<Pose>('standing');
    const key = points.map((point) => point.join(',')).join(';');
    useEffect(() => {
        let alive = true;
        // Along the whole line, not only its corners: a long leg crosses tiles its ends are not on.
        const along = points.flatMap((point, i): LngLat[] => {
            const next = points[i + 1];
            const parts = next ? Math.min(400, Math.ceil(Math.hypot(next[0] - point[0], next[1] - point[1]) / 0.0005)) : 1;
            return Array.from({ length: Math.max(1, parts) }, (_, k) => (next ? [point[0] + ((next[0] - point[0]) * k) / parts, point[1] + ((next[1] - point[1]) * k) / parts] : point));
        });
        heightReader(meta.areaId, along).then((read) => {
            if (alive) {
                setState({ profile: buildProfile(points, read), read });
            }
        }, (error: unknown) => {
            if (alive) {
                setState({ error: terrainErrorText(error) });
            }
        });
        return () => {
            alive = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [meta.areaId, meta.revision, key]);
    const read = state && 'read' in state ? state.read : null;
    const result = useMemo(() => (read && points.length === 2 ? lineOfSight(points[0], points[1], POSES[from], POSES[to], read) : null),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [read, from, to]);
    if (!state) {
        return <p className="field__hint">{t('terrain.reading')}</p>;
    }
    if ('error' in state) {
        return <div className="notice notice--warn"><span>{state.error}</span></div>;
    }
    const { profile } = state;
    if (!profile) {
        return <p className="field__hint">{t('terrain.outside')}</p>;
    }
    const steep = profile.steepest;
    const sight = result?.ok ? result : null;
    const numbers = sight ? { d: formatDistance(sight.at), n: Math.abs(sight.clearance).toFixed(1), u: sight.uncertainty.toFixed(1) } : null;
    return (
        <>
            <ProfileChart profile={profile} sight={sight} />
            <dl className="terrain-facts num" data-testid="profile-facts">
                <div><dt>{t('terrain.length')}</dt><dd>{formatDistance(profile.length)}</dd></div>
                <div><dt>{t('terrain.climb')}</dt><dd>↑ {Math.round(profile.climb)} m</dd></div>
                <div><dt>{t('terrain.descent')}</dt><dd>↓ {Math.round(profile.descent)} m</dd></div>
                <div>
                    <dt>{t('terrain.steepest')}</dt>
                    <dd>{steep && Math.abs(steep.grade) >= 0.02 ? t('terrain.steepestValue', { grade: `${steep.grade > 0 ? '+' : '−'}${Math.round(Math.abs(steep.grade) * 100)}`, d: formatDistance(steep.from) }) : t('terrain.flat')}</dd>
                </div>
            </dl>
            {profile.gaps ? <p className="field__hint">{t('terrain.gaps')}</p> : null}
            {profile.zoom <= 12 ? <p className="field__hint">{t('terrain.coarseNote')}</p> : null}
            {result ? (
                <div className="terrain-sight">
                    <div className="section__title">{t('terrain.sight')}</div>
                    {sight && numbers ? (
                        <>
                            <div className={`notice ${sight.blocked ? 'notice--warn' : ''}`} role="status" data-testid="sight" data-blocked={sight.blocked} data-close={sight.close}>
                                {sight.blocked ? <EyeOff size={18} aria-hidden /> : <Mountain size={18} aria-hidden />}
                                <span className="terrain-sight__text">
                                    <strong>{t(sight.blocked ? 'terrain.sight.blocked' : 'terrain.sight.open')}</strong>
                                    <span>{t(sight.blocked ? 'terrain.sight.blockedBy' : 'terrain.sight.spare', numbers)}</span>
                                    {sight.close ? <span>{t('terrain.sight.close')}</span> : null}
                                </span>
                            </div>
                            <PosePicker label={t('terrain.sight.from')} value={from} onChange={setFrom} />
                            <PosePicker label={t('terrain.sight.to')} value={to} onChange={setTo} />
                        </>
                    ) : <p className="field__hint" data-testid="sight-off">{t(`terrain.sight.${(result as { reason: 'coarse' | 'missing' | 'short' }).reason}`)}</p>}
                </div>
            ) : null}
        </>
    );
}

export function TerrainPanel() {
    const t = useT();
    const project = useProject((state) => state.project);
    const areaId = project?.areaId ?? null;
    const [area, setArea] = useState<AreaMeta | null>(null);
    const stored = useTerrain((state) => (areaId ? state.sets[areaId] : null));
    const view = useTerrain((state) => state.view);
    const measure = useUi((state) => state.measure);
    const selection = useUi((state) => state.selection);
    usePrefs((state) => state.locale);
    useEffect(() => {
        let alive = true;
        setArea(null);
        if (areaId) {
            void loadTerrain(areaId);
            void hasArea(areaId).then((meta) => alive && setArea(meta ?? null));
        }
        return () => {
            alive = false;
        };
    }, [areaId]);
    const subject = useMemo(() => terrainSubject(project, measure, selection), [project, measure, selection]);
    if (!areaId) {
        return <p className="field__hint">{t('terrain.noArea')}</p>;
    }
    const meta = usableTerrain(stored, area?.bounds);
    const exaggeration = meta?.exaggeration ?? 1;
    return (
        <div className="stack" data-testid="terrain-panel">
            <section className="section">
                {!meta ? <p className="field__hint">{t('terrain.what')}</p> : null}
                {area ? <TerrainDownload area={area} /> : null}
                {meta?.stats ? <p className="field__hint num">{t('terrain.range', { low: meta.stats.min.toFixed(0), high: meta.stats.max.toFixed(0) })}</p> : null}
                {meta?.quality === 'coarse' ? <div className="notice notice--warn" data-testid="terrain-coarse"><span>{t('terrain.coarseNote')}</span></div> : null}
                {meta?.quality === 'medium' ? <p className="field__hint">{t('terrain.mediumNote')}</p> : null}
            </section>
            {meta ? (
                <>
                    <section className="section">
                        <div className="section__title">
                            {t('terrain.profile')}
                            <span className="spacer" />
                            {subject ? <Button small variant="ghost" onClick={measureLine}><Ruler size={16} aria-hidden /> {t('terrain.measureNew')}</Button> : null}
                        </div>
                        {subject ? (
                            <>
                                {subject.kind !== 'element' || subject.title ? <span className="terrain-subject">{subject.kind === 'element' ? subject.title : t(`terrain.subject.${subject.kind}`)}</span> : null}
                                <Line meta={meta} subject={subject} />
                            </>
                        ) : (
                            <>
                                <p className="field__hint">{t('terrain.profileHint')}</p>
                                <Button small onClick={measureLine} data-testid="terrain-measure"><Ruler size={16} aria-hidden /> {t('terrain.measure')}</Button>
                            </>
                        )}
                    </section>
                    <section className="section">
                        <div className="section__title">{t('terrain.view')}</div>
                        <Switch checked={view.hillshade} onChange={(hillshade) => setTerrainView({ hillshade })}>{t('terrain.hillshade')}</Switch>
                        {view.hillshade && exaggeration > 1 ? <p className="field__hint" data-testid="terrain-exaggeration">{t('terrain.exaggerated', { n: exaggeration })}</p> : null}
                        <Switch checked={view.contours} onChange={(contours) => setTerrainView({ contours })}>{t('terrain.contours')} <span className="terrain-interval num">{t('terrain.interval', { n: meta.interval ?? 0 })}</span></Switch>
                    </section>
                    <section className="section terrain-sources">
                        <p className="field__hint">
                            <a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener noreferrer">© Mapterhorn</a>
                        </p>
                        {creditedSources(meta).map((source) => (
                            <p key={source.id} className="field__hint">
                                {source.website ? <a href={source.website} target="_blank" rel="noopener noreferrer">{source.producer}</a> : source.producer}
                                {` · ${source.name}${source.year ? ` (${source.year})` : ''} · ${source.license}`}
                            </p>
                        ))}
                    </section>
                </>
            ) : null}
        </div>
    );
}

registerPanel('terrain', 'panel.terrain', TerrainPanel);
