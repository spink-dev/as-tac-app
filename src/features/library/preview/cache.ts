import Dexie, { type Table } from 'dexie';
import { db } from '../../../core/storage/db';
import { getAsset, isRenderableImage } from '../../../core/storage/assets';
import { FORMAT_VERSION } from '../../../core/model/schema';
import { bundledArea } from '../../../core/areas/catalog';
import type { AreaMeta } from '../../../core/areas/types';
import { makePlanSketch, PLAN_SKETCH_VERSION, type PlanSketch } from './plan';
import { makeSketch, SKETCH_VERSION, type Detail, type Sketch } from './sketch';

/**
 * Preview data in a small database of its own: it can be thrown away at any time and is never part
 * of a plan, an export or a backup. Everything in it is rebuilt from the stored plans and areas.
 */
class PreviewDatabase extends Dexie {
    areas!: Table<{ key: string; sketch: Sketch }, string>;
    plans!: Table<{ id: string; stamp: string; sketch: PlanSketch }, string>;
    pictures!: Table<{ hash: string; blob: Blob }, string>;

    constructor() {
        super('as-tac-previews');
        this.version(1).stores({ areas: 'key', plans: 'id', pictures: 'hash' });
    }
}

const store = new PreviewDatabase();

/** The cache only saves time: when it fails (private window, full disk), previews are drawn from the source. */
async function cached<T>(work: () => PromiseLike<T>): Promise<T | undefined> {
    try {
        return await work();
    } catch {
        return undefined;
    }
}

const fields = import.meta.glob<{ default: unknown }>('./fields/*.json');

/** The shipped preview of a catalogue field; no network, no installed area needed. */
async function fieldSketch(id: string): Promise<Sketch | null> {
    const load = fields[`./fields/${id}.json`];
    if (!load) {
        return null;
    }
    const sketch = (await load().catch(() => null))?.default as Sketch | undefined;
    return sketch?.v === SKETCH_VERSION ? sketch : null;
}

let chain: Promise<unknown> = Promise.resolve();

/** One piece of work at a time, with a pause for input in between: twenty cards must not freeze the page. */
function queued<T>(work: () => Promise<T>): Promise<T> {
    const run = chain.then(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).then(work);
    chain = run.catch(() => undefined);
    return run;
}

const memory = new Map<string, Promise<Sketch | null>>();

/**
 * The base map of a preview. Cards of catalogue fields use the shipped sketch; own areas and the
 * large preview are reduced once from the installed area and kept.
 */
export function areaSketch(id: string, installed: AreaMeta | undefined, detail: Detail): Promise<Sketch | null> {
    if (detail === 'thumb' && bundledArea(id)) {
        return remember(`${id}|field`, () => fieldSketch(id));
    }
    if (!installed) {
        return bundledArea(id) ? remember(`${id}|field`, () => fieldSketch(id)) : Promise.resolve(null);
    }
    const key = `${id}|${detail}`;
    return remember(`${key}|${installed.sha256}`, () => queued(async () => {
        const known = await cached(() => store.areas.get(key));
        if (known && known.sketch.v === SKETCH_VERSION && known.sketch.sha === installed.sha256) {
            return known.sketch;
        }
        const row = await db.areas.get(id);
        if (!row) {
            return null;
        }
        const sketch = makeSketch(row.data, row.meta.bounds, row.meta.sha256, detail);
        await cached(() => store.areas.put({ key, sketch }));
        return sketch;
    }));
}

function remember(key: string, load: () => Promise<Sketch | null>): Promise<Sketch | null> {
    const known = memory.get(key);
    if (known) {
        return known;
    }
    const loading = load().catch((error: unknown) => {
        console.warn('area preview failed', error);
        memory.delete(key);
        return null;
    });
    memory.set(key, loading);
    return loading;
}

/**
 * What the plan adds to the map. Read from the stored record as it is (opening would migrate and
 * write it); a plan of another format shows its base map only.
 */
export function planSketch(id: string, updatedAt: string): Promise<PlanSketch | null> {
    return queued(async () => {
        const known = await cached(() => store.plans.get(id));
        if (known && known.stamp === updatedAt && known.sketch.v === PLAN_SKETCH_VERSION) {
            return known.sketch;
        }
        const project = (await db.projects.get(id))?.data;
        if (!project || project.formatVersion !== FORMAT_VERSION) {
            return null;
        }
        const sketch = makePlanSketch(project);
        await cached(() => store.plans.put({ id, stamp: project.updatedAt, sketch }));
        return sketch;
    }).catch((error: unknown) => {
        console.warn('plan preview failed', error);
        return null;
    });
}

const PICTURE_EDGE = 900;
const pictures = new Map<string, Promise<ImageBitmap | null>>();

/** A small copy of an image map (the original can be 4096 px and several megabytes). */
export function planPicture(hash: string): Promise<ImageBitmap | null> {
    const known = pictures.get(hash);
    if (known) {
        return known;
    }
    const loading = queued(async () => {
        const small = await cached(() => store.pictures.get(hash));
        if (small) {
            return createImageBitmap(small.blob);
        }
        const row = await getAsset(hash);
        if (!row || !isRenderableImage(row)) {
            // Missing now (still loading from a live partner): asked again next time.
            pictures.delete(hash);
            return null;
        }
        const full = await createImageBitmap(row.blob);
        const scale = Math.min(1, PICTURE_EDGE / Math.max(full.width, full.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(full.width * scale));
        canvas.height = Math.max(1, Math.round(full.height * scale));
        canvas.getContext('2d')?.drawImage(full, 0, 0, canvas.width, canvas.height);
        full.close();
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.8));
        if (blob) {
            await cached(() => store.pictures.put({ hash, blob }));
        }
        return createImageBitmap(canvas);
    }).catch(() => {
        pictures.delete(hash);
        return null;
    });
    pictures.set(hash, loading);
    return loading;
}

/** Forget previews of plans and areas that are gone (a deleted plan leaves no picture behind). */
export async function prunePreviews(planIds: ReadonlySet<string>, areaIds: ReadonlySet<string>): Promise<void> {
    await cached(async () => {
        const plans = await store.plans.toArray();
        const gone = plans.filter((row) => !planIds.has(row.id)).map((row) => row.id);
        await store.plans.bulkDelete(gone);
        const used = new Set(plans.filter((row) => planIds.has(row.id)).flatMap((row) => row.sketch.images.map((image) => image.hash)));
        // Pictures are only judged while every plan has a sketch, so none is dropped too early.
        if (plans.length - gone.length === planIds.size) {
            await store.pictures.filter((row) => !used.has(row.hash)).delete();
        }
        await store.areas.filter((row) => !areaIds.has(row.key.slice(0, row.key.lastIndexOf('|')))).delete();
    });
}
