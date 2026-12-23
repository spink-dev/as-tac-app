import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, PackagePlus, QrCode } from 'lucide-react';
import { areaParcel, packArea, type PackedArea } from '../../core/areas/parcel';
import { hasArea } from '../../core/areas/store';
import { MAP_GROUPS, type AreaMeta, type MapGroup } from '../../core/areas/types';
import { packParts, packTerrainParcel, type Bundle } from '../../core/relay/bundle';
import { MAX_PAYLOAD } from '../../core/relay/fountain';
import { loadTerrain, usableTerrain } from '../../core/terrain/store';
import { MAX_TRANSFER, packTerrain, type TerrainHead } from '../../core/terrain/transfer';
import { formatBytes, useT, type StringKey } from '../../i18n';
import { Button, Switch } from '../../ui/components';
import { relayErrorText } from './errors';
import { gridSpacing } from './SendTerrain';

export const GROUP_NAME: Record<MapGroup, StringKey> = {
    roads: 'relay.gRoads', paths: 'relay.gPaths', buildings: 'relay.gBuildings', water: 'relay.gWater', ground: 'relay.gGround', other: 'relay.gOther',
};

export interface Choice {
    plan: boolean;
    groups: readonly MapGroup[];
    ground: boolean;
}

const PLAN_ONLY: Choice = { plan: true, groups: [], ground: false };
/** Heads and lengths around the parts. */
const ROOM = 4096;

interface Ground {
    bytes: Uint8Array;
    head: TerrainHead;
    /** Bytes it was allowed to take. */
    room: number;
}

export interface Parts {
    choice: Choice;
    setChoice: (choice: Choice) => void;
    area: AreaMeta | null;
    packed: PackedArea | null;
    /** Finest stored heights of this map, if any. */
    zoom: number | null;
    ready: boolean;
    ground: Ground | null;
    /** What the code carries; `null` while it is packed, or with nothing chosen. */
    bytes: Uint8Array | null;
    error: string | null;
}

/** Puts plan, map and ground together as chosen. The plan is signed once: choosing never changes it. */
export function useParts(bundle: Bundle | null): Parts {
    const [choice, setChoice] = useState<Choice>(PLAN_ONLY);
    const [area, setArea] = useState<AreaMeta | null>(null);
    const [packed, setPacked] = useState<PackedArea | null>(null);
    const [zoom, setZoom] = useState<number | null>(null);
    const [ready, setReady] = useState(false);
    const [result, setResult] = useState<{ choice: Choice; bundle: Bundle; bytes: Uint8Array | null; error: string | null } | null>(null);
    const [ground, setGround] = useState<Ground | null>(null);
    const kept = useRef<Ground | null>(null);
    const areaId = bundle?.project.areaId ?? null;

    useEffect(() => {
        let current = true;
        kept.current = null;
        setGround(null);
        setReady(false);
        void (async () => {
            const meta = areaId ? await hasArea(areaId) : undefined;
            const terrain = meta ? usableTerrain(await loadTerrain(meta.id), meta.bounds) : null;
            const map = meta ? await packArea(meta.id) : null;
            if (current) {
                setArea(meta ?? null);
                setZoom(terrain?.maxZoom ?? null);
                setPacked(map);
            }
        })().catch((error: unknown) => console.warn('relay: map', error)).finally(() => current && setReady(true));
        return () => {
            current = false;
        };
    }, [areaId]);

    useEffect(() => {
        if (!bundle) {
            return;
        }
        let current = true;
        const done = (bytes: Uint8Array | null, error: string | null = null) => current && setResult({ choice, bundle, bytes, error });
        void (async () => {
            const plan = choice.plan ? bundle.bytes : null;
            const map = packed && choice.groups.length > 0 ? await areaParcel(packed, choice.groups) : null;
            let terrain: Uint8Array | null = null;
            if (choice.ground && area) {
                const room = Math.min(MAX_TRANSFER, MAX_PAYLOAD - ROOM - (plan?.length ?? 0) - (map?.length ?? 0));
                const old = kept.current;
                // Packed before with less room it may be coarser than it has to be.
                if (!old || old.bytes.length > room || (old.room < room && old.head.grid.z < (zoom ?? 0))) {
                    const parcel = await packTerrain(area, room - ROOM);
                    kept.current = { bytes: packTerrainParcel(parcel), head: parcel.head, room };
                }
                terrain = kept.current!.bytes;
                if (current) {
                    setGround(kept.current);
                }
            }
            done(plan || map || terrain ? packParts({ plan, area: map, terrain }) : null);
        })().catch((error: unknown) => {
            console.warn('relay: parts', error);
            done(null, relayErrorText(error));
        });
        return () => {
            current = false;
        };
    }, [bundle, choice, packed, area, zoom]);

    const fresh = result && result.choice === choice && result.bundle === bundle ? result : null;
    return { choice, setChoice, area, packed, zoom, ready, ground, bytes: fresh?.bytes ?? null, error: fresh?.error ?? null };
}

