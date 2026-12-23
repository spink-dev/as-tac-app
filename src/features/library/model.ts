import type { ProjectIndexRow } from '../../core/storage/db';
import { MAX } from '../../core/model/schema';
import { BUNDLED_AREAS, bundledArea, countryName, START_FIELD } from '../../core/areas/catalog';
import type { AreaMeta, BundledArea } from '../../core/areas/types';

/** From this many plans on, search and sort help more than they cost. */
export const SEARCH_FROM = 6;

export const SORTS = ['changed', 'name', 'field'] as const;
export type Sort = typeof SORTS[number];

/** Lower case, no accents, «ss» for «ß»: «zurich» finds «Zürich», «chateau» finds «Château». */
export function fold(text: string): string {
    return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(/[’'‘]/g, '').trim();
}

/** Every word of the query occurs somewhere in the texts. */
export function matches(query: string, ...texts: (string | undefined)[]): boolean {
    const haystack = fold(texts.filter(Boolean).join(' '));
    return fold(query).split(/\s+/).every((word) => haystack.includes(word));
}

/** Catalogue fields by name, place or country, across all countries; hits in the name come first. */
export function searchFields(query: string, locale: 'de' | 'en', areas: readonly BundledArea[] = BUNDLED_AREAS): BundledArea[] {
    if (!fold(query)) {
        return [];
    }
    const collator = new Intl.Collator(locale === 'de' ? 'de-CH' : 'en');
    return areas
        .filter((area) => matches(query, area.name, area.place, countryName(area.country, locale)))
        .sort((a, b) => Number(matches(query, b.name)) - Number(matches(query, a.name)) || collator.compare(a.name, b.name));
}

export function sortPlans(rows: readonly ProjectIndexRow[], sort: Sort, pins: ReadonlySet<string>, fieldOf: (row: ProjectIndexRow) => string, locale: 'de' | 'en'): ProjectIndexRow[] {
    const collator = new Intl.Collator(locale === 'de' ? 'de-CH' : 'en', { numeric: true });
    const newest = (a: ProjectIndexRow, b: ProjectIndexRow) => b.updatedAt.localeCompare(a.updatedAt);
    const order = {
        changed: newest,
        name: (a: ProjectIndexRow, b: ProjectIndexRow) => collator.compare(a.name, b.name) || newest(a, b),
        field: (a: ProjectIndexRow, b: ProjectIndexRow) => collator.compare(fieldOf(a), fieldOf(b)) || newest(a, b),
    }[sort];
    return [...rows].sort((a, b) => Number(pins.has(b.id)) - Number(pins.has(a.id)) || order(a, b));
}

/** «Bärenkopf · Fort de la Tête de l'Ours» → «Bärenkopf». */
export function shortField(name: string): string {
    return name.split(' · ')[0];
}

/** «Mahlwinkel 23.12.2026»; a second one that day gets «(2)». */
export function defaultPlanName(field: string | null, fallback: string, locale: 'de' | 'en', taken: ReadonlySet<string>, now = new Date()): string {
    const date = now.toLocaleDateString(locale === 'en' ? 'en-GB' : 'de-CH', { day: 'numeric', month: 'numeric', year: 'numeric' });
    const base = `${(field ? shortField(field) : fallback).slice(0, MAX.projectName - 20)} ${date}`;
    return freeName(base, taken);
}

/** The name itself, or with the next free number: «Zug 2», «Zug 2 (2)», «Zug 2 (3)». */
export function freeName(name: string, taken: ReadonlySet<string>): string {
    const base = name.replace(/ \(\d+\)$/, '').slice(0, MAX.projectName - 6);
    let free = taken.has(name) ? base : name;
    for (let n = 2; taken.has(free); n++) {
        free = `${base} (${n})`;
    }
    return free;
}

export type MapState =
    | { kind: 'none' }
    | { kind: 'here' }
    /** `parts`: some of it came from another device and is shown already. */
    | { kind: 'loadable'; bytes: number; parts?: boolean }
    | { kind: 'missing' };

/** Is a plan's base map on this device? Mahlwinkel ships with the app once that is stored offline. */
export function mapState(areaId: string | null, installed: readonly AreaMeta[], appOffline: boolean): MapState {
    if (!areaId) {
        return { kind: 'none' };
    }
    const here = installed.find((area) => area.id === areaId);
    const field = bundledArea(areaId);
    if (here?.partial && field) {
        return { kind: 'loadable', bytes: field.bytes, parts: true };
    }
    if (here || (areaId === START_FIELD && appOffline)) {
        return { kind: 'here' };
    }
    return field ? { kind: 'loadable', bytes: field.bytes } : { kind: 'missing' };
}

const KEY = 'as-tac.library';

export interface ListPrefs {
    sort: Sort;
    pins: string[];
}

/** How this device lists its plans: a device preference, never part of a plan. */
export function readListPrefs(): ListPrefs {
    try {
        const value = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ListPrefs>;
        return {
            sort: SORTS.includes(value.sort as Sort) ? value.sort as Sort : 'changed',
            pins: Array.isArray(value.pins) ? value.pins.filter((id) => typeof id === 'string') : [],
        };
    } catch {
        return { sort: 'changed', pins: [] };
    }
}

export function writeListPrefs(prefs: ListPrefs) {
    try {
        localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch {
        // Private window: the choice lasts until the page closes.
    }
}
