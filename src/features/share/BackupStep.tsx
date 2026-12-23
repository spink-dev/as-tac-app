import { useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { formatDateTime, useT } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { restoreBackupFile, type BackupContent, type RestoreResult } from '../../core/files/backup';
import { Button } from '../../ui/components';

/** What a backup holds and what will happen to each plan; existing plans are never replaced. */
export function BackupStep({ content, onDone, onError }: { content: BackupContent; onDone: () => void; onError: () => void }) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<RestoreResult | null>(null);
    const { summary } = content;
    const readable = summary.plans.filter((plan) => plan.state === 'ok' || plan.state === 'repaired');
    const added = readable.filter((plan) => plan.exists !== 'same').length;

    if (result) {
        return (
            <div className="stack" data-testid="backup-result">
                <p className="notice notice--ok" role="status"><CheckCircle2 size={18} aria-hidden="true" /> {t('backup.restored', { n: result.stored.length })}</p>
                {result.copies ? <p className="device__text">{t('backup.asCopies', { n: result.copies })}</p> : null}
                {result.same ? <p className="device__text">{t('backup.same', { n: result.same })}</p> : null}
                {result.failed ? <p className="notice notice--warn">{t('backup.failed', { n: result.failed })}</p> : null}
                {result.areas < summary.areas.length ? <p className="notice notice--warn">{t('backup.areasFailed', { n: summary.areas.length - result.areas })}</p> : null}
                <div className="row-gap"><Button variant="primary" data-autofocus onClick={onDone}>{t('common.done')}</Button></div>
            </div>
        );
    }
    return (
        <div className="stack" data-testid="backup-summary">
            <p className="dialog__lead">{t('backup.from', { when: formatDateTime(summary.createdAt, locale) })}</p>
            <ul className="backup-list">
                {summary.plans.map((plan) => (
                    <li key={plan.id}>
                        <span className="list-row__title">{plan.name}</span>
                        <span className="list-row__meta">
                            {plan.state === 'newer' ? t('backup.planNewer') : plan.state === 'damaged' ? t('backup.planDamaged') : [
                                t('library.elements', { n: plan.elements }),
                                plan.exists === 'same' ? t('backup.planSame') : plan.exists === 'different' ? t('backup.planCopy') : t('backup.planNew'),
                                plan.state === 'repaired' ? t('backup.planRepaired', { n: plan.skipped }) : null,
                            ].filter(Boolean).join(' · ')}
                        </span>
                    </li>
                ))}
            </ul>
            {summary.areas.length ? <p className="device__text">{t('backup.withAreas', { n: summary.areas.length })}</p> : null}
            {summary.missingPictures ? <p className="notice notice--warn">{t('backup.missingPictures', { n: summary.missingPictures })}</p> : null}
            <p className="field__hint">{t('backup.neverReplaces')}</p>
            <div className="row-gap wrap">
                <Button variant="primary" data-autofocus data-testid="backup-restore" disabled={busy || (added === 0 && summary.areas.length === 0)} onClick={() => {
                    setBusy(true);
                    // Plans that are already here go along: they may have lost a picture.
                    void restoreBackupFile(content, { ids: readable.map((plan) => plan.id) }).then((done) => {
                        setResult(done);
                        window.dispatchEvent(new Event('as-tac:library-changed'));
                    }).catch((error: unknown) => {
                        console.warn('restore failed', error);
                        onError();
                    }).finally(() => setBusy(false));
                }}>{busy ? t('import.working') : added ? t('backup.restore', { n: added }) : summary.areas.length ? t('backup.restoreAreas') : t('backup.nothingNew')}</Button>
                <Button variant="ghost" onClick={onDone}>{t('common.cancel')}</Button>
            </div>
        </div>
    );
}
