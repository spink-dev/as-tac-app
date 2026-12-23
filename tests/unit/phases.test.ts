import { beforeEach, describe, expect, it } from 'vitest';
import { createProject } from '../../src/core/model/factory';
import { newObjectPhases, focusedPhaseIndex, focusPhase, phaseIdsFor, usePhaseFocus } from '../../src/core/store/phaseFocus';
import { inAllPhases, inNoPhase, inPhase, phaseChanges, togglePhase } from '../../src/features/briefing/assign';
import { diffPhases } from '../../src/map/phaseFade';
import { PLAN_KEYS } from '../../src/map/planLayers';
import type { PlanCollections } from '../../src/map/planFeatures';

const phases = ['a', 'b', 'c'].map((id) => ({ id, name: id }));
const project = { ...createProject({ name: 'P', areaId: null }), phases };

describe('phase of new objects', () => {
    beforeEach(() => {
        focusPhase(null);
        usePhaseFocus.setState({ scope: 'only' });
    });

    it('joins every phase as long as none is chosen', () => {
        expect(newObjectPhases(project)).toEqual({});
    });

    it('joins the chosen phase, or it and all later ones', () => {
        focusPhase('b');
        expect(newObjectPhases(project)).toEqual({ phaseIds: ['b'] });
        usePhaseFocus.setState({ scope: 'from' });
        expect(newObjectPhases(project)).toEqual({ phaseIds: ['b', 'c'] });
    });

    it('treats a phase that was deleted meanwhile as «all»', () => {
        focusPhase('gone');
        expect(focusedPhaseIndex(project)).toBe(-1);
        expect(newObjectPhases(project)).toEqual({});
    });

    it('stores «from the first phase on» as all phases', () => {
        expect(phaseIdsFor(phases, 0, 'from')).toBeUndefined();
    });
});

describe('assigning phases', () => {
    it('goes from «all» to just the tapped phase', () => {
        expect(togglePhase(undefined, 'b', true, phases)).toEqual(['b']);
    });

    it('keeps the plan order and turns a full set into «all»', () => {
        expect(togglePhase(['c'], 'a', true, phases)).toEqual(['a', 'c']);
        expect(togglePhase(['a', 'c'], 'b', true, phases)).toBeUndefined();
    });

    it('never lets the last phase taken away mean «all»', () => {
        const none = togglePhase(['b'], 'b', false, phases);
        expect(none?.length).toBeGreaterThan(0);
        expect(inNoPhase([none], phases)).toBe(true);
        expect(togglePhase(none, 'a', true, phases)).toEqual(['a']);
    });

    it('shows a mixed state for a mixed selection', () => {
        expect(inPhase([['a'], ['a', 'b']], 'a')).toBe(true);
        expect(inPhase([['a'], ['a', 'b']], 'b')).toBe('mixed');
        expect(inPhase([undefined, ['a']], 'a')).toBe('mixed');
        expect(inAllPhases([undefined, ['a']])).toBe('mixed');
        expect(inAllPhases([undefined, undefined])).toBe(true);
    });
});

describe('change between phases', () => {
    it('counts what appears and leaves, not what stays', () => {
        const elements = [undefined, ['a'], ['b'], ['a', 'b'], ['b', 'c']].map((phaseIds, i) => ({ id: String(i), phaseIds }));
        expect(phaseChanges({ elements } as never, 'a', 'b')).toEqual({ added: 2, removed: 1 });
    });

    it('fades only what differs and keeps the rest untouched', () => {
        const build = (...ids: string[]) => {
            const empty = Object.fromEntries(PLAN_KEYS.map((key) => [key, { type: 'FeatureCollection', features: [] }])) as unknown as PlanCollections;
            empty.points = { type: 'FeatureCollection', features: ids.map((id) => ({ type: 'Feature', properties: { id }, geometry: { type: 'Point', coordinates: [0, 0] } })) };
            return empty;
        };
        const next = build('stays', 'new');
        const { entering, leaving, union } = diffPhases(build('stays', 'old'), next);
        expect(entering).toEqual([{ key: 'points', id: 'new' }]);
        expect(leaving).toEqual([{ key: 'points', id: 'old' }]);
        expect(union.points.features.map((f) => f.properties?.id)).toEqual(['old', 'stays', 'new']);
        expect(union.lines).toBe(next.lines);
    });
});
