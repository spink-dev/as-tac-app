import { useEffect, useState } from 'react';
import { useT } from '../../i18n';
import { mapRef, whenMapReady } from '../../map/MapView';
import { useUi } from '../../core/store/ui';

/**
 * Marks that belong to the map's own pixels: crosshair, selection box and snap cue. A direct child of
 * the workspace, never inside a HUD group: a `backdrop-filter` there would shift them.
 */
export function MapOverlay() {
    const t = useT();
    const mode = useUi((state) => state.mode);
    const input = useUi((state) => state.input);
    const streamer = useUi((state) => state.streamer);
    const box = useUi((state) => state.box);
    const cue = useUi((state) => state.snapCue);
    const [, redraw] = useState(0);
    useEffect(() => {
        if (!cue) {
            return;
        }
        let stop: (() => void) | null = null;
        const cancel = whenMapReady((map) => {
            const update = () => redraw((n) => n + 1);
            map.on('move', update);
            stop = () => map.off('move', update);
        });
        return () => {
            cancel();
            stop?.();
        };
    }, [cue]);
    if (streamer !== 'off' || mode === 'briefing') {
        return null;
    }
    const at = cue && mode === 'plan' ? mapRef.current?.project(cue.p) : null;
    return (
        <div className="mapmarks" aria-hidden>
            {input !== 'mouse' ? <span className="crosshair" data-testid="crosshair" /> : null}
            {box ? <span className="selectbox" style={{ left: Math.min(box.x0, box.x1), top: Math.min(box.y0, box.y1), width: Math.abs(box.x1 - box.x0), height: Math.abs(box.y1 - box.y0) }} /> : null}
            {cue && at ? (
                <span className="snapcue" data-kind={cue.kind} data-testid="snapcue" style={{ transform: `translate(${at.x}px, ${at.y}px)` }}>
                    <span className="snapcue__label">{t(`ws.snap.${cue.kind}`)}</span>
                </span>
            ) : null}
        </div>
    );
}
