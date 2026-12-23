import { deflateSync } from 'fflate';
import { z } from 'zod';
import { inflateCapped } from '../files/zip';
import { migrateProject } from '../model/migrations';
import type { Project } from '../model/schema';
import { openAreaParcel, sameSection, type AreaParcel } from '../areas/parcel';
import { TerrainHeadSchema, type TerrainParcel } from '../terrain/transfer';
import { MAX_PAYLOAD } from './fountain';
import { packEnvelope, readEnvelope, sealPlan, sealRoster, verifyPlan, verifyRoster, type PackParts, type RosterBlock, type Seal } from './envelope';
import { fromBase64, PUBLIC_KEY_BYTES, toBase64, type SigningKey } from './keys';

/** A plan inflates to well under this; anything larger is refused before it is parsed. */
const MAX_BODY = 8 * 1024 * 1024;
export const MAX_ADMINS = 12;
/** Largest plan passed on: at 10 codes per second about a minute without losses. */
export const MAX_PLAN = 256 * 1024;

const planId = z.string().min(1).max(80);
const name = z.string().max(40);
const signerId = z.string().regex(/^[0-9a-f]{16}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const publicKey = z.string().max(100).transform((text, ctx) => {
    try {
        const bytes = fromBase64(text);
        if (bytes.length === PUBLIC_KEY_BYTES && bytes[0] === 4) {
            return bytes;
        }
    } catch {
        // Not base64: reported below.
    }
    ctx.addIssue({ code: 'custom', message: 'key' });
    return z.NEVER;
});

/** Where the sender stood in the live plan: server position and number of changes not yet sent. */
const LiveSchema = z.object({ r: z.string().min(1).max(80), seq: z.number().int().nonnegative(), q: z.number().int().nonnegative() });
export type LivePosition = z.infer<typeof LiveSchema>;

const BodySchema = z.object({
    /** Plan id for passing on: the same on every phone (local plan ids differ after a live join). */
    p: planId,
    v: revision,
    t: z.iso.datetime(),
    by: name,
    live: LiveSchema.optional(),
    /** Newest revision of every signer that is already contained in this one. */
    seen: z.record(signerId, revision).refine((seen) => Object.keys(seen).length <= 32),
    plan: z.unknown(),
});

const RosterSchema = z.object({
    p: planId,
    r: z.string().min(1).max(80).optional(),
    e: z.number().int().positive(),
    n: z.string().max(120),
    o: name,
    a: z.array(z.object({ k: publicKey, n: name })).max(MAX_ADMINS),
});

const KeySchema = z.object({ k: publicKey, n: name });

export interface Roster {
    planId: string;
    remoteId?: string;
    /** Rises with every change of the list; the highest one counts. */
    epoch: number;
    planName: string;
    owner: string;
    admins: { key: Uint8Array; name: string }[];
    block: RosterBlock;
}

export interface Bundle {
    kind: 'plan';
    planId: string;
    /** Milliseconds at signing, but always above every revision the signer knew: only ever compared. */
    revision: number;
    signedAt: string;
    by: string;
    live?: LivePosition;
    seen: Record<string, number>;
    project: Project;
    /** `null`: nobody vouches for it. */
    seal: Seal | null;
    /** Short id of the signing key. */
    signer: string | null;
    roster: Roster | null;
    /** The exact bytes received or sent; passed on unchanged. */
    bytes: Uint8Array;
}

export type Received =
    | Bundle
    | { kind: 'key'; key: Uint8Array; name: string }
    | { kind: 'roster'; root: Uint8Array; roster: Roster }
    | ({ kind: 'terrain' } & TerrainParcel)
    | ({ kind: 'pack' } & Pack);

/** A plan with its map and ground, or any part of that. `plan.bytes` is the plan alone, as signed. */
export interface Pack {
    plan: Bundle | null;
    area: AreaParcel | null;
    terrain: TerrainParcel | null;
}

const encoder = new TextEncoder();

function parseJson(bytes: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        throw new Error('relay-format');
    }
}

function check<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
        throw new Error('relay-format');
    }
    return parsed.data;
}

