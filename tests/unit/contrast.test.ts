import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Text on background pairs the stylesheets use, by token name. `hud` is translucent and sits on the map; it is checked over `bg`. */
const TEXT_PAIRS: Record<string, string[]> = {
    ink: ['bg', 'surface', 'surface-2', 'surface-3', 'hud', 'accent-weak', 'ok-weak', 'warn-weak', 'danger-weak'],
    'ink-2': ['bg', 'surface', 'surface-2', 'surface-3', 'hud', 'accent-weak'],
    'ink-3': ['bg', 'surface', 'surface-2', 'hud', 'accent-weak'],
    accent: ['bg', 'surface', 'surface-2', 'hud', 'accent-weak'],
    'accent-ink': ['accent', 'accent-hover'],
    ok: ['surface', 'ok-weak'],
    warn: ['surface', 'hud', 'warn-weak'],
    danger: ['surface', 'surface-2', 'hud', 'danger-weak'],
    info: ['surface'],
    'toast-ink': ['toast'],
    'toast-action': ['toast'],
};

type Rgb = [number, number, number];
type Color = { rgb: Rgb; alpha: number };

const css = readFileSync(new URL('../../src/ui/styles/tokens.css', import.meta.url), 'utf8');

/** OKLCH to linear sRGB, clipped per channel. */
function oklch(l: number, c: number, h: number): Rgb {
    const a = c * Math.cos((h * Math.PI) / 180);
    const b = c * Math.sin((h * Math.PI) / 180);
    const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
    return [
        4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
        -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
        -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
    ].map((v) => Math.min(1, Math.max(0, v))) as Rgb;
}

function tokens(mode: string): Record<string, Color> {
    const start = css.indexOf(`[data-appearance='${mode}'] {`);
    const block = css.slice(start, css.indexOf('}', start));
    const found: Record<string, Color> = {};
    for (const [, name, l, c, h, alpha] of block.matchAll(/--([\w-]+): oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\);/g)) {
        found[name] = { rgb: oklch(Number(l), Number(c), Number(h)), alpha: alpha === undefined ? 1 : Number(alpha) };
    }
    // Aliases such as `--toast: var(--ink)`.
    for (const [, name, target] of block.matchAll(/--([\w-]+): var\(--([\w-]+)\);/g)) {
        found[name] = found[target];
    }
    return found;
}

const encode = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Browsers blend translucent colours in encoded sRGB. */
function over(top: Color, below: Color): Rgb {
    return top.rgb.map((v, i) => decode(encode(v) * top.alpha + encode(below.rgb[i]) * (1 - top.alpha))) as Rgb;
}

function contrast(a: Rgb, b: Rgb): number {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light + 0.05) / (dark + 0.05);
}

describe.each(['day', 'dark', 'red'])('contrast in %s', (mode) => {
    const all = tokens(mode);

    it('reaches 4.5:1 for every text pair in use', () => {
        const low: string[] = [];
        for (const [text, backgrounds] of Object.entries(TEXT_PAIRS)) {
            for (const background of backgrounds) {
                expect(all[text], text).toBeDefined();
                expect(all[background], background).toBeDefined();
                const ratio = contrast(all[text].rgb, over(all[background], all.bg));
                if (ratio < 4.5) {
                    low.push(`${text} on ${background}: ${ratio.toFixed(2)}`);
                }
            }
        }
        expect(low).toEqual([]);
    });

    it('keeps the order title, value, hint', () => {
        const [ink, second, third] = ['ink', 'ink-2', 'ink-3'].map((name) => contrast(all[name].rgb, all.surface.rgb));
        expect(ink).toBeGreaterThan(second);
        expect(second).toBeGreaterThan(third);
    });

    it('shows selection and focus colours at 3:1 or more', () => {
        expect(contrast(all.accent.rgb, all.surface.rgb)).toBeGreaterThanOrEqual(3);
        expect(contrast(all.accent.rgb, all.bg.rgb)).toBeGreaterThanOrEqual(3);
    });
});
