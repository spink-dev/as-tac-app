import { create } from 'zustand';
import type { LngLat } from '../../core/model/schema';

/**
 * Field data of this device only: timers and remembered places. Lives in localStorage under its own
 * key, never in a plan, a file or a live session.
 */
export type SpotKind = 'car' | 'camp' | 'item';
export type TimerId = 'game' | 'respawn';

export interface Spot {
    id: string;
    kind: SpotKind;
    p: LngLat;
    accuracy: number;
    at: number;
}

export interface FieldData {
    /** End timestamps, so a reload or a locked phone does not lose time. */
    timers: Record<TimerId, number | null>;
    minutes: Record<TimerId, number>;
    spots: Spot[];
}

export const FIELD_KEY = 'as-tac.field';
export const MAX_SPOTS = 20;
export const TIMER_LIMITS: Record<TimerId, { step: number; max: number }> = { game: { step: 5, max: 1440 }, respawn: { step: 1, max: 120 } };
/** A timer that ended this long ago is forgotten on the next start. */
const FORGET_MS = 6 * 3600 * 1000;

/** Stored data as far as it is usable; anything malformed is left out. Pure. */
export function readFieldData(input: unknown, now: number): FieldData {
    const raw = (input && typeof input === 'object' ? input : {}) as { timers?: Record<string, unknown>; minutes?: Record<string, unknown>; spots?: unknown };
    const end = (id: TimerId) => {
        const value = raw.timers?.[id];
        return typeof value === 'number' && Number.isFinite(value) && value > now - FORGET_MS && value <= now + TIMER_LIMITS[id].max * 60000 ? value : null;
    };
    const minutes = (id: TimerId, fallback: number) => {
        const value = raw.minutes?.[id];
        return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= TIMER_LIMITS[id].max ? value : fallback;
    };
    const spots = (Array.isArray(raw.spots) ? raw.spots : []).filter((spot): spot is Spot => {
        const s = spot as Partial<Spot> | null;
        return Boolean(s) && typeof s!.id === 'string' && (s!.kind === 'car' || s!.kind === 'camp' || s!.kind === 'item')
            && Array.isArray(s!.p) && s!.p.length === 2 && s!.p.every((n) => Number.isFinite(n)) && Math.abs(s!.p[0]) <= 180 && Math.abs(s!.p[1]) <= 90
            && Number.isFinite(s!.accuracy) && Number.isFinite(s!.at);
    });
    return { timers: { game: end('game'), respawn: end('respawn') }, minutes: { game: minutes('game', 60), respawn: minutes('respawn', 5) }, spots: spots.slice(-MAX_SPOTS) };
}

function load(): FieldData {
    try {
        return readFieldData(JSON.parse(localStorage.getItem(FIELD_KEY) ?? 'null'), Date.now());
    } catch {
        return readFieldData(null, Date.now());
    }
}

export const useFieldData = create<FieldData>(() => load());

/** Returns false when the browser refused to store it (it then lasts for this session only). */
function patch(next: Partial<FieldData>): boolean {
    useFieldData.setState(next);
    try {
        const { timers, minutes, spots } = useFieldData.getState();
        localStorage.setItem(FIELD_KEY, JSON.stringify({ v: 1, timers, minutes, spots }));
        return true;
    } catch {
        return false;
    }
}

export function setTimer(id: TimerId, end: number | null): boolean {
    return patch({ timers: { ...useFieldData.getState().timers, [id]: end } });
}

export function stepMinutes(id: TimerId, direction: 1 | -1) {
    const { step, max } = TIMER_LIMITS[id];
    const { minutes } = useFieldData.getState();
    patch({ minutes: { ...minutes, [id]: Math.max(step, Math.min(max, minutes[id] + direction * step)) } });
}

export function addSpot(spot: Spot): boolean {
    return patch({ spots: [...useFieldData.getState().spots, spot] });
}

export function setSpots(spots: Spot[]): boolean {
    return patch({ spots });
}