export async function signerIdOf(key: Uint8Array): Promise<string> {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', key as Uint8Array<ArrayBuffer>));
    return Array.from(hash.subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A roster is only ever used after its signature matched the owner's key. */
export async function openRoster(root: Uint8Array, block: RosterBlock): Promise<Roster> {
    if (!(await verifyRoster(root, block))) {
        throw new Error('relay-signature');
    }
    const value = check(RosterSchema, parseJson(block.json));
    return { planId: value.p, remoteId: value.r, epoch: value.e, planName: value.n, owner: value.o, admins: value.a.map((admin) => ({ key: admin.k, name: admin.n })), block };
}

export async function makeRoster(input: Omit<Roster, 'block'>, key: SigningKey): Promise<Roster> {
    const json = encoder.encode(JSON.stringify({
        p: input.planId, r: input.remoteId, e: input.epoch, n: input.planName.slice(0, 120), o: input.owner,
        a: input.admins.map((admin) => ({ k: toBase64(admin.key), n: admin.name })),
    }));
    return { ...input, block: await sealRoster(json, key) };
}

export function packKey(key: Uint8Array, owner: string): Uint8Array {
    return packEnvelope({ kind: 'key', json: encoder.encode(JSON.stringify({ k: toBase64(key), n: owner })) });
}

export function packRoster(root: Uint8Array, roster: Roster): Uint8Array {
    return packEnvelope({ kind: 'roster', root, roster: roster.block });
}

export function packTerrainParcel({ head, data }: TerrainParcel): Uint8Array {
    return packEnvelope({ kind: 'terrain', json: encoder.encode(JSON.stringify(head)), data });
}

/** One part alone keeps its own form, which older versions of the app read too. */
export function packParts(parts: PackParts): Uint8Array {
    if (!parts.area && (!parts.plan || !parts.terrain)) {
        const only = parts.plan ?? parts.terrain;
        if (!only) {
            throw new Error('relay-format');
        }
        return only;
    }
    return packEnvelope({ kind: 'pack', ...parts });
}

async function openPack(parts: PackParts): Promise<Pack> {
    if ((parts.plan && readEnvelope(parts.plan).kind !== 'plan') || (parts.terrain && readEnvelope(parts.terrain).kind !== 'terrain')) {
        throw new Error('relay-format');
    }
    const plan = parts.plan ? await openReceived(parts.plan) : null;
    const terrain = parts.terrain ? await openReceived(parts.terrain) : null;
    const area = parts.area ? await openAreaParcel(parts.area) : null;
    if ((plan && plan.kind !== 'plan') || (terrain && terrain.kind !== 'terrain')) {
        throw new Error('relay-format');
    }
    // The parts have to belong together: nobody gets a map or ground under a plan it was not made for.
    const id = plan ? plan.project.areaId : area?.head.id ?? terrain?.head.area;
    if ((area && area.head.id !== id) || (terrain && terrain.head.area !== id) || (area && terrain && !sameSection(area.head.bounds, terrain.head.bounds))) {
        throw new Error('relay-format');
    }
    return { plan, area, terrain };
}

export interface BundleInput {
    planId: string;
    revision: number;
    signedAt: string;
    by: string;
    live?: LivePosition;
    seen: Record<string, number>;
    /** As returned by `sendable`. */
    project: Project;
    signing: { key: SigningKey; root: Uint8Array; roster: Roster | null } | null;
}

export async function packBundle(input: BundleInput): Promise<Bundle> {
    const body = deflateSync(encoder.encode(JSON.stringify({
        p: input.planId, v: input.revision, t: input.signedAt, by: input.by, live: input.live, seen: input.seen, plan: input.project,
    })), { level: 9 });
    const seal = input.signing ? await sealPlan(body, input.signing.key, input.signing.root, input.signing.roster?.block ?? null) : null;
    return {
        kind: 'plan', planId: input.planId, revision: input.revision, signedAt: input.signedAt, by: input.by, live: input.live, seen: input.seen,
        project: input.project, seal, signer: seal ? await signerIdOf(seal.signer) : null, roster: input.signing?.roster ?? null,
        bytes: packEnvelope({ kind: 'plan', seal, body }),
    };
}

/** The same signed plan with a newer list of admins attached; plan and signature stay byte for byte. */
export function withRoster(bundle: Bundle, roster: Roster): Bundle {
    const envelope = readEnvelope(bundle.bytes);
    if (envelope.kind !== 'plan' || !envelope.seal) {
        return bundle;
    }
    const seal = { ...envelope.seal, roster: roster.block };
    return { ...bundle, seal, roster, bytes: packEnvelope({ ...envelope, seal }) };
}

/**
 * Everything scanned or read from a file comes through here. Order: size, form, signature over the
 * exact bytes, capped inflation, validation. Throws `relay-…` or `project-…` codes, never raw errors.
 * A valid signature only says who signed; whether that key counts for a plan is decided in `decide`.
 */
export async function openReceived(bytes: Uint8Array): Promise<Received> {
    if (bytes.length > MAX_PAYLOAD) {
        throw new Error('relay-too-large');
    }
    const envelope = readEnvelope(bytes);
    if (envelope.kind === 'key') {
        const value = check(KeySchema, parseJson(envelope.json));
        return { kind: 'key', key: value.k, name: value.n };
    }
    if (envelope.kind === 'roster') {
        return { kind: 'roster', root: envelope.root, roster: await openRoster(envelope.root, envelope.roster) };
    }
    if (envelope.kind === 'terrain') {
        return { kind: 'terrain', head: check(TerrainHeadSchema, parseJson(envelope.json)), data: envelope.data };
    }
    if (envelope.kind === 'pack') {
        return { kind: 'pack', ...await openPack(envelope) };
    }
    if (bytes.length > MAX_PLAN) {
        throw new Error('relay-too-large');
    }
    const { seal, body } = envelope;
    if (seal && !(await verifyPlan(seal, body))) {
        throw new Error('relay-signature');
    }
    let json: Uint8Array;
    try {
        json = await inflateCapped(body, MAX_BODY);
    } catch (error) {
        throw new Error((error as Error)?.message === 'archive-too-large' ? 'relay-too-large' : 'relay-format');
    }
    const value = check(BodySchema, parseJson(json));
    const roster = seal?.roster ? await openRoster(seal.root, seal.roster) : null;
    if (roster && roster.planId !== value.p) {
        throw new Error('relay-signature');
    }
    const project = migrateProject(value.plan);
    return {
        kind: 'plan', planId: value.p, revision: value.v, signedAt: value.t, by: value.by, live: value.live, seen: value.seen,
        project: { ...project, tracks: [] }, seal, signer: seal ? await signerIdOf(seal.signer) : null, roster, bytes,
    };
}
