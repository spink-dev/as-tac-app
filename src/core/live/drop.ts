import type { Element, ImageOverlay, Stroke } from '../model/schema';
import { mutate, useProject } from '../store/project';
import type { DiffCollection } from '../store/diff';
import { mergeDrop, type FieldClash } from './merge';

/** The end of a drag, merged with what partners changed while it lasted. */

export interface DropClash {
    collection: DiffCollection;
    entityId: string;
    clashes: FieldClash[];
    mine: unknown;
}

let sink: ((clashes: DropClash[]) => void) | null = null;

/** The live session lists what a drop could not place. */
export function setDropClashSink(next: typeof sink): void {
    sink = next;
}

interface Item {
    id: string;
}

function commit(label: string, groups: { collection: 'elements' | 'drawings' | 'images'; drops: { start: Item; dragged: Item }[] }[]): boolean {
    const project = useProject.getState().project;
    if (!project || useProject.getState().readOnly) {
        return false;
    }
    const writes: { collection: 'elements' | 'drawings' | 'images'; next: Item }[] = [];
    const lost: DropClash[] = [];
    for (const { collection, drops } of groups) {
        const current = new Map((project[collection] as Item[]).map((item) => [item.id, item]));
        for (const { start, dragged } of drops) {
            const { next, clashes } = mergeDrop(start, dragged, current.get(start.id), collection);
            if (next) {
                writes.push({ collection, next });
            }
            if (clashes.length > 0) {
                lost.push({ collection, entityId: start.id, clashes, mine: dragged });
            }
        }
    }
    const done = writes.length > 0 && mutate(label, (draft) => {
        for (const { collection, next } of writes) {
            const list = draft[collection] as Item[];
            const index = list.findIndex((item) => item.id === next.id);
            if (index >= 0) {
                list[index] = next;
            }
        }
    });
    if (lost.length > 0) {
        sink?.(lost);
    }
    return done;
}

/** `start`: the object when the gesture began; `dragged`: what the user let go of. One undo step. */
export function commitDrop(label: string, drops: { start: Element; dragged: Element }[], strokes: { start: Stroke; dragged: Stroke }[] = []): boolean {
    return commit(label, [{ collection: 'elements', drops }, { collection: 'drawings', drops: strokes }]);
}

/** The same for an image map that was moved or aligned. */
export function commitImageDrop(label: string, start: ImageOverlay, next: ImageOverlay): boolean {
    return commit(label, [{ collection: 'images', drops: [{ start, dragged: next }] }]);
}
