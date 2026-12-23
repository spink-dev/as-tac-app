import { useEffect } from 'react';
import { Download, TriangleAlert } from 'lucide-react';
import { t as translate, useT } from '../../i18n';
import { showDialog, useDialogs } from '../../core/store/dialogs';
import { toast } from '../../core/store/ui';
import { useRoute } from '../../core/store/route';
import { DownloadBar } from './DownloadBar';
import { dismissDownload, downloadFraction, useDownloads } from './downloads';

/** A download that runs on after its dialog was closed: how far it is, and the way back to it. */
export function DownloadChip() {
    const t = useT();
    const job = useDownloads((state) => state.job);
    const dialogOpen = useDialogs((state) => state.open === 'areaDownload');
    const inLibrary = useRoute((state) => state.route.name === 'library');

    useEffect(() => {
        if (!job || dialogOpen || job.state !== 'done' || !job.area) {
            return;
        }
        // Nothing opens by itself here: whoever closed the dialog is busy with something else.
        const { area, draft } = job;
        toast(translate('area.saved', { name: area.name }), {
            tone: 'ok',
            action: inLibrary ? { label: translate('library.new'), run: () => showDialog('newPlan', { areaId: area.id, draft: draft ?? undefined }) } : undefined,
        });
        dismissDownload();
    }, [job, dialogOpen, inLibrary]);

    if (!job || dialogOpen || job.state === 'done') {
        return null;
    }
    const failed = job.state === 'failed';
    return (
        <button type="button" className={`download-chip ${failed ? 'is-failed' : ''}`} onClick={() => showDialog('areaDownload', job.draft !== undefined ? { returnTo: 'newPlan', draft: job.draft ?? undefined } : undefined)} data-testid="download-chip">
            {failed ? <TriangleAlert size={18} aria-hidden="true" /> : <Download size={18} aria-hidden="true" />}
            <span className="download-chip__text">
                <span>{failed ? t('area.chipFailed', { name: job.name }) : job.part && job.part.total > 1 ? t('area.chipPart', { name: job.name, done: job.part.done, total: job.part.total }) : t('area.chip', { name: job.name })}</span>
                {failed ? null : <DownloadBar fraction={downloadFraction(job)} />}
            </span>
        </button>
    );
}
