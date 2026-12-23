import { useEffect } from 'react';
import { Mountain, QrCode, RefreshCw, ScanLine, Trash2 } from 'lucide-react';
import { showDialog } from '../../core/store/dialogs';
import { useOnline } from '../../core/net';
import type { AreaMeta } from '../../core/areas/types';
import { toast } from '../../core/store/ui';
import { sameBounds } from '../../core/terrain/download';
import { cancelTerrain, deleteTerrain, loadTerrain, startTerrain, useTerrain } from '../../core/terrain/store';
import { estimateBytes, planTiles } from '../../core/terrain/tiles';
import { formatBytes, useT } from '../../i18n';
import { Button, IconButton } from '../../ui/components';
import { qualityText, terrainErrorText } from './terrainText';

const mb = (bytes: number) => {
    const value = bytes / 1024 / 1024;
    return value < 10 ? value.toFixed(1) : String(Math.round(value));
};

/**
 * «Gelände» of one stored area: size, download with progress, stop, resume, remove. Nothing is
 * fetched before the button is pressed, and a running download survives closing this view.
 */
export function TerrainDownload({ area }: { area: Pick<AreaMeta, 'id' | 'name' | 'bounds'> }) {
    const t = useT();
    const online = useOnline();
    const meta = useTerrain((state) => state.sets[area.id]);
    const job = useTerrain((state) => state.jobs[area.id]);
    useEffect(() => {
        void loadTerrain(area.id);
    }, [area.id]);

    const start = async () => {
        try {
            if (await startTerrain(area)) {
                toast(t('terrain.ready', { name: area.name }), { tone: 'ok' });
            }
        } catch (error) {
            console.warn('terrain download failed', error);
            toast(terrainErrorText(error), { tone: 'danger' });
        }
    };

    if (job) {
        const fraction = job.total ? job.done / job.total : 0;
        const text = job.phase === 'derive' ? t('terrain.deriving')
            : job.total ? t('terrain.loading', { done: job.done, total: job.total, size: formatBytes(job.bytes) }) : t('terrain.starting');
        return (
            <div className="terrain-dl" data-testid="terrain-download" data-state="loading">
                <div className="terrain-dl__main">
                    <span className="terrain-dl__text num">{text}</span>
                    <div className={`progress ${job.phase === 'derive' || !job.total ? 'progress--indeterminate' : ''}`} role="progressbar" aria-label={t('terrain.title')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={job.phase === 'derive' ? undefined : Math.round(fraction * 100)}>
                        <div className="progress__bar" style={job.phase === 'download' && job.total ? { transform: `scaleX(${fraction})` } : undefined} />
                    </div>
                </div>
                {job.phase === 'download' ? <Button small variant="ghost" onClick={() => cancelTerrain(area.id)} data-testid="terrain-cancel">{t('common.cancel')}</Button> : null}
            </div>
        );
    }
    if (meta === undefined) {
        return <div className="terrain-dl" data-testid="terrain-download" data-state="unknown" />;
    }
    if (meta && (meta.state === 'ready' || meta.state === 'tiles') && sameBounds(meta.bounds, area.bounds)) {
        return (
            <div className="terrain-dl" data-testid="terrain-download" data-state={meta.state}>
                <Mountain size={18} className="terrain-dl__icon" aria-hidden />
                <span className="terrain-dl__text">
                    {meta.state === 'tiles' ? t('terrain.deriving') : `${t('terrain.title')} · ${t('terrain.stored', { size: formatBytes(meta.byteSize) })}`}
                    {meta.state === 'ready' ? <span className={`terrain-dl__quality ${meta.quality === 'coarse' ? 'is-coarse' : ''}`}>{qualityText(meta)}</span> : null}
                </span>
                {meta.state === 'ready' ? <IconButton small label={`${t('terrain.title')}: ${t('terrain.pass')}`} onClick={() => showDialog('share', { terrain: { id: area.id, name: area.name, bounds: area.bounds } })} data-testid="terrain-pass"><QrCode size={16} /></IconButton> : null}
                <IconButton small label={`${t('terrain.title')}: ${t('terrain.reload')}`} disabled={!online} onClick={() => void start()}><RefreshCw size={16} /></IconButton>
                <IconButton small label={`${t('terrain.title')}: ${t('terrain.remove')}`} onClick={() => {
                    void deleteTerrain(area.id).then(() => toast(t('terrain.removed', { name: area.name })));
                }} data-testid="terrain-remove"><Trash2 size={16} /></IconButton>
            </div>
        );
    }

    let size: { low: number; high: number } | null = null;
    try {
        size = estimateBytes(planTiles(area.bounds).length);
    } catch {
        // Too large even at the coarsest zoom.
    }
    const partial = meta?.state === 'partial' && sameBounds(meta.bounds, area.bounds) && meta.tileCount > 0;
    const hint = !size ? t('terrain.tooBig')
        : !online ? t('terrain.needsNetwork')
            : partial ? t('terrain.kept', { size: formatBytes(meta.byteSize) })
                : meta && !sameBounds(meta.bounds, area.bounds) ? t('terrain.changed')
                    : t('terrain.estimate', { low: mb(size.low), high: mb(size.high) });
    return (
        <div className="terrain-dl" data-testid="terrain-download" data-state={partial ? 'partial' : 'none'}>
            <Button small disabled={!online || !size} onClick={() => void start()} data-testid="terrain-get">
                <Mountain size={16} aria-hidden /> {partial ? t('terrain.resume') : t('terrain.get')}
            </Button>
            <IconButton small label={`${t('terrain.title')}: ${t('terrain.byCode')}`} onClick={() => showDialog('qrReceive')} data-testid="terrain-receive"><ScanLine size={16} /></IconButton>
            <span className="terrain-dl__text terrain-dl__hint num">{hint}</span>
        </div>
    );
}
