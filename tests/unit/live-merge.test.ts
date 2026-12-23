import { describe, expect, it } from 'vitest';
import { clashParts, getPath, merge3, mergeDrop, mergeEntity, mergeOrder, mergePoints, setPath } from '../../src/core/live/merge';
import { classify, heldWait } from '../../src/core/live/errors';

/** Small deterministic generator: failures can be repeated. */
function random(seed: number) {
    let state = seed;
    return () => {
        state = (state * 1664525 + 1013904223) % 4294967296;
        return state / 4294967296;
    };
}

const marker = { kind: 'marker', id: 'm', label: 'M', pos: [1, 1], type: 'poi' };

describe('merge3', () => {
    it('combines different fields and lists the same field', () => {
        expect(merge3(marker, { ...marker, pos: [2, 2] }, { ...marker, label: 'A' })).toEqual({ merged: { ...marker, label: 'A', pos: [2, 2] }, clashes: [] });
        const both = merge3(marker, { ...marker, pos: [2, 2], label: 'B' }, { ...marker, pos: [3, 3] });
        expect(both.merged).toEqual({ ...marker, label: 'B', pos: [3, 3] });
        expect(both.clashes).toEqual([{ path: ['pos'], base: [1, 1], mine: [2, 2], theirs: [3, 3] }]);
    });

    it('goes into nested objects, also when they did not exist before', () => {
        const team = { id: 't', name: 'T' };
        const result = merge3(team, { ...team, planning: { mission: 'hold' } }, { ...team, planning: { task: 'move' } });
        expect(result).toEqual({ merged: { ...team, planning: { mission: 'hold', task: 'move' } }, clashes: [] });
        const meta = { name: 'P', areaId: null, event: null, settings: { grid: 'off', legLabels: true } };
        expect(merge3(meta, { ...meta, name: 'Mine' }, { ...meta, settings: { ...meta.settings, grid: '1km' } }).merged)
            .toEqual({ ...meta, name: 'Mine', settings: { grid: '1km', legLabels: true } });
    });

    it('never decides a deletion against an edit silently', () => {
        for (const [mine, theirs] of [[null, { ...marker, label: 'x' }], [{ ...marker, label: 'x' }, null]]) {
            const result = merge3(marker, mine, theirs);
            expect(result.merged).toEqual(theirs);
            expect(result.clashes).toHaveLength(1);
            expect(result.clashes[0].path).toEqual([]);
        }
        expect(merge3(marker, null, null).clashes).toEqual([]);
        expect(merge3(marker, null, marker)).toEqual({ merged: null, clashes: [] });
    });

    it('keeps an image alignment and a line in one piece', () => {
        const image = { id: 'i', corners: [[0, 0], [1, 0], [1, 1], [0, 1]], fit: { method: 'manual' }, opacity: 1 };
        const moved = [[5, 5], [6, 5], [6, 6], [5, 6]];
        const result = merge3(image, { ...image, corners: moved, opacity: 0.5 }, { ...image, fit: { method: 'affine' }, controlPoints: [{ px: [0, 0] }] });
        expect(result.merged).toEqual({ ...image, opacity: 0.5, fit: { method: 'affine' }, controlPoints: [{ px: [0, 0] }] });
        expect(result.clashes).toHaveLength(1);
        expect(clashParts(result.clashes[0]).map((part) => part.path[0]).sort()).toEqual(['controlPoints', 'corners', 'fit']);

        const line = { kind: 'bearing', id: 'b', start: [0, 0], end: [1, 1] };
        expect(merge3(line, { ...line, start: [9, 9] }, { ...line, end: [8, 8] })).toEqual({ merged: { ...line, start: [9, 9], end: [8, 8] }, clashes: [] });
        const whole = merge3(line, { ...line, start: [9, 9], end: [9, 8] }, { ...line, end: [8, 8] });
        expect(whole.merged).toEqual({ ...line, end: [8, 8] });
        expect(clashParts(whole.clashes[0])).toHaveLength(2);
    });

    it('merges attachments by id and phases as a set', () => {
        const el = { ...marker, phaseIds: ['p1'], attachments: [{ id: 'a', name: 'A' }] };
        const mine = { ...el, phaseIds: ['p1', 'p2'], attachments: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] };
        const theirs = { ...el, phaseIds: ['p1', 'p3'], attachments: [{ id: 'a', name: 'renamed' }] };
        const result = merge3(el, mine, theirs);
        expect(result.clashes).toEqual([]);
        expect(result.merged).toMatchObject({ phaseIds: ['p1', 'p3', 'p2'], attachments: [{ id: 'a', name: 'renamed' }, { id: 'b', name: 'B' }] });
        // Empty means «every phase»: combining it with a selection would change its meaning.
        expect(merge3(el, { ...el, phaseIds: [] }, theirs).clashes[0].path).toEqual(['phaseIds']);
    });

    it('recognises my own earlier write on the server', () => {
        const sent = { ...marker, label: 'one' };
        expect(merge3(marker, { ...marker, label: 'two' }, { ...sent, notes: 'theirs' }, { alts: [sent] }))
            .toEqual({ merged: { ...marker, label: 'two', notes: 'theirs' }, clashes: [] });
    });

    it('turns an invalid combination into one clash over the whole object', () => {
        const result = mergeEntity(marker, { ...marker, label: 'B' }, { ...marker, pos: [2, 2] }, () => false);
        expect(result.merged).toEqual({ ...marker, pos: [2, 2] });
        expect(result.clashes).toEqual([{ path: [], base: marker, mine: { ...marker, label: 'B' }, theirs: { ...marker, pos: [2, 2] } }]);
    });

    it('keeps or lists every field in 20,000 random merges', () => {
        const next = random(7);
        const paths = [['a'], ['b'], ['c', 'x'], ['c', 'y']];
        for (let i = 0; i < 20000; i++) {
            const base = { id: 'e', a: 0, b: 0, c: { x: 0, y: 0 } };
            const edit = (value: number) => paths.reduce<unknown>((out, path) => (next() < 0.4 ? setPath(out, path, value) : out), base);
            const mine = edit(1);
            const theirs = edit(2);
            const result = merge3(base, mine, theirs);
            for (const path of paths) {
                const m = getPath(mine, path);
                const o = getPath(theirs, path);
                const listed = result.clashes.some((c) => c.path.join() === path.join() && c.mine === 1);
                expect(getPath(result.merged, path)).toBe(o !== 0 ? 2 : m);
                expect(listed).toBe(m !== 0 && o !== 0);
            }
        }
    });
});

