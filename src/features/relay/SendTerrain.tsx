import { useEffect, useState } from 'react';
import { AlertTriangle, ShieldOff } from 'lucide-react';
import { packTerrainParcel } from '../../core/relay/bundle';
import type { Bounds } from '../../core/geo/geo';
import { useUi } from '../../core/store/ui';
import { pixelSizeM } from '../../core/terrain/tiles';
import { packTerrain, type TerrainHead } from '../../core/terrain/transfer';
import { formatBytes, useT } from '../../i18n';
import { Dialog } from '../../ui/components';
import { CodeView } from './CodeView';
import { relayErrorText } from './errors';

export interface TerrainArea {
    id: string;
    name: string;
    bounds: Bounds;
}

/** Spacing of the heights on the ground, in metres. */
export function gridSpacing(head: TerrainHead): string {
    return pixelSizeM((head.bounds[1] + head.bounds[3]) / 2, head.grid.z).toFixed(1);
}

/** «Weitergeben» for the ground of one area: the stored heights, unchanged, as a moving code. */
export function SendTerrain({ area, onClose }: { area: TerrainArea; onClose: () => void }) {
    const t = useT();
    const streamer = useUi((state) => state.streamer);
    const [view, setView] = useState<{ bytes: Uint8Array; head: TerrainHead } | { error: string } | null>(null);
    useEffect(() => {
        let current = true;
        packTerrain(area).then((parcel) => {
            if (current) {
                setView({ bytes: packTerrainParcel(parcel), head: parcel.head });
            }
        }).catch((error: unknown) => {
            console.warn('relay: ground', error);
            if (current) {
                setView({ error: relayErrorText(error) });
            }
        });
        return () => {
            current = false;
        };
    }, [area]);
    const body = () => {
        if (streamer !== 'off') {
            return <p className="notice notice--warn"><ShieldOff size={18} /> {t('relay.streamer')}</p>;
        }
        if (!view) {
            return <p className="dialog__lead" role="status">{t('relay.groundPreparing')}</p>;
        }
        if ('error' in view) {
            return <p className="notice notice--danger" role="alert"><AlertTriangle size={18} /> {view.error}</p>;
        }
        return (
            <>
                <CodeView bytes={view.bytes} large label={t('relay.groundLabel', { name: area.name })} />
                <div className="relay-facts" data-testid="relay-ground-facts">
                    <strong>{area.name}</strong>
                    <span className="num">{t('relay.groundFacts', { m: gridSpacing(view.head), size: formatBytes(view.bytes.length) })}</span>
                </div>
                <p className="field__hint">{t('relay.groundHint')}</p>
            </>
        );
    };
    return (
        <Dialog open onClose={onClose} title={t('relay.groundSend')}>
            <div className="relay" data-view="ground">{body()}</div>
        </Dialog>
    );
}
