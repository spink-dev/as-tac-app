import { usePrefs, type Locale } from '../core/store/prefs';
import { S, type StringKey } from './strings';

export type { StringKey };

/** `one` for exactly 1, else `many` (German and English share this rule; 0 takes the plural). */
export function plural(n: number, one: string, many: string): string {
    return n === 1 ? one : many;
}

/** Word forms inside a text: `{n|Objekt|Objekte}` picks the first form when the variable `n` is 1. A form may contain variables. */
const FORMS = /\{(\w+)\|((?:[^|{}]|\{\w+\})*)\|((?:[^|{}]|\{\w+\})*)\}/g;

export function translate(locale: Locale, key: StringKey, vars?: Record<string, string | number>): string {
    const entry = S[key];
    let text: string = entry ? entry[locale === 'en' ? 1 : 0] : key;
    if (vars) {
        // Forms first, so inserted names are never read as one.
        text = text.replace(FORMS, (_, name: string, one: string, many: string) => plural(Number(vars[name]), one, many));
        for (const [name, value] of Object.entries(vars)) {
            text = text.replaceAll(`{${name}}`, String(value));
        }
    }
    return text;
}

export function t(key: StringKey, vars?: Record<string, string | number>): string {
    return translate(usePrefs.getState().locale, key, vars);
}

export function useT() {
    const locale = usePrefs((state) => state.locale);
    return (key: StringKey, vars?: Record<string, string | number>) => translate(locale, key, vars);
}

const formats = new Map<string, Intl.DateTimeFormat | Intl.RelativeTimeFormat>();

/** Formatters are slow to make and lists use them once per row, so each is made once. */
function format<F extends Intl.DateTimeFormat | Intl.RelativeTimeFormat>(name: string, locale: Locale, make: (language: string) => F): F {
    const key = `${name}|${locale}`;
    let found = formats.get(key) as F | undefined;
    if (!found) {
        found = make(locale === 'en' ? 'en' : 'de-CH');
        formats.set(key, found);
    }
    return found;
}

function formatDate(iso: string, locale: Locale, name: string, options?: Intl.DateTimeFormatOptions): string {
    const date = new Date(iso);
    // A formatter throws on a broken date; `toLocaleString` said this instead.
    return Number.isNaN(date.getTime()) ? 'Invalid Date' : format(name, locale, (language) => new Intl.DateTimeFormat(language, options)).format(date);
}

export function relativeTime(iso: string, locale: Locale): string {
    const diff = (Date.now() - Date.parse(iso)) / 1000;
    const rtf = format('relative', locale, (language) => new Intl.RelativeTimeFormat(language, { numeric: 'auto' }));
    if (diff < 60) {
        return rtf.format(-Math.round(diff), 'second');
    }
    if (diff < 3600) {
        return rtf.format(-Math.round(diff / 60), 'minute');
    }
    if (diff < 86400) {
        return rtf.format(-Math.round(diff / 3600), 'hour');
    }
    if (diff < 86400 * 30) {
        return rtf.format(-Math.round(diff / 86400), 'day');
    }
    return formatDate(iso, locale, 'day');
}

export function formatDateTime(iso: string, locale: Locale): string {
    return formatDate(iso, locale, 'dateTime', { dateStyle: 'short', timeStyle: 'short' });
}

export function formatTime(iso: string, locale: Locale): string {
    return formatDate(iso, locale, 'time', { hour: '2-digit', minute: '2-digit' });
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    if (bytes < 1024 * 1024 * 1024) {
        return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    }
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