describe('mergePoints', () => {
    it('combines changes in different places', () => {
        expect(mergePoints([[0, 0], [1, 1], [2, 2]], [[0, 0], [1, 1], [9, 9]], [[0, 0], [0.5, 0.5], [1, 1], [2, 2]])).toEqual([[0, 0], [0.5, 0.5], [1, 1], [9, 9]]);
        expect(mergePoints([[0, 0], [1, 1], [2, 2]], [[0, 0], [7, 7], [2, 2]], [[0, 0], [8, 8], [2, 2]])).toBeNull();
    });

    it('keeps every point both sides added or removed, or refuses', () => {
        const next = random(11);
        let merged = 0;
        for (let i = 0; i < 5000; i++) {
            const base = Array.from({ length: 8 }, (_, n) => [n, 0]);
            const edit = (tag: number) => {
                const at = Math.floor(next() * 8);
                const kind = next();
                const list = [...base];
                const added = [at + 0.5, tag];
                list.splice(at, kind < 0.4 ? 0 : 1, ...(kind < 0.8 ? [added] : []));
                return { list, added: kind < 0.8 ? added : null, removed: kind < 0.4 ? null : base[at] };
            };
            const mine = edit(1);
            const theirs = edit(2);
            const result = mergePoints(base, mine.list, theirs.list);
            if (!result) {
                continue;
            }
            merged += 1;
            for (const side of [mine, theirs]) {
                expect(!side.added || result.some((p) => p.join() === side.added!.join())).toBe(true);
                expect(!side.removed || !result.some((p) => p.join() === side.removed!.join())).toBe(true);
            }
        }
        expect(merged).toBeGreaterThan(3000);
    });
});

