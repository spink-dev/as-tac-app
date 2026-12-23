import { describe, expect, it } from 'vitest';
import { plural, translate, type StringKey } from '../../src/i18n';
import { S } from '../../src/i18n/strings';
import { colorName } from '../../src/ui/colorNames';
import { migratePrefs, normalizePrefs, PREFS_VERSION, storedRecord } from '../../src/core/store/prefs';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

describe('string table', () => {
    const entries = Object.entries(S) as [string, readonly [string, string]][];

    it('has German and English for every key', () => {
        const missing = entries.filter(([, pair]) => pair.length !== 2 || !pair[0].trim() || !pair[1].trim()).map(([key]) => key);
        expect(missing).toEqual([]);
    });

    it('uses Swiss spelling (no ß) in German', () => {
        expect(entries.filter(([, [de]]) => de.includes('ß')).map(([key]) => key)).toEqual([]);
    });

    it('has the same placeholders in both languages', () => {
        const differing = entries.filter(([, [de, en]]) => placeholders(de).join() !== placeholders(en).join()).map(([key]) => key);
        expect(differing).toEqual([]);
    });

    it('has well-formed word forms (no stray braces or bars once filled in)', () => {
        const wrong = entries.filter(([key, pair]) => (['de', 'en'] as const).some((locale, i) => {
            const names = [...pair[i].matchAll(/\{(\w+)/g)].map((match) => match[1]);
            return [1, 2].some((n) => /[{}|]/.test(translate(locale, key as StringKey, Object.fromEntries(names.map((name) => [name, n])))));
        })).map(([key]) => key);
        expect(wrong).toEqual([]);
    });
});

describe('singular and plural', () => {
    it('takes the singular for exactly one', () => {
        expect([0, 1, 2].map((n) => plural(n, 'Plan', 'Pläne'))).toEqual(['Pläne', 'Plan', 'Pläne']);
        expect(translate('de', 'layers.elements', { n: 1 })).toBe('1 Objekt');
        expect(translate('de', 'layers.elements', { n: 0 })).toBe('0 Objekte');
        expect(translate('en', 'layers.elements', { n: '1' })).toBe('1 object');
        expect(translate('de', 'teams.deleted', { name: 'Alpha', n: 1 })).toBe('Team «Alpha» gelöscht. 1 Objekt hat keine Teamzuordnung mehr.');
    });

    it('never reads an inserted name as a word form', () => {
        expect(translate('de', 'teams.deleted', { name: '{n|a|b}', n: 2 })).toContain('«{n|a|b}»');
    });
});

describe('colour names', () => {
    it('names palette colours and the nearest one for any other', () => {
        expect(colorName('#2F6FC4')).toBe('color.blue');
        expect(colorName('#c9383e')).toBe('color.red');
        expect(colorName('#000000')).toBe('color.black');
        expect(colorName('nonsense')).toBe('color.custom');
    });
});

describe('preferences migration', () => {
    it('starts in German without stored preferences, whatever the browser says', () => {
        expect(migratePrefs(null, 'en-US').prefs.locale).toBeUndefined();
        expect(migratePrefs(null, 'en-US').version).toBe(PREFS_VERSION);
    });

    it('resets an English that alpha.1 took over from an English browser', () => {
        const { prefs, changed } = migratePrefs({ locale: 'en', bearingUnit: 'mil' }, 'en-GB');
        expect(prefs.locale).toBe('de');
        expect(prefs.bearingUnit).toBe('mil');
        expect(changed).toBe(true);
    });

    it('keeps an English chosen by hand on a German browser', () => {
        expect(migratePrefs({ locale: 'en' }, 'de-CH').prefs.locale).toBe('en');
    });

    it('leaves current preferences alone, including a later English choice', () => {
        const { prefs, changed } = migratePrefs({ v: PREFS_VERSION, locale: 'en' }, 'en-US');
        expect(prefs.locale).toBe('en');
        expect(changed).toBe(false);
    });

    it('does not touch preferences written by a newer app', () => {
        const newer = { v: PREFS_VERSION + 3, locale: 'en', futureField: 42 };
        const { prefs, version, changed } = migratePrefs(newer, 'en-US');
        expect(prefs).toEqual(newer);
        expect(version).toBe(PREFS_VERSION + 3);
        expect(changed).toBe(false);
    });

    it('survives garbage', () => {
        expect(migratePrefs('nonsense', 'de').prefs).toEqual({ v: PREFS_VERSION });
        expect(migratePrefs([1, 2], 'de').prefs).toEqual({ v: PREFS_VERSION });
        expect(migratePrefs({ v: 'x', locale: 'en' }, 'en').prefs.locale).toBe('de');
    });
});

describe('preferences on this device', () => {
    it('defaults to German and sane values', () => {
        const { prefs, rejected } = normalizePrefs({}, 'day');
        expect(prefs.locale).toBe('de');
        expect(prefs.mediaDownload).toBe('auto');
        expect(rejected).toEqual({});
    });

    it('drops malformed values but reports them', () => {
        const { prefs, rejected, foreign } = normalizePrefs({ locale: 'fr', bearingUnit: 'grad', keybinds: { a: 'x', b: null }, extra: 1, v: 2 }, 'dark');
        expect(prefs.locale).toBe('de');
        expect(prefs.bearingUnit).toBe('deg');
        expect(prefs.keybinds).toEqual({ a: 'x' });
        expect(rejected).toEqual({ locale: 'fr', bearingUnit: 'grad', keybinds: { a: 'x', b: null } });
        expect(foreign).toEqual({ extra: 1 });
    });

    it('never stores the appearance in the record and keeps what a newer app wrote', () => {
        const { prefs } = normalizePrefs({}, 'red');
        const record = storedRecord({ ...prefs, locale: 'en' }, { foreign: { extra: 1 }, preserved: { mediaDownload: 'never' }, version: 9 });
        expect(record.appearance).toBeUndefined();
        expect(record).toMatchObject({ extra: 1, mediaDownload: 'never', locale: 'en', v: 9 });
        expect(JSON.parse(JSON.stringify(record))).not.toHaveProperty('appearance');
    });
});
