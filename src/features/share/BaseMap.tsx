import { useEffect, useState } from 'react';
import { CheckCircle2, MapPinOff, TriangleAlert } from 'lucide-react';
import { formatBytes, useT } from '../../i18n';
import { bundledArea, listAreas } from '../../core/areas/store';
import type { AreaMeta } from '../../core/areas/types';
import { useOnline } from '../../core/net';
import { usePwa } from '../../core/pwa';
import { useProject } from '../../core/store/project';
import { useRoute } from '../../core/store/route';
import { useUi } from '../../core/store/ui';
import { Button } from '../../ui/components';
import { installField, useDownloads } from '../areas/downloads';
import { mapState, type MapState } from '../library/model';

/** Where a plan's base map is; null until the device's areas are known. Follows downloads and imports. */
function useMapState(areaId: string | null | undefined): MapState | null {
    const [installed, setInstalled] = useState<AreaMeta[] | null>(null);
    const appOffline = usePwa().offlineReady;
    useEffect(() => {
        const load = () => void listAreas().then(setInstalled).catch(() => setInstalled(null));
        load();
        window.addEventListener('as-tac:library-changed', load);
        return () => window.removeEventListener('as-tac:library-changed', load);
    }, [areaId]);
    return installed && areaId !== undefined ? mapState(areaId, installed, appOffline) : null;
}

/** In the import summary: on the device, still to load, or missing. */
export function BaseMapLine({ areaId }: { areaId: string | null }) {
    const t = useT();
    const state = useMapState(areaId);
    if (!state) {
        return null;
    }
    const name = bundledArea(areaId)?.name ?? areaId ?? '';
    if (state.kind === 'missing') {
        return <p className="notice notice--warn" data-testid="base-map" data-state="missing"><TriangleAlert size={18} aria-hidden="true" /> {t('import.mapMissing')}</p>;
    }
    return (
        <p className="map-line" data-testid="base-map" data-state={state.kind}>
            {state.kind === 'here' ? <CheckCircle2 size={18} aria-hidden="true" /> : <MapPinOff size={18} aria-hidden="true" />}
            {state.kind === 'here' ? t('import.mapHere') : state.kind === 'none' ? t('import.mapNone') : t('import.mapLoad', { name, size: formatBytes(state.bytes) })}
        </p>
    );
}

/** In the open plan, for as long as its base map is not on this device. */
export function BaseMapNotice() {
    const t = useT();
    const open = useRoute((state) => state.route.name === 'workspace');
    const areaId = useProject((state) => state.project?.areaId);
    // The field's name stays out of a stream.
    const streaming = useUi((state) => state.streamer !== 'off');
    const online = useOnline();
    const loading = useDownloads((state) => (areaId ? state.installs[areaId] !== undefined : false));
    const state = useMapState(open ? areaId : undefined);
    // The map loads a catalogue field by itself on opening: speak up only when that takes long or fails.
    const [late, setLate] = useState(false);
    useEffect(() => {
        setLate(false);
        const timer = window.setTimeout(() => setLate(true), 6000);
        return () => window.clearTimeout(timer);
    }, [areaId, open]);
    if (!open || streaming || !areaId || !state || state.kind === 'here' || state.kind === 'none' || (state.kind === 'loadable' && (state.parts ? !online : online && !late))) {
        return null;
    }
    return (
        <div className="map-notice" role="status" data-testid="base-map-notice">
            <TriangleAlert size={18} aria-hidden="true" />
            <span>{state.kind === 'missing' ? t('import.noticeMissing') : t(state.parts ? 'import.noticeParts' : online ? 'import.noticeLoad' : 'import.noticeOffline', { size: formatBytes(state.bytes) })}</span>
            {state.kind === 'loadable' && online ? <Button small disabled={loading} onClick={() => void installField(areaId)}>{t(loading ? 'new.installing' : 'library.loadMap')}</Button> : null}
        </div>
    );
}