describe('mergeDrop', () => {
    it('keeps what a partner changed during the drag', () => {
        const route = { kind: 'route', id: 'r', points: [[1, 1], [2, 2], [3, 3]], style: 'planned' };
        const result = mergeDrop(route, { ...route, points: [[1, 1], [2, 2], [3, 4]] }, { ...route, points: [[0, 0], [1, 1], [2, 2], [3, 3]], style: 'actual' } as typeof route);
        expect(result).toEqual({ next: { ...route, points: [[0, 0], [1, 1], [2, 2], [3, 4]], style: 'actual' }, clashes: [] });
        expect(mergeDrop(marker, { ...marker, pos: [2, 2] }, { ...marker, pos: [3, 3] })).toMatchObject({ next: { pos: [3, 3] }, clashes: [{ mine: [2, 2] }] });
        expect(mergeDrop(marker, { ...marker, pos: [2, 2] }, undefined)).toMatchObject({ next: null, clashes: [{ path: [], theirs: null }] });
    });
});

describe('mergeOrder', () => {
    it('satisfies two different moves', () => {
        expect(mergeOrder(['a', 'b', 'c'], ['b', 'c', 'a'], ['c', 'a', 'b'])).toEqual({ merged: ['c', 'b', 'a'], changed: true, clash: false });
        expect(mergeOrder(['a', 'b', 'c', 'd'], ['b', 'a', 'c', 'd'], ['a', 'b', 'd', 'c']).merged).toEqual(['b', 'a', 'd', 'c']);
    });

    it('knows that a server order may lack later objects', () => {
        expect(mergeOrder(['a', 'b', 'c', 'd'], ['d', 'a', 'b', 'c'], ['a', 'b'])).toEqual({ merged: ['d', 'a', 'b', 'c'], changed: true, clash: false });
        expect(mergeOrder(['a', 'b'], ['a', 'b'], ['b', 'a', 'x'])).toEqual({ merged: ['b', 'a', 'x'], changed: false, clash: false });
    });

    it('keeps every relation someone changed, or says so', () => {
        const next = random(3);
        const shuffle = (list: string[]) => {
            const out = [...list];
            for (let k = 0; k < 1 + Math.floor(next() * 2); k++) {
                const [item] = out.splice(Math.floor(next() * out.length), 1);
                out.splice(Math.floor(next() * (out.length + 1)), 0, item);
            }
            return out;
        };
        let clashes = 0;
        for (let i = 0; i < 5000; i++) {
            const base = ['a', 'b', 'c', 'd', 'e', 'f'];
            const mine = shuffle(base);
            const theirs = shuffle(base);
            const result = mergeOrder(base, mine, theirs);
            expect([...result.merged].sort()).toEqual(base);
            if (result.clash) {
                clashes += 1;
                expect(result.merged).toEqual(theirs);
                continue;
            }
            for (const side of [mine, theirs]) {
                for (const x of base) {
                    for (const y of base) {
                        const before = (list: string[]) => list.indexOf(x) < list.indexOf(y);
                        if (x !== y && before(side) !== before(base)) {
                            expect(before(result.merged)).toBe(before(side));
                        }
                    }
                }
            }
        }
        expect(clashes).toBeLessThan(1500);
    });
});

describe('setPath', () => {
    it('changes one field and removes with undefined', () => {
        const value = { id: 'e', attachments: [{ id: 'a', name: 'A' }], planning: { task: 't' } };
        expect(setPath(value, ['attachments', 'a', 'name'], 'B')).toEqual({ ...value, attachments: [{ id: 'a', name: 'B' }] });
        expect(setPath(value, ['attachments', 'a'], undefined)).toEqual({ ...value, attachments: [] });
        expect(setPath({ id: 'e' }, ['attachments', 'a'], { id: 'a' })).toEqual({ id: 'e', attachments: [{ id: 'a' }] });
        expect(setPath(value, ['planning', 'task'], undefined)).toEqual({ ...value, planning: {} });
        expect(value.attachments[0].name).toBe('A');
    });
});

