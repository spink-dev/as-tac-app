import type { Map as MlMap } from 'maplibre-gl';
import { renderPlan } from './ref';
import { getAsset, isRenderableImage, onAssetStored } from '../core/storage/assets';
import type { Appearance } from '../core/store/prefs';
import { PALETTES } from './palette';

const RATIO = 2;

export const UNIT_SYMBOLS = [
    'infantry', 'recon', 'sniper', 'support', 'medic', 'hq', 'vehicle', 'engineer', 'signal', 'mortar', 'star', 'chevron', 'skull', 'shield', 'bolt', 'crown',
] as const;
export type UnitSymbol = typeof UNIT_SYMBOLS[number];

const STATUS_COLORS: Record<string, string> = {
    unknown: '#8a9097', enemy: '#d0343c', contested: '#e09a1a', secured: '#2f9d5e', lost: '#5b5f66',
};

function canvas(width: number, height = width) {
    const c = document.createElement('canvas');
    c.width = Math.round(width * RATIO);
    c.height = Math.round(height * RATIO);
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    ctx.scale(RATIO, RATIO);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    return { c, ctx };
}

function toImage(c: HTMLCanvasElement) {
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    return { width: c.width, height: c.height, data: new Uint8Array(ctx.getImageData(0, 0, c.width, c.height).data.buffer) };
}

function contrastInk(hex: string): string {
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#14181b' : '#ffffff';
}

