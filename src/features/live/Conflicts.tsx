import { useEffect, useMemo, useState } from 'react';
import { Copy, Crosshair, Download, Undo2 } from 'lucide-react';
import { canEdit } from '../../core/actions';
import { astacFilename, exportAstac } from '../../core/files/astac';
import { shareFile } from '../../core/files/save';
import { currentValue, decide, finishShelf, openKept, revert, shelfPlan, useKept, type DecisionResult, type KeptConflict, type Shelf } from '../../core/live/keep';
import { keepShelfAsPlan } from '../../core/live/session';
import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { toast, useUi } from '../../core/store/ui';
import { formatDateTime, t as say, useT } from '../../i18n';
import { flyTo } from '../../map/MapView';
import { elementAnchor } from '../../map/planFeatures';
import { Button } from '../../ui/components';
import { fieldName, gapText, valueText } from './describe';

/** From this many open clashes on there is «all mine / all theirs» on top. */
const BULK_FROM = 4;
/** Long lists are drawn in steps: hours offline can leave hundreds. */
const STEP = 30;

function tell(result: DecisionResult) {
    if (result !== 'ok') {
        toast(say(result === 'changed' ? 'live.revertChanged' : result === 'partly' ? 'live.decidePartly' : 'live.decideRefused'), { tone: 'warn' });
    }
}

async function run(work: () => Promise<DecisionResult>) {
    try {
        tell(await work());
    } catch (error) {
        console.warn('live: decision could not be stored', error);
        toast(say('live.decideFailed'), { tone: 'danger' });
    }
}

const decideAll = (ids: string[], side: 'mine' | 'theirs') => run(async () => {
    let partly = false;
    for (const id of ids) {
        const result = await decide(id, side);
        if (result !== 'ok' && result !== 'partly') {
            return result;
        }
        partly ||= result === 'partly';
    }
    return partly ? 'partly' : 'ok';
});

/** One object with every field two people changed. */
function Card({ conflicts, editable }: { conflicts: KeptConflict[]; editable: boolean }) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const project = useProject((state) => state.project);
    const [first] = conflicts;
    const element = first.collection === 'elements' ? project?.elements.find((item) => item.id === first.entityId) : undefined;
    const gone = first.collection !== 'order' && first.collection !== 'meta' && currentValue(first, project) === undefined;
    const by = conflicts.find((c) => c.by)?.by ?? t('live.someone');
    return (
        <li className="clash" data-testid="live-conflict">
            <div className="clash__head">
                <span className="clash__title">
                    <strong>{first.label}</strong>
                    <span className="clash__who">{t('live.clashWho', { name: by, time: formatDateTime(first.createdAt, locale) })}</span>
                </span>
                {element ? (
                    <Button small variant="ghost" aria-label={t('live.clashShow', { name: first.label })} title={t('live.clashShow', { name: first.label })} onClick={() => {
                        flyTo({ center: elementAnchor(element) });
                        useUi.getState().select([element.id]);
                    }}><Crosshair size={18} aria-hidden /></Button>
                ) : null}
            </div>
            {conflicts.map((conflict) => {
                const field = fieldName(t, conflict);
                const gap = gapText(t, conflict);
                return (
                    <div key={conflict.id} className="clash__field" role="group" aria-label={`${first.label}: ${field}`}>
                        <span className="clash__name">{field}{gap ? <span className="clash__gap num"> · {gap}</span> : null}</span>
                        <div className="clash__sides">
                            <div className="clash__side">
                                <span className="clash__label">{t('live.sideMine')}</span>
                                <span className="clash__value">{valueText(t, conflict, 'mine', project)}</span>
                                <Button small disabled={!editable} onClick={() => void run(() => decide(conflict.id, 'mine'))} data-testid="keep-mine">{t('live.keepMine')}</Button>
                            </div>
                            <div className="clash__side clash__side--now">
                                <span className="clash__label">{t('live.sideTheirs', { name: conflict.by ?? t('live.someone') })}</span>
                                <span className="clash__value">{valueText(t, conflict, 'theirs', project)}</span>
                                <Button small onClick={() => void run(() => decide(conflict.id, 'theirs'))} data-testid="keep-theirs">{t('live.keepTheirs')}</Button>
                            </div>
                        </div>
                    </div>
                );
            })}
            {gone && first.clash.mine !== null ? <p className="field__hint">{t('live.clashGone')}</p> : null}
        </li>
    );
}

const REASONS = { demoted: 'live.shelf.demoted', removed: 'live.shelf.removed', ended: 'live.shelf.ended', unlinked: 'live.shelf.unlinked', rejected: 'live.shelf.rejected' } as const;

