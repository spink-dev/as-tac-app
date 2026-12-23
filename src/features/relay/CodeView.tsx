import { useEffect, useRef, useState } from 'react';
import { encode } from 'uqr';
import { Sun } from 'lucide-react';
import { createFrames, type FrameSource } from '../../core/relay/fountain';
import { usePrefs } from '../../core/store/prefs';
import { useT } from '../../i18n';
import { Button } from '../../ui/components';
import { useAwake } from './useAwake';

/** Ground heights: 2.4 times the content per code, for a camera picture of 1080 lines (docs/relay.md). */
const DENSE = { version: 25, capacity: 997, fps: 10 };
/** Code size and pace: QR version, bytes it carries at error correction M, codes per second. */
const FINE = { version: 15, capacity: 412, fps: 10 };
const COARSE = { version: 10, capacity: 213, fps: 6 };
/** Share of codes a phone catches, for the shown duration (assumed; the real one varies). */
const CAUGHT = 0.6;

function draw(canvas: HTMLCanvasElement, frame: Uint8Array, version: number | null): void {
    // The quiet margin is part of the picture: scanners need it also on a dark screen.
    const { data, size } = encode(Array.from(frame), { ecc: 'M', boostEcc: false, border: 4, ...(version ? { minVersion: version, maxVersion: version } : {}) });
    const width = canvas.clientWidth * window.devicePixelRatio;
    // Whole pixels per dot: uneven dots cost the camera sharpness.
    const scale = Math.max(3, Math.floor(width / size));
    if (canvas.width !== size * scale) {
        canvas.width = size * scale;
        canvas.height = size * scale;
    }
    const context = canvas.getContext('2d');
    if (!context) {
        return;
    }
    // Only the dark dots are drawn; the light ones are the background from the style sheet.
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = getComputedStyle(canvas).color;
    data.forEach((row, y) => {
        for (let x = 0; x < size; x++) {
            if (row[x]) {
                let end = x + 1;
                while (end < size && row[end]) {
                    end += 1;
                }
                context.fillRect(x * scale, y * scale, (end - x) * scale, scale);
                x = end;
            }
        }
    });
}

/** Shows bytes as a code: still when one is enough, otherwise moving until the dialog closes. */
export function CodeView({ bytes, label, dense = false }: { bytes: Uint8Array; label: string; dense?: boolean }) {
    const t = useT();
    const canvas = useRef<HTMLCanvasElement>(null);
    const [coarse, setCoarse] = useState(false);
    const [white, setWhite] = useState(false);
    const [source, setSource] = useState<FrameSource | null>(null);
    const red = usePrefs((state) => state.appearance) === 'red';
    const awake = useAwake(true);
    const pace = dense ? (coarse ? FINE : DENSE) : coarse ? COARSE : FINE;

    useEffect(() => {
        let current = true;
        void createFrames(bytes, pace.capacity).then((next) => current && setSource(next));
        return () => {
            current = false;
            setSource(null);
        };
    }, [bytes, pace]);

    useEffect(() => {
        if (!source) {
            return;
        }
        const still = source.blocks === 1;
        let seq = 0;
        let request = 0;
        let due = 0;
        const step = (time: number) => {
            if (canvas.current && time >= due) {
                due = (time - due > 1000 / pace.fps ? time : due) + 1000 / pace.fps;
                draw(canvas.current, source.frame(seq), still ? null : pace.version);
                seq += 1;
            }
            if (!still) {
                request = requestAnimationFrame(step);
            }
        };
        request = requestAnimationFrame(step);
        const redraw = () => still && canvas.current && draw(canvas.current, source.frame(0), null);
        window.addEventListener('resize', redraw);
        return () => {
            cancelAnimationFrame(request);
            window.removeEventListener('resize', redraw);
        };
    }, [source, pace, white, red]);

    const moving = source !== null && source.blocks > 1;
    return (
        <div className="relay-show">
            <div className="relay-code" data-white={white || undefined}>
                <canvas ref={canvas} role="img" aria-label={label} data-testid="relay-code" data-blocks={source?.blocks} />
            </div>
            <p className="relay-advice"><Sun size={18} aria-hidden /> <span>{t('relay.bright')} {source ? <span className="muted">{moving ? t('relay.duration', { n: Math.max(2, Math.ceil(source.blocks / pace.fps / CAUGHT)) }) : t('relay.still')}</span> : null}</span></p>
            {awake ? null : <p className="field__hint">{t('relay.awakeFailed')}</p>}
            <div className="row-gap wrap">
                {moving || coarse ? <Button small variant="ghost" onClick={() => setCoarse(!coarse)} data-testid="relay-coarse">{t(coarse ? 'relay.fine' : 'relay.coarse')}</Button> : null}
                {red ? <Button small variant="ghost" onClick={() => setWhite(!white)}>{t(white ? 'relay.redder' : 'relay.whiter')}</Button> : null}
            </div>
        </div>
    );
}