/** Lighter version of a colour, for symbols that must carry by brightness alone (red light). */
function lighten(hex: string, amount: number): string {
    const n = parseInt(hex.slice(1), 16);
    const mix = (c: number) => Math.round(c + (255 - c) * amount).toString(16).padStart(2, '0');
    return `#${mix((n >> 16) & 255)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
}

/** Transparent margin around a symbol; kept small, since labels keep clear of the whole image. */
const MARGIN = 2;
const SYMBOL_SIZE = 30;
const UNIT_SIZE = 34;
/** Height of the unit frame as a share of its width. */
const UNIT_RATIO = 0.68;

/**
 * Where a symbol touches the ground. Most sit centred on their point; a flag stands on the foot of
 * its pole and a pin on its tip.
 */
export type SymbolAnchor = 'center' | 'hq' | 'flag' | 'pin';

export function symbolAnchor(type: string): SymbolAnchor {
    return type === 'hq' || type === 'flag' ? type : type === 'custom' ? 'pin' : 'center';
}

/** `icon-offset` per anchor: moves the image so that its foot or tip lies on the point. */
export const ANCHOR_OFFSET: Record<SymbolAnchor, [number, number]> = {
    center: [0, 0],
    hq: [SYMBOL_SIZE * (0.5 - 0.28), 3 - SYMBOL_SIZE / 2],
    flag: [SYMBOL_SIZE * (0.5 - 0.28), 2 - SYMBOL_SIZE / 2],
    pin: [0, 2 - SYMBOL_SIZE / 2],
};

/**
 * Distance in px from the ground point that a label must keep to clear its own symbol. MapLibre sets
 * text about 4 px closer than asked (its baseline shift), which is added here.
 */
export function labelClearance(type: string, scale = 1): number {
    switch (type) {
        case 'unit':
            return (UNIT_SIZE * scale * UNIT_RATIO) / 2 + MARGIN + 7;
        case 'logo':
            return 20 * scale + 7;
        case 'enemy':
            return UNIT_SIZE / 2 + MARGIN + 7;
        case 'poi':
            return 11;
        case 'hq':
        case 'flag':
            // The pole stands inside its box: enough to pass beside it as well as below.
            return SYMBOL_SIZE * 0.28 + MARGIN + 3;
        default:
            return symbolAnchor(type) === 'center' ? SYMBOL_SIZE / 2 + MARGIN + 7 : 3 + MARGIN + 4;
    }
}

function drawUnitGlyph(ctx: CanvasRenderingContext2D, symbol: string, x: number, y: number, w: number, h: number, ink: string, cutOut = false) {
    ctx.strokeStyle = ink;
    ctx.fillStyle = ink;
    ctx.lineWidth = 2;
    const cx = x + w / 2;
    const cy = y + h / 2;
    if (symbol.startsWith('text:')) {
        const text = symbol.slice(5, 7).toUpperCase();
        ctx.font = `700 ${text.length > 1 ? 11 : 13}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, cx, cy + 0.5);
        return;
    }
    ctx.beginPath();
    switch (symbol) {
        case 'infantry':
            ctx.moveTo(x, y);
            ctx.lineTo(x + w, y + h);
            ctx.moveTo(x + w, y);
            ctx.lineTo(x, y + h);
            ctx.stroke();
            break;
        case 'recon':
            ctx.moveTo(x, y + h);
            ctx.lineTo(x + w, y);
            ctx.stroke();
            break;
        case 'sniper':
            ctx.arc(cx, cy, h * 0.32, 0, Math.PI * 2);
            ctx.moveTo(cx, y + 1);
            ctx.lineTo(cx, y + h - 1);
            ctx.moveTo(cx - h * 0.55, cy);
            ctx.lineTo(cx + h * 0.55, cy);
            ctx.stroke();
            break;
        case 'support':
            ctx.arc(cx, cy, 3.2, 0, Math.PI * 2);
            ctx.fill();
            break;
        case 'medic':
            ctx.lineWidth = 3;
            ctx.moveTo(cx, y + 2);
            ctx.lineTo(cx, y + h - 2);
            ctx.moveTo(cx - h * 0.4, cy);
            ctx.lineTo(cx + h * 0.4, cy);
            ctx.stroke();
            break;
        case 'hq':
            ctx.moveTo(x + 3, y + h);
            ctx.lineTo(x + 3, y + 1);
            ctx.lineTo(x + w - 3, y + h * 0.3);
            ctx.lineTo(x + 3, y + h * 0.6);
            ctx.stroke();
            break;
        case 'vehicle':
            ctx.ellipse(cx, cy, w * 0.36, h * 0.3, 0, 0, Math.PI * 2);
            ctx.stroke();
            break;
        case 'engineer':
            ctx.moveTo(x + 3, y + h - 2);
            ctx.lineTo(x + 3, y + 3);
            ctx.lineTo(x + w - 3, y + 3);
            ctx.lineTo(x + w - 3, y + h - 2);
            ctx.moveTo(cx, y + 3);
            ctx.lineTo(cx, y + h - 2);
            ctx.stroke();
            break;
        case 'signal':
            ctx.moveTo(x + 2, y + 2);
            ctx.lineTo(cx, y + h - 2);
            ctx.lineTo(cx, y + 2);
            ctx.lineTo(x + w - 2, y + h - 2);
            ctx.stroke();
            break;
        case 'mortar':
            ctx.arc(cx, cy + 2, 3, 0, Math.PI * 2);
            ctx.moveTo(cx, cy - 1);
            ctx.lineTo(cx, y + 1);
            ctx.moveTo(cx - 3, y + 4);
            ctx.lineTo(cx, y + 1);
            ctx.lineTo(cx + 3, y + 4);
            ctx.stroke();
            break;
        case 'star':
            for (let i = 0; i < 10; i++) {
                const r = i % 2 === 0 ? h * 0.48 : h * 0.2;
                const a = (Math.PI / 5) * i - Math.PI / 2;
                ctx.lineTo(cx + r * Math.cos(a), cy + r * Math.sin(a));
            }
            ctx.closePath();
            ctx.fill();
            break;
        case 'skull':
            ctx.arc(cx, cy - 1, h * 0.36, Math.PI, 0);
            ctx.lineTo(cx + h * 0.28, cy + h * 0.42);
            ctx.lineTo(cx - h * 0.28, cy + h * 0.42);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = contrastInk(ink);
            ctx.globalCompositeOperation = cutOut ? 'destination-out' : 'source-over';
            ctx.beginPath();
            ctx.arc(cx - 3, cy - 1, 1.8, 0, Math.PI * 2);
            ctx.arc(cx + 3, cy - 1, 1.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalCompositeOperation = 'source-over';
            break;
        case 'shield':
            ctx.moveTo(cx, y + 1);
            ctx.lineTo(x + w * 0.78, y + 3);
            ctx.lineTo(x + w * 0.74, cy + 2);
            ctx.lineTo(cx, y + h - 1);
            ctx.lineTo(x + w * 0.26, cy + 2);
            ctx.lineTo(x + w * 0.22, y + 3);
            ctx.closePath();
            ctx.stroke();
            break;
        case 'bolt':
            ctx.moveTo(cx + 2, y + 1);
            ctx.lineTo(cx - 4, cy + 1);
            ctx.lineTo(cx, cy + 1);
            ctx.lineTo(cx - 2, y + h - 1);
            ctx.lineTo(cx + 4, cy - 1);
            ctx.lineTo(cx, cy - 1);
            ctx.closePath();
            ctx.fill();
            break;
        case 'crown':
            ctx.moveTo(x + 3, y + h - 2);
            ctx.lineTo(x + 3, y + 3);
            ctx.lineTo(cx - 3, cy);
            ctx.lineTo(cx, y + 2);
            ctx.lineTo(cx + 3, cy);
            ctx.lineTo(x + w - 3, y + 3);
            ctx.lineTo(x + w - 3, y + h - 2);
            ctx.closePath();
            ctx.fill();
            break;
        default:
            ctx.moveTo(x + 3, y + h - 3);
            ctx.lineTo(cx, y + 3);
            ctx.lineTo(x + w - 3, y + h - 3);
            ctx.stroke();
    }
}

