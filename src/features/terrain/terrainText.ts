import type { TerrainMeta, TerrainSource } from '../../core/terrain/types';
import { t, type StringKey } from '../../i18n';

const ERRORS: Record<string, StringKey> = {
    'terrain-network': 'terrain.error.network',
    'terrain-tile': 'terrain.error.network',
    'terrain-offline': 'terrain.error.offline',
    'terrain-busy': 'terrain.error.busy',
    'terrain-none': 'terrain.error.none',
    'terrain-too-large': 'terrain.error.large',
    'terrain-area-too-large': 'terrain.tooBig',
    'terrain-damaged': 'terrain.error.damaged',
    'terrain-decode': 'terrain.error.damaged',
    'terrain-inexact': 'terrain.error.inexact',
    'terrain-gaps': 'terrain.error.gaps',
    'terrain-differs': 'terrain.error.differs',
    'terrain-other-area': 'terrain.error.otherArea',
};

export function terrainErrorText(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    const inner = (error as { inner?: { name?: string } } | null)?.inner?.name;
    if (name === 'QuotaExceededError' || inner === 'QuotaExceededError') {
        return t('terrain.error.quota');
    }
    return t(ERRORS[error instanceof Error ? error.message : ''] ?? 'terrain.error.other');
}

/** The surveys to credit: where a national ground model exists, the global 30 m model under it is not what is shown. */
export function creditedSources(meta: TerrainMeta): TerrainSource[] {
    const local = meta.sources.filter((source) => source.resolution < 30);
    return meta.quality !== 'coarse' && local.length ? local : meta.sources;
}

export function creditText(meta: TerrainMeta, long: boolean): string {
    const names = [...new Set(creditedSources(meta).map((source) => (long ? source.producer : source.short)))];
    return t('terrain.credit', { names: ['Mapterhorn', ...names].join(', ') });
}

export function qualityText(meta: TerrainMeta): string {
    const finest = creditedSources(meta)[0]?.resolution ?? (meta.maxZoom >= 15 ? 1 : meta.maxZoom === 14 ? 5 : 10);
    return t(`terrain.quality.${meta.quality}`, { n: finest });
}
