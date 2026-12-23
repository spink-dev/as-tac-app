import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSnapIndex, snapToBase, snapToPlan } from '../../src/map/snap';
import { idsInBox, pathTouchesBox, selectable } from '../../src/map/select';
import { clipCenter, makeClip, placeClip } from '../../src/core/clipboard';
import { draftInfo } from '../../src/features/workspace/draftInfo';
import { bestFirst } from '../../src/features/workspace/CommandPalette';
import { bindingFor, eventCombo, formatCombo } from '../../src/core/shortcuts/registry';
import { createLayer, createProject, createTeam } from '../../src/core/model/factory';
import { useProject } from '../../src/core/store/project';
import { useUi } from '../../src/core/store/ui';
import { copySelection, deleteSelection, duplicateSelection, nudgeSelection, pasteAt, selectAll } from '../../src/core/actions';
import { distanceM } from '../../src/core/geo/geo';
import type { Element, LngLat, Project, Stroke } from '../../src/core/model/schema';

vi.stubGlobal('window', globalThis.window ?? { setTimeout, clearTimeout, matchMedia: () => ({ matches: false }) });

const marker = (id: string, pos: LngLat, extra: Partial<Element> = {}): Element => ({ kind: 'marker', id, pos, type: 'unit', ...extra }) as Element;
const route = (id: string, points: LngLat[]): Element => ({ kind: 'route', id, points, style: 'planned', arrow: true });
const zone = (id: string, points: LngLat[]): Element => ({ kind: 'zone', id, shape: { type: 'polygon', points }, category: 'ao', fillOpacity: 0.2 });
const stroke = (id: string, points: LngLat[]): Stroke => ({ id, points, color: '#e8402a', width: 4, opacity: 1 });

function plan(patch: Partial<Project> = {}): Project {
    return { ...createProject({ name: 'Test', areaId: null } as never), ...patch };
}

/** Metres east and north of a fixed point. */
const at = (x: number, y: number): LngLat => [11.8 + x / (111195 * Math.cos((52.4 * Math.PI) / 180)), 52.4 + y / 111195];

describe('snapping', () => {
    const base = buildSnapIndex({
        type: 'FeatureCollection',
        features: [
            { type: 'Feature', properties: { building: 'yes' }, geometry: { type: 'Polygon', coordinates: [[at(0, 0), at(20, 0), at(20, 10), at(0, 10), at(0, 0)]] } },
            { type: 'Feature', properties: { highway: 'track' }, geometry: { type: 'LineString', coordinates: [at(-500, 30), at(900, 30)] } },
            { type: 'Feature', properties: { waterway: 'stream' }, geometry: { type: 'LineString', coordinates: [at(-500, 60), at(900, 60)] } },
        ],
    });

    it('finds building corners and the nearest spot on a path, but nothing else', () => {
        const corner = snapToBase(at(22, 11), base, 6);
        expect(corner?.kind).toBe('corner');
        expect(corner && distanceM(corner.p, at(20, 10))).toBeLessThan(0.01);
        const path = snapToBase(at(400, 34), base, 6);
        expect(path?.kind).toBe('path');
        expect(path && distanceM(path.p, at(400, 30))).toBeLessThan(0.05);
        expect(snapToBase(at(400, 60), base, 6)).toBeNull();
        expect(snapToBase(at(10, 5), base, 4)).toBeNull();
    });

    it('prefers a corner over a path within reach', () => {
        expect(snapToBase(at(10, 24), base, 20)?.kind).toBe('corner');
    });

    it('takes the nearest own point, not the dragged object, and no marker for a marker', () => {
        const elements = [marker('m', at(0, 0)), route('r', [at(5, 0), at(50, 0)])];
        expect(snapToPlan(at(1, 0), { elements }, 8)).toMatchObject({ kind: 'marker' });
        expect(snapToPlan(at(1, 0), { elements, markers: false }, 8)).toMatchObject({ kind: 'vertex', p: at(5, 0) });
        expect(snapToPlan(at(6, 0), { elements, exclude: new Set(['r', 'm']) }, 8)).toBeNull();
        expect(snapToPlan(at(200, 0), { elements, draft: [at(203, 0)] }, 8)?.p).toEqual(at(203, 0));
    });
});