const glyphMasks = new Map<string, string>();

/** A unit symbol as a CSS mask (data URL), so interface text colour applies in every appearance. */
export function glyphMask(symbol: string): string {
    let url = glyphMasks.get(symbol);
    if (!url) {
        const { c, ctx } = canvas(22, 15);
        drawUnitGlyph(ctx, symbol, 1.5, 1.5, 19, 12, '#000000', true);
        url = c.toDataURL();
        glyphMasks.set(symbol, url);
    }
    return url;
}

function drawMarker(type: string, teamColor: string, symbol: string, status: string, scale: number, appearance: Appearance) {
    const palette = PALETTES[appearance];
    const line = palette.iconLine;
    const base = type === 'unit' || type === 'enemy' ? UNIT_SIZE : type === 'poi' ? 11 : SYMBOL_SIZE;
    const s = Math.round(base * scale);
    const height = type === 'unit' ? Math.round(s * UNIT_RATIO) : s;
    const { c, ctx } = canvas(s + 2 * MARGIN, height + 2 * MARGIN);
    ctx.translate(MARGIN, MARGIN);
    // Red light leaves only brightness: own units are bright and filled, enemies dark with a bright edge.
    const color = appearance === 'red' && type !== 'poi' ? lighten(teamColor, 0.45) : teamColor;
    const ink = contrastInk(color);
    // White would swallow the coloured parts there, since both end up fully bright.
    const plate = appearance === 'red' ? palette.labelHalo : '#ffffff';
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ffffff';
    switch (type) {
        case 'unit': {
            ctx.fillStyle = color;
            ctx.strokeStyle = line;
            ctx.beginPath();
            ctx.roundRect(1, 1, s - 2, height - 2, 3);
            ctx.fill();
            ctx.lineWidth = 1.5;
            ctx.stroke();
            drawUnitGlyph(ctx, symbol || 'infantry', 6, 5, s - 12, height - 10, ink);
            break;
        }
        case 'enemy': {
            const hollow = appearance === 'red';
            ctx.fillStyle = hollow ? palette.labelHalo : color;
            ctx.strokeStyle = hollow ? color : line;
            ctx.lineWidth = hollow ? 2.5 : 1.5;
            ctx.beginPath();
            ctx.moveTo(s / 2, 1);
            ctx.lineTo(s - 1, s / 2);
            ctx.lineTo(s / 2, s - 1);
            ctx.lineTo(1, s / 2);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
            drawUnitGlyph(ctx, symbol || 'infantry', s * 0.33, s * 0.33, s * 0.34, s * 0.34, hollow ? color : ink);
            break;
        }
        case 'objective': {
            const ring = appearance === 'red' ? color : STATUS_COLORS[status] ?? color;
            ctx.fillStyle = plate;
            ctx.beginPath();
            ctx.arc(s / 2, s / 2, s / 2 - 2, 0, Math.PI * 2);
            ctx.fill();
            ctx.lineWidth = 4;
            ctx.strokeStyle = status && status !== 'unknown' ? ring : color;
            ctx.stroke();
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(s / 2, s / 2, s * 0.14, 0, Math.PI * 2);
            ctx.fill();
            break;
        }
        case 'medic': {
            ctx.fillStyle = plate;
            ctx.strokeStyle = line;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.roundRect(2, 2, s - 4, s - 4, 4);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = color;
            const b = s * 0.16;
            ctx.fillRect(s / 2 - b / 2 - 1, s * 0.22, b + 2, s * 0.56);
            ctx.fillRect(s * 0.22, s / 2 - b / 2 - 1, s * 0.56, b + 2);
            break;
        }
        case 'respawn': {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(s / 2, s / 2, s / 2 - 2, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = ink;
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.arc(s / 2, s / 2, s * 0.24, -Math.PI * 0.2, Math.PI * 1.35);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(s * 0.68, s * 0.24);
            ctx.lineTo(s * 0.76, s * 0.4);
            ctx.lineTo(s * 0.58, s * 0.4);
            ctx.closePath();
            ctx.fillStyle = ink;
            ctx.fill();
            break;
        }
        case 'danger': {
            ctx.fillStyle = color;
            ctx.strokeStyle = line;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(s / 2, 2);
            ctx.lineTo(s - 2, s - 3);
            ctx.lineTo(2, s - 3);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = ink;
            ctx.fillRect(s / 2 - 1.5, s * 0.36, 3, s * 0.3);
            ctx.fillRect(s / 2 - 1.5, s * 0.72, 3, 3);
            break;
        }
        case 'hq':
        case 'flag': {
            ctx.strokeStyle = line;
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.moveTo(s * 0.28, s - 2);
            ctx.lineTo(s * 0.28, 2);
            ctx.stroke();
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.moveTo(s * 0.3, 3);
            ctx.lineTo(s - 3, s * 0.2);
            ctx.lineTo(s * 0.3, s * 0.42);
            ctx.closePath();
            ctx.fill();
            ctx.lineWidth = 1;
            ctx.stroke();
            if (type === 'hq') {
                ctx.fillStyle = line;
                ctx.beginPath();
                ctx.arc(s * 0.28, s - 3, 3, 0, Math.PI * 2);
                ctx.fill();
            }
            break;
        }
        case 'poi': {
            ctx.fillStyle = color;
            ctx.strokeStyle = palette.placeLine;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.roundRect(1, 1, s - 2, s - 2, 2);
            ctx.fill();
            ctx.stroke();
            break;
        }
        default: {
            ctx.fillStyle = color;
            ctx.strokeStyle = line;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            const r = s * 0.32;
            ctx.arc(s / 2, r + 2, r, Math.PI, 0);
            ctx.lineTo(s / 2, s - 2);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = ink;
            ctx.beginPath();
            ctx.arc(s / 2, r + 2, r * 0.38, 0, Math.PI * 2);
            ctx.fill();
        }
    }
    return toImage(c);
}

/** Ring around a selected symbol. An image rather than a circle, so it follows the symbol's offset. */
function drawRing(color: string) {
    const { c, ctx } = canvas(52);
    ctx.beginPath();
    ctx.arc(26, 26, 24, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.22;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
    return toImage(c);
}

function drawPattern(kind: string, color: string) {
    const size = 12;
    const { c, ctx } = canvas(size);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let o = -size; o <= size * 2; o += 6) {
        ctx.moveTo(o, size);
        ctx.lineTo(o + size, 0);
        if (kind === 'cross') {
            ctx.moveTo(o, 0);
            ctx.lineTo(o + size, size);
        }
    }
    ctx.stroke();
    return toImage(c);
}

function drawArrow(color: string, head: boolean) {
    const size = head ? 18 : 12;
    const { c, ctx } = canvas(size);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    if (head) {
        ctx.moveTo(2, 3);
        ctx.lineTo(size - 2, size / 2);
        ctx.lineTo(2, size - 3);
        ctx.closePath();
        ctx.fill();
    } else {
        ctx.moveTo(3, 2);
        ctx.lineTo(size - 4, size / 2);
        ctx.lineTo(3, size - 2);
        ctx.stroke();
    }
    return toImage(c);
}

/** Stand-in while a logo is missing (live download pending) or can't be shown: never an empty marker. */
function drawLogoPlaceholder(scale: number) {
    const size = Math.round(40 * scale);
    const { c, ctx } = canvas(size);
    const r = size * 0.36;
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.strokeStyle = '#3b4250';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#3b4250';
    ctx.font = `600 ${Math.round(r * 1.1)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('?', size / 2, size / 2 + 1);
    return toImage(c);
}

async function drawLogo(hash: string, scale: number) {
    const asset = await getAsset(hash);
    if (!isRenderableImage(asset)) {
        return drawLogoPlaceholder(scale);
    }
    const bitmap = await createImageBitmap(asset!.blob).catch(() => null);
    if (!bitmap) {
        return drawLogoPlaceholder(scale);
    }
    const size = Math.round(40 * scale);
    const { c, ctx } = canvas(size);
    const ratio = Math.min(size / bitmap.width, size / bitmap.height);
    const w = bitmap.width * ratio;
    const h = bitmap.height * ratio;
    ctx.drawImage(bitmap, (size - w) / 2, (size - h) / 2, w, h);
    bitmap.close();
    return toImage(c);
}

/**
 * Generate icons lazily for any `icon-image` id the plan layers reference. MapLibre 6 waits for
 * the resolver (also for async team logos), so no placeholder or second tile pass is needed.
 */
export function installIconFactory(map: MlMap) {
    // A logo that arrives later (live partner, import) replaces its stand-in.
    const stop = onAssetStored((hash) => {
        const stale = map.listImages().filter((id) => id.startsWith(`logo|${hash}|`));
        stale.forEach((id) => map.removeImage(id));
        if (stale.length > 0) {
            renderPlan();
        }
    });
    map.once('remove', stop);
    map.setMissingStyleImageResolver(async (id) => {
        if (map.hasImage(id)) {
            return;
        }
        const parts = id.split('|');
        try {
            let image: ReturnType<typeof toImage> | null = null;
            if (parts[0] === 'mk') {
                const [, type, color, symbol, status, scale, appearance] = parts;
                image = drawMarker(type, color, symbol, status, Number(scale) || 1, appearance in PALETTES ? appearance as Appearance : 'day');
            } else if (parts[0] === 'ring') {
                image = drawRing(parts[1]);
            } else if (parts[0] === 'pat') {
                image = drawPattern(parts[1], parts[2]);
            } else if (parts[0] === 'arrow' || parts[0] === 'head') {
                image = drawArrow(parts[1], parts[0] === 'head');
            } else if (parts[0] === 'logo') {
                const ready = isRenderableImage(await getAsset(parts[1]));
                image = await drawLogo(parts[1], Number(parts[2]) || 1);
                // The logo may have arrived while the stand-in was drawn: draw the real one.
                if (!ready && isRenderableImage(await getAsset(parts[1]))) {
                    image = await drawLogo(parts[1], Number(parts[2]) || 1);
                }
            }
            if (image && !map.hasImage(id)) {
                map.addImage(id, image, { pixelRatio: RATIO });
            }
        } catch (error) {
            console.warn('icon generation failed', id, error);
        }
    });
}

export function markerIconId(type: string, color: string, symbol = '', status = '', scale = 1, appearance: Appearance = 'day'): string {
    return `mk|${type}|${color}|${symbol}|${status}|${scale.toFixed(2)}|${appearance}`;
}
