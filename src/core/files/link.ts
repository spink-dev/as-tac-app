import { deflateSync } from 'fflate';
import type { Project } from '../model/schema';
import { isJson, migrateProject } from '../model/migrations';
import { inflateCapped } from './zip';
import { expandCompact, packCompact } from './compact';

/**
 * Small plans travel inside a link (`#plan=…`, deflate + base64url) so a QR code can carry them.
 * The fragment never reaches a server. Image maps and logos can't fit and are left out.
 */
export const LINK_PREFIX = '#plan=';
/** Live invite links: `#join=CODE`. Only the code, and only in the fragment. */
export const JOIN_PREFIX = '#join=';
/** Larger QR codes get hard to scan from a phone screen. */
export const MAX_QR_PAYLOAD = 1800;
/** What every released version reads; messengers pass links of this length on. */
export const MAX_LINK_PAYLOAD = 8000;
const MAX_INFLATED = 2 * 1024 * 1024;

function toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]+$/.test(text)) {
        throw new Error('link-invalid');
    }
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

/** The plan without anything that needs binary assets or is device-local. */
export function linkablePlan(project: Project): Project {
    return {
        ...project,
        images: [],
        tracks: [],
        teams: project.teams.map((team) => {
            const copy = { ...team, displayMode: team.displayMode === 'logo' ? 'icon' as const : team.displayMode };
            delete copy.logoAsset;
            return copy;
        }),
        elements: project.elements.map((element) => {
            const copy = { ...element };
            delete copy.attachments;
            delete copy.anchorImageId;
            return copy;
        }),
        drawings: project.drawings.map((stroke) => {
            const copy = { ...stroke };
            delete copy.anchorImageId;
            return copy;
        }),
    };
}

const REFERENCES = new Set(['layerId', 'teamId', 'elementId', 'formationId']);
/** 5 decimals: at most 0.6 m off. */
const round = (value: number) => Math.round(value * 1e5) / 1e5;
const isPoint = (value: unknown): value is [number, number] => Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === 'number');

/**
 * The same plan, written shorter: ids inside the plan become running numbers (all references with
 * them), coordinates are rounded. The id of the plan itself stays. Every version reads the result.
 */
export function tidyPlan(project: Project): Project {
    const plan = linkablePlan(project);
    const ids = new Map<string, string>();
    const short = (id: string) => {
        const known = ids.get(id) ?? ids.size.toString(36);
        ids.set(id, known);
        return known;
    };
    // Objects first and in order, so their numbers follow from their place in the plan.
    for (const collection of ['layers', 'teams', 'phases', 'elements', 'drawings', 'log'] as const) {
        plan[collection].forEach((item) => short(item.id));
    }
    const walk = (value: unknown): unknown => {
        if (isPoint(value)) {
            return value.map(round);
        }
        if (Array.isArray(value)) {
            return value.map(walk);
        }
        if (!isJson(value)) {
            return value;
        }
        return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([key, v]) => {
            if (key === 'id' || REFERENCES.has(key)) {
                return [key, short(String(v))];
            }
            return [key, key === 'phaseIds' ? (v as string[]).map(short) : walk(v)];
        }));
    };
    const { id, event, settings, view, ...rest } = plan;
    return {
        ...walk(rest) as Omit<Project, 'id' | 'event' | 'settings' | 'view'>,
        id,
        settings,
        ...(event ? { event } : {}),
        ...(view ? { view: { center: [round(view.center[0]), round(view.center[1])], zoom: Math.round(view.zoom * 100) / 100, bearing: Math.round(view.bearing * 10) / 10 } } : {}),
    };
}

function payload(value: unknown): string {
    return toBase64Url(deflateSync(new TextEncoder().encode(JSON.stringify(value)), { level: 9 }));
}

export interface PlanLink {
    url: string;
    /** The receiver needs a version that knows the compact form (older ones ask for an update). */
    needsUpdate: boolean;
}

/**
 * The plan as a link for a QR code or for copying, or `null` when it is too large. The form every
 * version reads is preferred; the compact one is used only where that doesn't fit.
 */
export function planLink(project: Project, base: string, target: 'qr' | 'copy'): PlanLink | null {
    const max = target === 'qr' ? MAX_QR_PAYLOAD : MAX_LINK_PAYLOAD;
    const tidy = tidyPlan(project);
    const open = payload(tidy);
    if (open.length <= max) {
        return { url: `${base}${LINK_PREFIX}${open}`, needsUpdate: false };
    }
    const compact = payload(packCompact(tidy));
    return compact.length <= max ? { url: `${base}${LINK_PREFIX}${compact}`, needsUpdate: true } : null;
}

/**
 * Decode a `#plan=` fragment; inflation is capped (untrusted input). Throws 'link-invalid' (broken),
 * 'project-invalid', 'project-newer' (needs an update) or 'link-template' (other built-in event data).
 */
export async function decodePlanLink(hash: string): Promise<Project> {
    if (!hash.startsWith(LINK_PREFIX) || hash.length > LINK_PREFIX.length + MAX_LINK_PAYLOAD) {
        throw new Error('link-invalid');
    }
    let value: unknown;
    try {
        const bytes = await inflateCapped(fromBase64Url(hash.slice(LINK_PREFIX.length)), MAX_INFLATED);
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        throw new Error('link-invalid');
    }
    return migrateProject(isJson(value) && 'compact' in value ? expandCompact(value) : value);
}
