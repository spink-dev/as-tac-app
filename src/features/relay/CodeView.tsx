import { useEffect, useRef, useState } from 'react';
import { encode } from 'uqr';
import { Maximize, Sun } from 'lucide-react';
import { createFrames, type FrameSource } from '../../core/relay/fountain';
import { formatOf, FRAME_SIZE, joinFrames, ROUND, type RoundSpeed } from '../../core/relay/pages';
import { drawRound, encodeRound } from '../../core/roundcode';
import { usePrefs } from '../../core/store/prefs';
import { useT } from '../../i18n';
import { Button, Segmented } from '../../ui/components';
import { ScreenWall } from './ScreenWall';
import { useAwake } from './useAwake';

type Mode = RoundSpeed | 'qr';
/** Pictures per second. The QR code is the coarsest: version 15 with 412 bytes at error correction M. */
const FPS = 10;
const QR = { version: 15, capacity: 412 };
/** Share of codes a phone catches, for the shown duration (assumed; the real one varies). */
const CAUGHT = 0.6;
const LABEL = { fast: 'relay.fast', safe: 'relay.safe', qr: 'relay.qr' } as const;

function drawPage(canvas: HTMLCanvasElement, source: FrameSource, page: number, speed: RoundSpeed): void {
    const side = Math.round(canvas.clientWidth * window.devicePixelRatio);
    if (canvas.width !== side) {
        canvas.width = side;
        canvas.height = side;
    }
    const context = canvas.getContext('2d');
    if (!context) {
        return;
    }
    const { frames } = ROUND[speed];
    const single = source.blocks === 1;
    const content = joinFrames(Array.from({ length: single ? 1 : frames }, (_, i) => source.frame(page + i)));
    const { color } = getComputedStyle(canvas);
    // What fits one picture gets the smallest one, in black and white: every camera reads it.
    drawRound(context, side, encodeRound(content, 'lines', single ? undefined : formatOf(speed)), { ink: color });
}

function drawQr(canvas: HTMLCanvasElement, frame: Uint8Array, version: number | null): void {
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

/**
 * Shows bytes as AS-TAC's round code: still when one picture is enough, otherwise moving until the
 * dialog closes. `large`: starts with the fast colour code.
 */
export function CodeView({ bytes, label, large = false }: { bytes: Uint8Array; label: string; large?: boolean }) {
    const t = useT();
    const canvas = useRef<HTMLCanvasElement>(null);
    const [wanted, setWanted] = useState<Mode>(large ? 'fast' : 'safe');
    /** Frames shown so far, kept when the picture changes: the other side continues where it was. */
    const shown = useRef(0);
    const [white, setWhite] = useState(false);
    const [screen, setScreen] = useState(false);
    const [source, setSource] = useState<FrameSource | null>(null);
    const red = usePrefs((state) => state.appearance) === 'red';
    const awake = useAwake(true);
    // Red paper has no other colours.
    const colours = !red || white;
    const mode = wanted === 'fast' && !colours ? 'safe' : wanted;
    const capacity = mode === 'qr' ? QR.capacity : FRAME_SIZE;

    useEffect(() => {
        let current = true;
        void createFrames(bytes, capacity).then((next) => current && setSource(next));
        shown.current = 0;
        return () => {
            current = false;
            setSource(null);
        };
    }, [bytes, capacity]);

    useEffect(() => {
        if (!source || screen) {
            return;
        }
        const still = source.blocks === 1;
        let request = 0;
        let due = 0;
        const show = () => {
            if (!canvas.current) {
                return;
            }
            if (mode === 'qr') {
                drawQr(canvas.current, source.frame(shown.current), still ? null : QR.version);
            } else {
                drawPage(canvas.current, source, shown.current, mode);
            }
        };
        const step = (time: number) => {
            if (time >= due) {
                due = (time - due > 1000 / FPS ? time : due) + 1000 / FPS;
                show();
                shown.current += still ? 0 : mode === 'qr' ? 1 : ROUND[mode].frames;
            }
            if (!still) {
                request = requestAnimationFrame(step);
            }
        };
        request = requestAnimationFrame(step);
        const redraw = () => still && show();
        window.addEventListener('resize', redraw);
        return () => {
            cancelAnimationFrame(request);
            window.removeEventListener('resize', redraw);
        };
    }, [source, mode, white, red, screen]);

    const moving = source !== null && source.blocks > 1;
    const perSecond = FPS * (mode === 'qr' ? 1 : ROUND[mode].frames);
    return (
        <div className="relay-show">
            <div className="relay-code" data-round={mode !== 'qr' || undefined} data-white={white || undefined}>
                <canvas ref={canvas} role="img" aria-label={label} data-testid="relay-code" data-blocks={source?.blocks} data-mode={mode} />
            </div>
            <p className="relay-advice"><Sun size={18} aria-hidden /> <span>{t('relay.bright')} {source ? <span className="muted">{moving ? t('relay.duration', { n: Math.max(2, Math.ceil(source.blocks / perSecond / CAUGHT)) }) : t('relay.still')}</span> : null}</span></p>
            {awake ? null : <p className="field__hint">{t('relay.awakeFailed')}</p>}
            {moving ? (
                <div className="relay-modes">
                    <Segmented label={t('relay.mode')} value={mode} onChange={setWanted} options={(colours ? ['fast', 'safe', 'qr'] as const : ['safe', 'qr'] as const).map((value) => ({ value, label: t(LABEL[value]) }))} />
                    <p className="field__hint">{t(mode === 'fast' ? 'relay.fastHint' : mode === 'safe' ? 'relay.safeHint' : 'relay.qrHint')}</p>
                </div>
            ) : null}
            <div className="row-gap wrap">
                {moving && colours && mode !== 'qr' ? <Button small variant="ghost" onClick={() => setScreen(true)}><Maximize size={16} aria-hidden /> {t('relay.screenOpen')}</Button> : null}
                {red ? <Button small variant="ghost" onClick={() => setWhite(!white)}>{t(white ? 'relay.redder' : 'relay.whiter')}</Button> : null}
            </div>
            {moving && colours && mode !== 'qr' ? <p className="field__hint">{t('relay.screenHint')}</p> : null}
            {screen && source ? <ScreenWall source={source} shown={shown} label={label} onClose={() => setScreen(false)} /> : null}
        </div>
    );
}
