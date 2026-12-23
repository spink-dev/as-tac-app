import { useState } from 'react';
import { CheckCircle2, CloudDownload, DatabaseBackup, FolderInput, TriangleAlert } from 'lucide-react';
import { formatBytes, relativeTime, useT } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { usePwa } from '../../core/pwa';
import { showDialog } from '../../core/store/dialogs';
import type { StorageBreakdown } from '../../core/storage/usage';
import type { AreaMeta } from '../../core/areas/types';
import { Button } from '../../ui/components';
import { AppInfo } from '../update/Update';
import { backupAll, usePersistence, type BackupState } from './backup';

const PARTS = ['plans', 'pictures', 'areas', 'terrain', 'app'] as const;

/** What lies on this device: is the app itself offline, are the plans backed up, what takes room. */
export function DeviceCard({ storage, backup, areas, refresh }: { storage: StorageBreakdown | null; backup: BackupState | null; areas: readonly AreaMeta[]; refresh: () => Promise<void> }) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const { offlineReady } = usePwa();
    const refused = usePersistence((state) => state.refused);
    const [busy, setBusy] = useState(false);
    return (
        <section className="lib__card lib__device" aria-labelledby="device-title">
            <h2 className="lib__h" id="device-title">{t('settings.device')}</h2>
            <p className="map-line" data-state={offlineReady ? 'here' : undefined}>
                {offlineReady ? <CheckCircle2 size={18} aria-hidden="true" /> : <CloudDownload size={18} aria-hidden="true" />}
                {t(offlineReady ? 'library.appHere' : 'library.appNotYet')}
            </p>

            <h3 className="lib__sub">{t('backup.title')}</h3>
            {backup && backup.total > 0 ? (
                <p className="device__text" data-testid="backup-status">
                    {backup.lastAt ? t(backup.changed ? 'backup.statusChanged' : 'backup.statusCurrent', { when: relativeTime(backup.lastAt, locale), n: backup.changed }) : t('backup.statusNever')}
                </p>
            ) : null}
            <div className="row-gap wrap">
                {backup && backup.total > 0 ? (
                    <Button small disabled={busy} data-testid="backup-all" onClick={() => {
                        setBusy(true);
                        void backupAll(areas).then(refresh).finally(() => setBusy(false));
                    }}>
                        <DatabaseBackup size={16} /> {t(busy ? 'backup.busy' : 'backup.all')}
                    </Button>
                ) : null}
                <Button small variant="ghost" onClick={() => showDialog('import')}><FolderInput size={16} /> {t('backup.open')}</Button>
            </div>

            {storage ? (
                <>
                    <h3 className="lib__sub">{t('device.storage')}</h3>
                    <p className="device__text num">{t('device.free', { used: formatBytes(storage.usage), free: formatBytes(Math.max(0, storage.quota - storage.usage)) })}</p>
                    <ul className="device__parts num" data-testid="storage-parts">
                        {PARTS.filter((part) => storage[part] > 0).map((part) => (
                            <li key={part}><span>{t(`device.part.${part}`)}</span><span>{formatBytes(storage[part])}</span></li>
                        ))}
                    </ul>
                    {refused && !storage.persisted ? (
                        <p className="notice notice--warn" data-testid="persist-refused"><TriangleAlert size={18} aria-hidden="true" /> {t('device.notPersistent')}</p>
                    ) : null}
                </>
            ) : null}

            <AppInfo />
            <div className="row-gap">
                <Button small variant="ghost" onClick={() => showDialog('credits')}>{t('library.credits')}</Button>
            </div>
        </section>
    );
}