describe('selection box', () => {
    const screen = (p: LngLat) => ({ x: p[0], y: p[1] });

    it('sees lines that only pass through', () => {
        expect(pathTouchesBox([{ x: -10, y: 5 }, { x: 30, y: 5 }], 0, 0, 10, 10)).toBe(true);
        expect(pathTouchesBox([{ x: -10, y: 5 }, { x: 5, y: 30 }], 0, 0, 10, 10)).toBe(false);
        expect(pathTouchesBox([{ x: 20, y: 0 }, { x: 20, y: 10 }], 0, 0, 10, 10)).toBe(false);
    });

    it('takes what it touches, whichever way it was drawn, but not the zone around it', () => {
        const project = plan({ elements: [marker('in', [5, 5]), marker('out', [50, 5]), route('through', [[-5, 5], [20, 6]]), zone('around', [[-90, -80], [90, -80], [0, 80]])], drawings: [stroke('ink', [[2, 2], [3, 3]])] });
        expect(idsInBox(project, { x0: 10, y0: 10, x1: 0, y1: 0 }, screen).sort()).toEqual(['in', 'ink', 'through']);
    });

    it('leaves out locked, hidden and briefing-only items', () => {
        const hidden = { ...createLayer('Versteckt'), visible: false };
        const locked = { ...createLayer('Gesperrt'), locked: true };
        const project = plan();
        project.layers = [...project.layers, hidden, locked];
        project.elements = [marker('a', [1, 1]), marker('b', [1, 1], { locked: true }), marker('c', [1, 1], { layerId: hidden.id }), marker('d', [1, 1], { layerId: locked.id })];
        project.drawings = [stroke('s', [[1, 1], [2, 2]]), { ...stroke('t', [[1, 1], [2, 2]]), briefingOnly: true }];
        const { elements, strokes } = selectable(project);
        expect([...elements, ...strokes].map((item) => item.id)).toEqual(['a', 's']);
    });
});

describe('copy and paste', () => {
    it('lands centred on the target with new ids and the same size in metres', () => {
        const source = plan({ elements: [route('r', [[8, 47], [8.01, 47]])] });
        const other = plan();
        const clip = makeClip(source, new Set(['r']))!;
        const { elements } = placeClip(clip, other, [20, 60], other.layers[0].id);
        const pasted = elements[0] as Extract<Element, { kind: 'route' }>;
        expect(pasted.id).not.toBe('r');
        expect(distanceM(pasted.points[0], pasted.points[1]) / distanceM([8, 47], [8.01, 47])).toBeCloseTo(1, 2);
        expect((pasted.points[0][0] + pasted.points[1][0]) / 2).toBeCloseTo(20, 9);
        expect(clipCenter(clip)).toEqual([8.004999999999999, 47].map((n) => expect.closeTo(n, 9)));
    });

    it('keeps references the target plan knows and drops the others', () => {
        const teamA = createTeam(0, 'Alpha');
        const teamB = createTeam(1, 'Bravo');
        const source = plan({ teams: [teamA, teamB] });
        source.elements = [marker('a', [8, 47], { teamId: teamA.id, phaseIds: ['p1'], sourceId: 'x', locked: true }), marker('b', [8, 47], { teamId: teamB.id })];
        const alphaThere = createTeam(3, 'Alpha');
        const target = plan({ teams: [alphaThere] });
        const [a, b] = placeClip(makeClip(source, new Set(['a', 'b']))!, target, [8, 47], 'L').elements;
        expect(a.teamId).toBe(alphaThere.id);
        for (const key of ['phaseIds', 'sourceId', 'locked']) {
            expect(a).not.toHaveProperty(key);
        }
        expect(b).not.toHaveProperty('teamId');
        expect(a.layerId).toBe('L');
        const same = placeClip(makeClip(source, new Set(['a']))!, source, [8, 47], source.layers[0].id).elements[0];
        expect(same.phaseIds).toEqual(['p1']);
    });
});

