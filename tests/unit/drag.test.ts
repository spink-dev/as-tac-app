import { describe, expect, it } from 'vitest';
import type { Element, Project } from '../../src/core/model/schema';
import { affectsZoneNames, sameDrag, type Drag } from '../../src/map/drag';
import { buildPlanCollections, type RenderContext } from '../../src/map/planFeatures';
import { formatDateTime, formatTime, relativeTime } from '../../src/i18n';
import { createProject } from '../../src/core/model/factory';

const marker = (id: string, label: string, pos: [number, number] = [8, 47]): Element => ({ id, kind: 'marker', type: 'hq', pos, label, layerId: 'l' } as unknown as Element);
const zone = (label: string): Element => ({ id: 'z', kind: 'zone', category: 'safe', fillOpacity: 0.2, label, layerId: 'l', shape: { type: 'circle', center: [8, 47], radiusM: 50 } } as unknown as Element);
const plan = (elements: Element[]): Project => ({ ...createProject({ name: 'Test', areaId: null, center: [8, 47], zoom: 14 }), elements });
const ctx: RenderContext = { mode: 'plan', phaseId: null, streamer: 'off', selection: new Set(), bearingUnit: 'deg', briefingInk: [], streamerInk: [] };

describe('dragging', () => {
    it('draws the plan again only when something besides the position changed', () => {
        const project = plan([marker('a', 'A')]);
        const ui = { mode: 'plan', phaseIndex: 0, streamer: 'off', selection: [], briefingInk: [], streamerInk: [], cursor: null };
        const drag = { project, ui, prefs: { bearingUnit: 'deg' }, focusPhaseId: null, ids: ['a'] } as unknown as Drag;
        expect(sameDrag(drag, { ...drag, ui: { ...drag.ui, cursor: [8, 47] } })).toBe(true);
        expect(sameDrag(drag, { ...drag, project: { ...project } })).toBe(false);
        expect(sameDrag(drag, { ...drag, ui: { ...drag.ui, streamer: 'public' } })).toBe(false);
        expect(sameDrag(drag, { ...drag, ids: ['a', 'b'] })).toBe(false);
    });

    it('draws everything while a marker moves that a zone takes part of its name from', () => {
        const project = plan([marker('a', 'Miliz HQ'), marker('b', 'Tor'), zone('Miliz HQ · Safe Zone')]);
        expect(affectsZoneNames([project.elements[0]], project)).toBe(true);
        expect(affectsZoneNames([project.elements[1]], project)).toBe(false);
    });

    it('shows a dragged object exactly as the whole plan would', () => {
        const project = plan([marker('a', 'Miliz HQ'), zone('Miliz HQ · Safe Zone')]);
        const whole = buildPlanCollections(project, ctx, 1, true);
        const moved = buildPlanCollections({ ...project, elements: [project.elements[1]] }, { ...ctx, namedFrom: project }, 1, true);
        const rest = buildPlanCollections(project, { ...ctx, hideIds: new Set(['z']) }, 1, true);
        expect(whole.labels.features.map((feature) => feature.properties?.text)).toEqual(['Safe Zone']);
        for (const key of ['zones', 'points', 'labels'] as const) {
            expect([...rest[key].features, ...moved[key].features]).toEqual(whole[key].features);
        }
    });
});

describe('dates and times', () => {
    it('read as before, with each formatter made once', () => {
        const iso = '2026-12-23T16:05:00Z';
        const date = new Date(iso);
        for (const [locale, language] of [['de', 'de-CH'], ['en', 'en'], ['de', 'de-CH']] as const) {
            expect(formatDateTime(iso, locale)).toBe(date.toLocaleString(language, { dateStyle: 'short', timeStyle: 'short' }));
            expect(formatTime(iso, locale)).toBe(date.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' }));
            expect(relativeTime('2020-01-02T12:00:00Z', locale)).toBe(new Date('2020-01-02T12:00:00Z').toLocaleDateString(language));
        }
        expect(formatDateTime('broken', 'de')).toBe('Invalid Date');
    });
});