describe('classify', () => {
    const failed = (message: string, extra: object = {}) => Object.assign(new Error(message), extra);
    it('goes by status and SQLSTATE, not by words in the text', () => {
        expect(classify(failed('exceeded usage limit', { status: 402 }))).toBe('quota');
        expect(classify(failed('rate limit: too large a batch', { status: 429 }))).toBe('busy');
        expect(classify(failed('project paused', { status: 540 }))).toBe('paused');
        expect(classify(failed('25006 cannot execute INSERT in a read-only transaction'))).toBe('quota');
        expect(classify(failed('disk full', { code: '53100', status: 500 }))).toBe('quota');
        expect(classify(failed('plan full', { code: 'AT002', status: 400 }))).toBe('planFull');
        expect(classify(failed('limit: too many', { code: 'AT006', status: 400 }))).toBe('permanent');
        expect(classify(failed('23514 violates check constraint'))).toBe('permanent');
        expect(classify(failed('Failed to fetch limit'))).toBe('network');
        expect(classify(failed('timeout'))).toBe('network');
        expect(classify(failed('forbidden'))).toBe('forbidden');
        expect(classify(failed('x', { status: 503 }))).toBe('network');
        expect(classify(null)).toBe('network');
    });

    it('waits longer each time, up to an hour', () => {
        expect(heldWait('paused', 1)).toBe(5 * 60_000);
        expect(heldWait('paused', 9)).toBe(60 * 60_000);
    });
});

describe('taking back what was sent without an answer (alts)', () => {
    const base = { kind: 'route', id: 'r', label: 'A', points: [[0, 0], [1, 1], [2, 2], [3, 3]], phaseIds: ['p1', 'p2'] };
    const sent = { ...base, label: 'WRONG', points: [[0, 9], [1, 1], [2, 2], [3, 3]], phaseIds: ['p1', 'p2', 'p3'] };

    it('landed, and the partner went on from it: only mine is taken back', () => {
        const theirs = { ...sent, points: [[0, 9], [1, 1], [2, 2], [3, 7]], phaseIds: ['p1', 'p2', 'p3', 'p4'], notes: 'Kim' };
        expect(merge3(base, base, theirs, { collection: 'elements', alts: [sent] })).toEqual({
            merged: { ...base, points: [[0, 0], [1, 1], [2, 2], [3, 7]], phaseIds: ['p1', 'p2', 'p4'], notes: 'Kim' }, clashes: [],
        });
    });

    it('not landed: the partner\'s change stays', () => {
        const theirs = { ...base, label: 'Kim', points: [[0, 0], [1, 1], [2, 2], [3, 7]], phaseIds: ['p1', 'p2', 'p4'] };
        expect(merge3(base, base, theirs, { collection: 'elements', alts: [sent] })).toEqual({ merged: theirs, clashes: [] });
    });

    it('a deletion by the partner stays, a deletion of mine that landed does not', () => {
        expect(merge3(base, base, null, { alts: [sent] })).toEqual({ merged: null, clashes: [] });
        expect(merge3(base, base, null, { alts: [null] })).toEqual({ merged: base, clashes: [] });
    });

    it('an image alignment is never put together from two', () => {
        const image = { id: 'i', corners: [1], controlPoints: [1], fit: 'a' };
        const mine = { ...image, corners: [2], controlPoints: [2] };
        const { merged, clashes } = merge3(image, image, { ...mine, controlPoints: [3] }, { collection: 'images', alts: [mine] });
        expect(merged).toMatchObject({ corners: [2], controlPoints: [3] });
        expect(clashes).toHaveLength(1);
    });
});