/** «Was mitgeht»: the plan, single layers of the map, the heights. */
export function PartsPicker({ parts, planSize }: { parts: Parts; planSize: number }) {
    const t = useT();
    const [open, setOpen] = useState(false);
    const { choice, setChoice, area, packed, zoom, ready, ground, bytes } = parts;
    const all = packed?.groups.map((group) => group.group) ?? [];
    const sizeOf = (groups: readonly MapGroup[]) => packed?.groups.reduce((sum, item) => sum + (groups.includes(item.group) ? item.block.length : 0), 0) ?? 0;
    const everything = choice.plan && choice.groups.length === all.length && (choice.ground || zoom === null);
    const chosen = [
        choice.plan ? t('relay.partPlan') : '',
        choice.groups.length === 0 ? '' : choice.groups.length === all.length ? t('relay.partMap') : t('relay.partMapSome', { n: choice.groups.length, all: all.length }),
        choice.ground ? t('relay.partGround') : '',
    ].filter(Boolean).join(', ');
    const toggle = (group: MapGroup, on: boolean) => setChoice({ ...choice, groups: MAP_GROUPS.filter((item) => (item === group ? on : choice.groups.includes(item))) });
    const coarser = choice.ground && ground && zoom !== null && ground.head.grid.z < zoom;
    return (
        <details className="relay-more relay-parts" data-testid="relay-parts" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
            <summary><PackagePlus size={18} aria-hidden /> <span>{t('relay.parts')}: <span className="muted num" data-testid="relay-parts-sum">{chosen || t('relay.partsNone')}{bytes ? ` · ${formatBytes(bytes.length)}` : ''}</span></span>{open ? null : <span className="relay-parts__edit">{t('relay.partsChange')}</span>}</summary>
            <div className="stack">
                <p className="field__hint">{t('relay.partsHint')}</p>
                <Switch checked={choice.plan} onChange={(plan) => setChoice({ ...choice, plan })}>{t('relay.partPlan')} <span className="muted num">{formatBytes(planSize)}</span></Switch>
                {packed ? (
                    <>
                        <Switch checked={choice.groups.length > 0} onChange={(on) => setChoice({ ...choice, groups: on ? all : [] })}>{t('relay.partMap')} <span className="muted num">{formatBytes(sizeOf(all))}</span></Switch>
                        {choice.groups.length > 0 ? (
                            <div className="relay-groups" role="group" aria-label={t('relay.partMap')}>
                                {all.map((group) => <Switch key={group} checked={choice.groups.includes(group)} onChange={(on) => toggle(group, on)}>{t(GROUP_NAME[group])} <span className="muted num">{formatBytes(sizeOf([group]))}</span></Switch>)}
                            </div>
                        ) : null}
                        {area?.partial ? <p className="field__hint">{t('relay.mapOnlyParts')}</p> : null}
                    </>
                ) : <p className="field__hint">{t(ready ? 'relay.noMapHere' : 'relay.partsLooking')}</p>}
                {zoom !== null ? (
                    <Switch checked={choice.ground} onChange={(on) => setChoice({ ...choice, ground: on })}>{t('relay.partGround')} {ground && choice.ground ? <span className="muted num">{t('relay.groundEvery', { m: gridSpacing(ground.head), size: formatBytes(ground.bytes.length) })}</span> : null}</Switch>
                ) : packed ? <p className="field__hint">{t('relay.noGroundHere')}</p> : null}
                {coarser ? <p className="notice notice--warn" data-testid="relay-coarser"><AlertTriangle size={18} /> <span>{t('relay.groundCoarser', { m: gridSpacing(ground.head) })}</span></p> : null}
                {packed ? <Button block onClick={() => setChoice(everything ? PLAN_ONLY : { plan: true, groups: all, ground: zoom !== null })} data-testid="relay-parts-all">{t(everything ? 'relay.partsPlanOnly' : 'relay.partsAll')}</Button> : null}
                {/* Folded, the whole code fits the screen again. */}
                <Button block variant="primary" disabled={!bytes} onClick={() => setOpen(false)} data-testid="relay-parts-done"><QrCode size={18} /> {t('relay.partsShow')}</Button>
            </div>
        </details>
    );
}