describe('group actions are one undo step', () => {
    afterEach(() => useProject.getState().close());
    const state = () => useProject.getState();
    const open = () => {
        const project = plan({ elements: [marker('a', [8, 47]), marker('b', [8.001, 47])], drawings: [stroke('s', [[8, 47], [8.002, 47]])] });
        useProject.getState().load(project);
        useUi.getState().resetSession();
    };

    it('selects, copies and pastes objects and ink together', () => {
        open();
        selectAll();
        expect(useUi.getState().selection).toEqual(['a', 'b', 's']);
        expect(copySelection()).toBe(true);
        expect(pasteAt([8.5, 47])).toBe(true);
        expect(state().project?.elements).toHaveLength(4);
        expect(state().project?.drawings).toHaveLength(2);
        expect(state().past).toHaveLength(1);
        expect(useUi.getState().selection).toHaveLength(3);
        const [first] = state().project!.elements.slice(2);
        pasteAt([8.5, 47]);
        const [second] = state().project!.elements.slice(4);
        expect(first.kind === 'marker' && second.kind === 'marker' && first.pos[0] !== second.pos[0]).toBe(true);
        state().undo();
        state().undo();
        expect(state().project?.elements).toHaveLength(2);
        expect(state().project?.drawings).toHaveLength(1);
    });

    it('duplicates, nudges and deletes ink with the rest', () => {
        open();
        selectAll();
        duplicateSelection();
        expect(state().project?.drawings).toHaveLength(2);
        nudgeSelection(1, 0, ([x, y]) => [x, y], (p) => p);
        expect(state().project?.drawings[1].points[0][0]).toBeGreaterThan(8.5);
        deleteSelection();
        expect(state().project?.elements.map((e) => e.id)).toEqual(['a', 'b']);
        expect(state().project?.drawings.map((d) => d.id)).toEqual(['s']);
        expect(state().past).toHaveLength(3);
    });
});

describe('draft bar numbers', () => {
    it('shows the last leg and the total', () => {
        const info = draftInfo({ tool: 'route', points: [at(0, 0), at(0, 100), at(50, 100)] });
        expect(info.leg?.bearing).toBeCloseTo(90, 0);
        expect(info.leg?.meters).toBeCloseTo(50, 0);
        expect(info.leg?.live).toBe(false);
        expect(info.totalM).toBeCloseTo(150, 0);
        expect(info.areaM2).toBeNull();
    });

    it('follows the cursor once it has left the last point', () => {
        expect(draftInfo({ tool: 'route', points: [at(0, 0)], hover: at(0, 0.2) }).leg).toBeNull();
        expect(draftInfo({ tool: 'route', points: [at(0, 0)], hover: at(0, 40) }).leg).toMatchObject({ live: true });
        expect(draftInfo({ tool: 'zone', points: [at(0, 0), at(100, 0)], hover: at(100, 100) }).areaM2).toBeCloseTo(5000, -2);
    });

    it('gives the start point of the leg and no area for an outline that crosses itself', () => {
        const points = [at(0, 0), at(100, 100), at(100, 0), at(0, 100)];
        expect(draftInfo({ tool: 'zone', points })).toMatchObject({ areaM2: null, crosses: true, leg: { from: at(100, 0) } });
        expect(draftInfo({ tool: 'route', points }).crosses).toBe(false);
    });
});

describe('zoom keys', () => {
    const key = (init: Partial<KeyboardEvent>) => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init }) as KeyboardEvent;
    it('survive the "+" that joins a combo', () => {
        expect(eventCombo(key({ key: '+', shiftKey: true }))).toBe(bindingFor('view.zoomIn', {}));
        expect(eventCombo(key({ key: '-' }))).toBe(bindingFor('view.zoomOut', {}));
        expect(eventCombo(key({ key: '+', ctrlKey: true }))).toBe('mod+plus');
        expect(formatCombo('plus')).toBe('+');
    });
});

describe('search results', () => {
    it('puts the exact name first, then beginnings, then the rest in their order', () => {
        const items = [{ label: '814 Testgelände' }, { label: 'Funk', meta: 'Gelände' }, { label: 'Altes Gelände' }, { label: 'Geländeprofil' }, { label: 'Gelände' }, { label: 'Live' }];
        expect(bestFirst(items, 'gelände').map((item) => item.label)).toEqual(['Gelände', 'Geländeprofil', 'Altes Gelände', '814 Testgelände', 'Funk']);
    });
});
