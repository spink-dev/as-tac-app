import { useState } from 'react';
import { create } from 'zustand';
import { AlertTriangle, Copy, Download, RefreshCw, X } from 'lucide-react';
import { useT, t as translate } from '../../i18n';
import { Button, Dialog } from '../../ui/components';
import { astacFilename, exportAstac } from '../../core/files/astac';
import { saveFile } from '../../core/files/save';
import { db } from '../../core/storage/db';
import { exportRaw, flushNow, rawFile, repairStored, unsavedPlan, useSaveState } from '../../core/storage/projects';
import { closeProject, openProject } from '../../core/store/route';
import { useProject } from '../../core/store/project';
import { toast, useUi } from '../../core/store/ui';

/** The plan as it is on screen, as a file: `.astac`, or the raw data when that can't be built. */
async function savePlanFile() {
    const plan = unsavedPlan() ?? useProject.getState().project;
    if (!plan) {
        return;
    }
    try {
        // Recorded paths included: this is the user's own safety copy, not something to share.
        const { blob } = await exportAstac(plan, { includeArea: false, includeTracks: true });
        saveFile(blob, astacFilename(plan));
    } catch (error) {
        console.warn('safety export failed, raw data instead', error);
        const { blob, filename } = rawFile(plan);
        saveFile(blob, filename);
        toast(translate('store.rawFile'), { tone: 'warn' });
    }
}

/** Stays on screen as long as edits are not on the device, or go to a copy. */
export function SaveBanner() {
    const t = useT();
    const { failing, error, copy } = useSaveState();
    const streaming = useUi((state) => state.streamer !== 'off');
    const [busy, setBusy] = useState(false);
    if (failing) {
        const invalid = error?.startsWith('invalid') ?? false;
        return (
            <div className="save-banner save-banner--danger" role="alert" data-testid="save-banner">
                <AlertTriangle size={20} aria-hidden />
                <div className="save-banner__text">
                    <strong>{t('store.failedTitle')}</strong>
                    <span>{t(invalid ? 'store.failedInvalid' : 'store.failedFull')}</span>
                </div>
                <div className="save-banner__actions">
                    <Button small variant="primary" disabled={busy} data-testid="save-retry" onClick={async () => {
                        setBusy(true);
                        const saved = await flushNow().finally(() => setBusy(false));
                        toast(translate(saved ? 'store.retryWorked' : 'save.error'), { tone: saved ? 'ok' : 'danger' });
                    }}><RefreshCw size={16} /> {t('store.retry')}</Button>
                    <Button small data-testid="save-file" onClick={() => void savePlanFile()}><Download size={16} /> {t('store.saveFile')}</Button>
                </div>
            </div>
        );
    }
    // Streamer Safe: the banner names the plan, so it waits until the stream view is off.
    if (copy && !streaming) {
        return (
            <div className="save-banner" role="status" data-testid="copy-banner">
                <Copy size={20} aria-hidden />
                <div className="save-banner__text">
                    <strong>{t('store.copyTitle')}</strong>
                    <span>{t(copy.reason === 'newer' ? 'store.copyNewer' : 'store.copyOther', { name: copy.name })}</span>
                </div>
                <div className="save-banner__actions">
                    <Button small variant="primary" data-testid="copy-open" onClick={async () => {
                        const mode = useUi.getState().mode;
                        if (await closeProject()) {
                            await openProject(copy.id, false, { mode });
                        }
                    }}>{t('store.copyOpen')}</Button>
                    <Button small variant="ghost" aria-label={t('common.close')} onClick={() => useSaveState.setState({ copy: null })}><X size={16} /></Button>
                </div>
            </div>
        );
    }
    return null;
}

const useDamaged = create<{ plan: { id: string; name: string } | null }>(() => ({ plan: null }));

/** Offer what can still be done with a plan that does not open ('invalid'). */
export function showDamagedPlan(plan: { id: string; name?: string }) {
    if (plan.name) {
        useDamaged.setState({ plan: { id: plan.id, name: plan.name } });
        return;
    }
    void db.projectIndex.get(plan.id).then((row) => useDamaged.setState({ plan: { id: plan.id, name: row?.name ?? 'Plan' } }));
}

export function DamagedPlanDialog() {
    const t = useT();
    const plan = useDamaged((state) => state.plan);
    const [busy, setBusy] = useState(false);
    const [hopeless, setHopeless] = useState<string | null>(null);
    const close = () => useDamaged.setState({ plan: null });
    const repair = async () => {
        if (!plan) {
            return;
        }
        setBusy(true);
        try {
            const { project, skipped, trimmed } = await repairStored(plan.id);
            close();
            await openProject(project.id);
            toast(translate('store.repaired', { n: skipped, m: trimmed }), { tone: 'ok' });
        } catch (error) {
            console.warn('repair failed', error);
            if (error instanceof Error && error.message === 'invalid') {
                setHopeless(plan.id);
            } else {
                toast(translate('error.storage'), { tone: 'danger' });
            }
        } finally {
            setBusy(false);
        }
    };
    const raw = async () => {
        try {
            const { blob, filename } = await exportRaw(plan?.id ?? '');
            saveFile(blob, filename);
        } catch (error) {
            console.warn('raw export failed', error);
            toast(translate('share.exportError'), { tone: 'danger' });
        }
    };
    const lost = plan !== null && hopeless === plan.id;
    return (
        <Dialog open={plan !== null} onClose={close} title={t('store.damagedTitle')} footer={(
            <>
                <Button variant={lost ? 'primary' : 'ghost'} data-testid="damaged-raw" onClick={() => void raw()}><Download size={18} /> {t('store.damagedRaw')}</Button>
                {lost ? null : <Button variant="primary" autoFocus disabled={busy} data-testid="damaged-repair" onClick={() => void repair()}>{t('store.damagedOpen')}</Button>}
            </>
        )}>
            <p className="dialog__lead">{lost ? t('store.damagedHopeless') : t('store.damagedLead', { name: plan?.name ?? '' })}</p>
        </Dialog>
    );
}
