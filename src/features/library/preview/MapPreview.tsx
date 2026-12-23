import { useEffect, useRef, useState } from 'react';
import { usePrefs } from '../../../core/store/prefs';
import { bundledArea } from '../../../core/areas/catalog';
import type { AreaMeta } from '../../../core/areas/types';
import { formatDistance } from '../../../core/geo/geo';
import { PALETTES } from '../../../map/palette';
import { areaSketch, planPicture, planSketch } from './cache';
import { drawPreview, frameFor, scaleBar } from './draw';
import type { PlanSketch } from './plan';
import type { Sketch } from './sketch';

interface Props {
    areaId: string | null;
    /** The area on this device, when it is there. */
    installed?: AreaMeta;
    plan?: { id: string; updatedAt: string };
    /** The large preview: more detail, place names, scale bar. */
    large?: boolean;
    /** Size of plan symbols (cards 0.6, rows 0.45). */
    size?: number;
    className?: string;
}

interface Content {
    sketch: Sketch | null;
    plan: PlanSketch | null;
    images: Map<string, ImageBitmap>;
}

/**
 * A map drawn once on a plain canvas: no map engine, no network. Decorative for screen readers —
 * name, field and state stand next to it as text.
 */
export function MapPreview({ areaId, installed, plan, large = false, size = large ? 1 : 0.6, className = '' }: Props) {
    const host = useRef<HTMLDivElement>(null);
    const canvas = useRef<HTMLCanvasElement>(null);
    const appearance = usePrefs((state) => state.appearance);
    const redFilter = usePrefs((state) => state.appearance === 'red' && state.redMapFilter);
    const [near, setNear] = useState(large);
    const [content, setContent] = useState<Content | null>(null);
    const [box, setBox] = useState<{ w: number; h: number } | null>(null);

    // Cards further down are drawn when they come close.
    useEffect(() => {
        const element = host.current;
        if (!element || near) {
            return;
        }
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
                setNear(true);
            }
        }, { rootMargin: '300px' });
        observer.observe(element);
        return () => observer.disconnect();
    }, [near]);

    useEffect(() => {
        const element = host.current;
        if (!element) {
            return;
        }
        const observer = new ResizeObserver(() => setBox({ w: element.clientWidth, h: element.clientHeight }));
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    const planId = plan?.id;
    const updatedAt = plan?.updatedAt;
    const sha = installed?.sha256;
    useEffect(() => {
        if (!near) {
            return;
        }
        let alive = true;
        const show = (patch: Partial<Content>) => {
            if (alive) {
                setContent((current) => ({ sketch: null, plan: null, images: new Map(), ...current, ...patch }));
            }
        };
        const run = async () => {
            const drawing = planId && updatedAt ? planSketch(planId, updatedAt) : Promise.resolve(null);
            const base = areaId ? await areaSketch(areaId, installed, 'thumb') : null;
            const overlay = await drawing;
            show({ sketch: base, plan: overlay });
            if (overlay?.images.length) {
                const images = new Map<string, ImageBitmap>();
                for (const image of overlay.images) {
                    const picture = await planPicture(image.hash);
                    if (picture) {
                        images.set(image.hash, picture);
                    }
                }
                show({ images });
            }
            if (large && areaId && installed) {
                const full = await areaSketch(areaId, installed, 'full');
                if (full) {
                    show({ sketch: full });
                }
            }
        };
        void run();
        return () => {
            alive = false;
        };
        // `installed` is a new object on every refresh; its hash says whether the map changed.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [near, areaId, sha, planId, updatedAt, large]);

    const area = content?.sketch?.bounds ?? installed?.bounds ?? bundledArea(areaId)?.bounds ?? null;
    const frame = box ? frameFor(content?.plan?.bounds ?? null, area, box.w, box.h, !large) : null;

    useEffect(() => {
        const element = canvas.current;
        const ctx = element?.getContext('2d');
        if (!element || !ctx || !box || !content || box.w === 0) {
            return;
        }
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        element.width = Math.round(box.w * ratio);
        element.height = Math.round(box.h * ratio);
        drawPreview(ctx, {
            width: box.w, height: box.h, ratio, palette: PALETTES[appearance], frame, sketch: content.sketch, plan: content.plan, images: content.images,
            size, places: large, font: getComputedStyle(element).fontFamily,
        });
        // `frame` follows from box and content.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [box, content, appearance, size, large]);

    const bar = large && frame && content?.sketch ? scaleBar(frame, 110) : null;
    return (
        <div ref={host} className={`preview ${large ? 'preview--large' : ''} ${redFilter ? 'map--red' : ''} ${content ? 'is-ready' : ''} ${className}`} data-ready={content ? 'true' : undefined} aria-hidden="true">
            <canvas ref={canvas} />
            {bar ? (
                <span className="preview__scale num">
                    <span className="preview__bar" style={{ width: bar.px }} />
                    {formatDistance(bar.meters)}
                </span>
            ) : null}
            {large && content?.sketch ? <span className="preview__credit">© OpenStreetMap</span> : null}
        </div>
    );
}
