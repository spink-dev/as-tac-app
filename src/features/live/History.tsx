import { useState } from 'react';
import { History as HistoryIcon, RotateCcw } from 'lucide-react';
import { relativeTime, useT } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { mutate, useProject } from '../../core/store/project';
import { toast } from '../../core/store/ui';
import { useLive } from '../../core/live/state';
import { applyOps } from '../../core/store/diff';
import { canEdit } from '../../core/actions';
import { restoreOp } from '../../core/live/restore';
import type { Project } from '../../core/model/schema';
import type { HistoryEntry } from '../../core/live/types';
import { Button, Empty } from '../../ui/components';
import { onlineError, useLiveAdmin } from './Members';

const PAGE = 20;

/**
 * Replaced and deleted versions kept by the server, also those an old app version overwrote.
 * Restoring is an ordinary new edit: it can be undone and reaches the others like any change.
 */
export function History() {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const admin = useLiveAdmin();
    const role = useLive((state) => state.role);
    const readOnly = useProject((state) => state.readOnly);
    const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
    const [more, setMore] = useState(false);
    const [busy, setBusy] = useState(false);
    if (!admin || (role !== 'owner' && role !== 'admin')) {
        return null;
    }
    const load = async (before: string | null) => {
        setBusy(true);
        try {
            const page = await admin.history(before, PAGE);
            setEntries((current) => (before && current ? [...current, ...page] : page));
            setMore(page.length === PAGE);
        } catch (error) {
            toast(onlineError(error), { tone: 'danger' });
        } finally {
            setBusy(false);
        }
    };
    const name = (entry: HistoryEntry) => entry.label || t(`live.kind.${entry.collection}`);
    const restore = async (entry: HistoryEntry) => {
        setBusy(true);
        try {
            const projectId = useProject.getState().project?.id;
            const op = restoreOp(entry, await admin.historyData(entry.id));
            if (useProject.getState().project?.id !== projectId) {
                return;
            }
            if (!op) {
                toast(t('online.restoreFailed'), { tone: 'danger' });
                return;
            }
            if (!canEdit()) {
                toast(t('common.rejected'), { tone: 'warn' });
                return;
            }
            if (mutate(t('online.restore'), (draft) => applyOps(draft as Project, [op]))) {
                toast(t('online.restored', { name: name(entry) }), { tone: 'ok' });
            } else {
                toast(t('online.restoreFailed'), { tone: 'danger' });
            }
        } catch (error) {
            toast(onlineError(error), { tone: 'danger' });
        } finally {
            setBusy(false);
        }
    };
    return (
        <section className="section" data-testid="online-history">
            <div className="section__title">{t('online.history')}</div>
            <p className="field__hint">{t('online.historyHint')}</p>
            {entries === null ? (
                <Button small disabled={busy} onClick={() => void load(null)} data-testid="history-open"><HistoryIcon size={16} /> {t('online.historyShow')}</Button>
            ) : entries.length === 0 ? <Empty>{t('online.historyEmpty')}</Empty> : (
                <ol className="online-history">
                    {entries.map((entry) => (
                        <li key={entry.id} className="online-history__row" data-testid="history-row">
                            <span className="online-history__text">
                                <span className="online-history__name">{name(entry)}</span>
                                <span className="field__hint">{t(entry.removed ? 'online.deletedBy' : 'online.changedBy', { name: entry.replacer || t('online.someone'), when: relativeTime(entry.replacedAt, locale) })}</span>
                                <span className="field__hint">{t('online.versionOf', { name: entry.writer || t('online.someone') })}</span>
                            </span>
                            <Button small variant="ghost" disabled={busy || Boolean(readOnly)} aria-label={t('online.restoreNamed', { name: name(entry) })} onClick={() => void restore(entry)} data-testid="history-restore"><RotateCcw size={16} /> {t('online.restore')}</Button>
                        </li>
                    ))}
                </ol>
            )}
            {entries !== null ? (
                <span className="row-gap wrap">
                    {more ? <Button small variant="ghost" disabled={busy} onClick={() => void load(entries.at(-1)?.id ?? null)}>{t('online.historyMore')}</Button> : null}
                    <Button small variant="ghost" disabled={busy} onClick={() => void load(null)}>{t('online.historyRefresh')}</Button>
                </span>
            ) : null}
        </section>
    );
}