/** Changes that can no longer be sent: save as a plan of their own, export or put away. */
function ShelfCard({ shelf }: { shelf: Shelf }) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const [busy, setBusy] = useState(false);
    const work = async (fn: () => Promise<unknown>) => {
        setBusy(true);
        try {
            await fn();
        } catch (error) {
            console.warn('live: set-aside changes failed', error);
            toast(t('live.shelfFailed'), { tone: 'danger' });
        } finally {
            setBusy(false);
        }
    };
    return (
        <li className="clash" data-testid="live-shelf">
            <span className="clash__title">
                <strong>{t('live.shelfTitle', { n: shelf.rows.length })}</strong>
                <span className="clash__who">{t(REASONS[shelf.reason])} · {formatDateTime(shelf.createdAt, locale)}</span>
            </span>
            <div className="clash__actions">
                <Button small disabled={busy} onClick={() => void work(() => keepShelfAsPlan(shelf))} data-testid="shelf-save"><Copy size={16} aria-hidden /> {t('live.shelfSave')}</Button>
                <Button small disabled={busy} onClick={() => void work(async () => {
                    const plan = await shelfPlan(shelf);
                    const { blob } = await exportAstac(plan, { includeArea: false });
                    if (await shareFile(blob, astacFilename(plan), plan.name) === 'refused') {
                        toast(t('relay.shareRefused'), { tone: 'warn' });
                    }
                })} data-testid="shelf-export"><Download size={16} aria-hidden /> {t('common.export')}</Button>
                <Button small variant="ghost" disabled={busy} onClick={() => void work(() => finishShelf(shelf.id))}>{t('live.shelfDone')}</Button>
            </div>
        </li>
    );
}

/** Everything kept for the open plan, whether it is live at the moment or not. */
export function Conflicts() {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const projectId = useProject((state) => state.project?.id ?? null);
    // Subscribed so that the buttons follow a change of role or mode.
    const readOnly = useProject((state) => state.readOnly);
    const mode = useUi((state) => state.mode);
    const kept = useKept();
    const [limit, setLimit] = useState(STEP);
    useEffect(() => {
        void openKept(projectId).catch((error) => console.warn('live: kept changes could not be read', error));
    }, [projectId]);
    const open = useMemo(() => kept.conflicts.filter((c) => c.state === 'open'), [kept.conflicts]);
    const groups = useMemo(() => {
        const map = new Map<string, KeptConflict[]>();
        for (const conflict of open) {
            const key = `${conflict.collection}:${conflict.entityId}`;
            map.set(key, [...(map.get(key) ?? []), conflict]);
        }
        return [...map.entries()];
    }, [open]);
    if (kept.projectId !== projectId) {
        return null;
    }
    const decided = kept.conflicts.filter((c) => c.state !== 'open').sort((a, b) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? ''));
    const shelves = kept.shelves.filter((s) => s.state === 'open');
    const away = kept.shelves.filter((s) => s.state === 'done');
    const editable = !readOnly && mode !== 'field' && canEdit();
    const done = decided.length + away.length;
    return (
        <>
            {shelves.length > 0 ? (
                <section className="section">
                    <div className="section__title">{t('live.shelves')}</div>
                    <ul className="clash-list">{shelves.map((shelf) => <ShelfCard key={shelf.id} shelf={shelf} />)}</ul>
                </section>
            ) : null}
            {open.length > 0 ? (
                <section className="section" data-testid="live-conflicts">
                    <div className="section__title">{t('live.conflicts')} · <span className="num">{open.length}</span></div>
                    <p className="field__hint">{t('live.conflictNote')}</p>
                    {open.length >= BULK_FROM ? (
                        <div className="clash__actions">
                            <Button small disabled={!editable} onClick={() => void decideAll(open.map((c) => c.id), 'mine')} data-testid="all-mine">{t('live.allMine')}</Button>
                            <Button small onClick={() => void decideAll(open.map((c) => c.id), 'theirs')} data-testid="all-theirs">{t('live.allTheirs')}</Button>
                        </div>
                    ) : null}
                    <ul className="clash-list">{groups.slice(0, limit).map(([key, list]) => <Card key={key} conflicts={list} editable={editable} />)}</ul>
                    {groups.length > limit ? <Button small variant="ghost" onClick={() => setLimit(limit + STEP)}>{t('live.showMore', { n: groups.length - limit })}</Button> : null}
                </section>
            ) : null}
            {done > 0 ? (
                <details className="clash-done">
                    <summary>{t('live.decided', { n: done })}</summary>
                    <ul className="clash-list">
                        {decided.slice(0, 200).map((conflict) => (
                            <li key={conflict.id} className="clash-done__row">
                                <span className="clash__title">
                                    <strong>{conflict.label} · {fieldName(t, conflict)}</strong>
                                    <span className="clash__who">{t(conflict.state === 'mine' ? 'live.tookMine' : 'live.keptTheirs')} · {formatDateTime(conflict.resolvedAt ?? conflict.createdAt, locale)}</span>
                                </span>
                                <Button small variant="ghost" disabled={conflict.state === 'mine' && !editable} onClick={() => void run(() => revert(conflict.id))} data-testid="revert"><Undo2 size={16} aria-hidden /> {t('live.revert')}</Button>
                            </li>
                        ))}
                        {away.map((shelf) => (
                            <li key={shelf.id} className="clash-done__row">
                                <span className="clash__title"><strong>{t('live.shelfTitle', { n: shelf.rows.length })}</strong><span className="clash__who">{t(REASONS[shelf.reason])}</span></span>
                                <Button small variant="ghost" onClick={() => void finishShelf(shelf.id, false)}><Undo2 size={16} aria-hidden /> {t('live.revert')}</Button>
                            </li>
                        ))}
                    </ul>
                </details>
            ) : null}
        </>
    );
}
