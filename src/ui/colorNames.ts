import type { StringKey } from '../i18n';

/** Spoken names for the palette colours in use (teams, objects, pens), so no one hears a hex code. */
const NAMED: [hex: string, name: StringKey][] = [
    ['#2f6fc4', 'color.blue'], ['#2f9fe0', 'color.lightBlue'], ['#c8393f', 'color.red'], ['#e8402a', 'color.red'],
    ['#2f9d5e', 'color.green'], ['#3bb273', 'color.green'], ['#e09a1a', 'color.orange'], ['#d08a1e', 'color.orange'],
    ['#7a4cc2', 'color.purple'], ['#1f9aa6', 'color.teal'], ['#b5487f', 'color.pink'], ['#6b7a2a', 'color.olive'],
    ['#e8c24d', 'color.yellow'], ['#f2c230', 'color.yellow'], ['#14181b', 'color.black'], ['#f4f4f4', 'color.white'],
    ['#888888', 'color.grey'], ['#7a4a26', 'color.brown'],
];

function channels(hex: string): number[] | null {
    const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
    return match ? match.slice(1).map((part) => parseInt(part, 16)) : null;
}

/** Name of a palette colour; any other colour gets the name of the nearest one. */
export function colorName(hex: string): StringKey {
    const rgb = channels(hex);
    if (!rgb) {
        return 'color.custom';
    }
    let best: StringKey = 'color.custom';
    let distance = Infinity;
    for (const [candidate, name] of NAMED) {
        const other = channels(candidate) as number[];
        const d = rgb.reduce((sum, value, i) => sum + (value - other[i]) ** 2, 0);
        if (d < distance) {
            distance = d;
            best = name;
        }
    }
    return best;
}
