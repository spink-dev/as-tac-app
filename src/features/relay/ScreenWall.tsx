import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { X } from 'lucide-react';
import type { FrameSource } from '../../core/relay/fountain';
import { drawWall, planWall, type Fineness } from '../../core/screencode';
import { useT } from '../../i18n';
import { ICON, IconButton, Segmented } from '../../ui/components';

const FPS = 10;
const LABEL = { coarse: 'relay.coarse', normal: 'relay.normal', fine: 'relay.fine' } as const;

/**
 * Experiment: the whole screen as one code (docs/screen-code.md). Same parts as the round code, so the
 * other side keeps its progress when this opens and closes.
 */
export function ScreenWall({ source, shown, label, onClose }: { source: FrameSource; shown: MutableRefObject<number>; label: string; onClose: () => void }) {
    const t = useT();
    const dialog = useRef<HTMLDialogElement>(null);
    const area = useRef<HTMLDivElement>(null);
    const canvas = useRef<HTMLCanvasElement>(null);
    const [fineness, setFineness] = useState<Fineness>('normal');
    const close = useRef(onClose);
    close.current = onClose;

    useEffect(() => {
        const own = dialog.current;
        const full = area.current;
        if (!own || !full) {
            return;
        }
        own.showModal();
        // Not on iPhone; there the page itself is as large as it gets.
        let entered = false;
        full.requestFullscreen?.().then(() => {
            entered = true;
        }, () => undefined);
        const left = () => entered && !document.fullscreenElement && close.current();
        document.addEventListener('fullscreenchange', left);
        return () => {
            document.removeEventListener('fullscreenchange', left);
            if (document.fullscreenElement === full) {
                void document.exitFullscreen().catch(() => undefined);
            }
            own.close();
        };
    }, []);

    useEffect(() => {
        let request = 0;
        let due = 0;
        const step = (time: number) => {
            request = requestAnimationFrame(step);
            const view = canvas.current;
            const context = view?.getContext('2d');
            if (!view || !context || time < due || view.clientWidth === 0) {
                return;
            }
            due = (time - due > 1000 / FPS ? time : due) + 1000 / FPS;
            const scale = Math.min(2, window.devicePixelRatio);
            const [width, height] = [view.clientWidth, view.clientHeight].map((side) => Math.round(side * scale));
            if (view.width !== width || view.height !== height) {
                view.width = width;
                view.height = height;
            }
            const wall = planWall(width, height, fineness);
            const tiles = wall.columns * wall.rows;
            drawWall(context, wall, Array.from({ length: tiles }, (_, i) => source.frame(shown.current + i)));
            view.dataset.tiles = String(tiles);
            shown.current += tiles;
        };
        request = requestAnimationFrame(step);
        return () => cancelAnimationFrame(request);
    }, [source, shown, fineness]);

    return (
        <dialog
            ref={dialog}
            className="relay-wall"
            aria-label={t('relay.screen')}
            onCancel={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }}
        >
            <div ref={area} className="relay-wall__area">
                <canvas ref={canvas} role="img" aria-label={label} data-testid="relay-wall" />
                <div className="relay-wall__bar">
                    <IconButton label={t('common.close')} onClick={onClose}><X {...ICON} /></IconButton>
                    <Segmented label={t('relay.fineness')} value={fineness} onChange={setFineness} options={(['coarse', 'normal', 'fine'] as const).map((value) => ({ value, label: t(LABEL[value]) }))} />
                </div>
            </div>
        </dialog>
    );
}
