import { PUBLIC_KEY_BYTES, sign, SIGNATURE_BYTES, verify, type SigningKey } from './keys';

/**
 * The outer form of everything passed from phone to phone (by code or as a file).
 *
 *   'ASTR' · version · kind · content
 *   plan    flags · [root key 65 · signer key 65 · signature 64 · roster] · length (4) · body
 *   key     JSON { k, n }                     an admin's public key, shown to the owner
 *   roster  root key 65 · roster              the owner's answer: who may sign this plan
 *   terrain length (2) · JSON · packed heights public ground data, unsigned (`core/terrain/transfer.ts`)
 *   pack    flags · length (4) · part, up to three: a whole plan envelope, a map
 *           (`core/areas/parcel.ts`), a whole terrain envelope; the plan's signature covers the plan only
 *
 * roster = length (2) · JSON · root's signature (64), or just length 0. Signatures cover the exact
 * bytes, preceded by a text that names their purpose, so one kind can never pass for another.
 */
const MAGIC = [0x41, 0x53, 0x54, 0x52];
const VERSION = 1;
const KIND = { plan: 1, key: 2, roster: 3, terrain: 4, pack: 5 } as const;
const SIGNED = 1;
const MAX_ROSTER = 4096;
const encoder = new TextEncoder();

export interface RosterBlock {
    json: Uint8Array;
    signature: Uint8Array;
}

export interface Seal {
    root: Uint8Array;
    signer: Uint8Array;
    signature: Uint8Array;
    roster: RosterBlock | null;
}

export type Envelope =
    | { kind: 'plan'; seal: Seal | null; body: Uint8Array }
    | { kind: 'key'; json: Uint8Array }
    | { kind: 'roster'; root: Uint8Array; roster: RosterBlock }
    | { kind: 'terrain'; json: Uint8Array; data: Uint8Array }
    | ({ kind: 'pack' } & PackParts);

/** Parts travelling together, each in its own complete form. */
export interface PackParts {
    plan: Uint8Array | null;
    area: Uint8Array | null;
    terrain: Uint8Array | null;
}
const PARTS = ['plan', 'area', 'terrain'] as const;

function join(...parts: (Uint8Array | number[])[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

const u16 = (n: number) => [(n >>> 8) & 255, n & 255];
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

function planMessage(root: Uint8Array, signer: Uint8Array, body: Uint8Array): Uint8Array {
    return join(encoder.encode('as-tac/relay/plan/1\n'), root, signer, body);
}

function rosterMessage(root: Uint8Array, json: Uint8Array): Uint8Array {
    return join(encoder.encode('as-tac/relay/roster/1\n'), root, json);
}

function rosterBytes(roster: RosterBlock | null): Uint8Array {
    return roster ? join(u16(roster.json.length), roster.json, roster.signature) : new Uint8Array(2);
}

export function packEnvelope(envelope: Envelope): Uint8Array {
    const head = [...MAGIC, VERSION, KIND[envelope.kind]];
    switch (envelope.kind) {
        case 'plan': {
            const { seal, body } = envelope;
            return seal
                ? join(head, [SIGNED], seal.root, seal.signer, seal.signature, rosterBytes(seal.roster), u32(body.length), body)
                : join(head, [0], u32(body.length), body);
        }
        case 'key':
            return join(head, envelope.json);
        case 'roster':
            return join(head, envelope.root, rosterBytes(envelope.roster));
        case 'terrain':
            return join(head, u16(envelope.json.length), envelope.json, envelope.data);
        case 'pack': {
            const parts = PARTS.map((name) => envelope[name]);
            return join(head, [parts.reduce((flags, part, i) => flags | (part ? 1 << i : 0), 0)], ...parts.flatMap((part) => (part ? [u32(part.length), part] : [])));
        }
    }
}

export function isEnvelope(bytes: Uint8Array): boolean {
    return bytes.length > 6 && MAGIC.every((byte, i) => bytes[i] === byte);
}

/** Cuts an untrusted envelope into its parts; nothing is verified here. */
export function readEnvelope(bytes: Uint8Array): Envelope {
    if (!isEnvelope(bytes)) {
        throw new Error('relay-format');
    }
    if (bytes[4] !== VERSION) {
        throw new Error(bytes[4] > VERSION ? 'relay-newer' : 'relay-format');
    }
    let at = 6;
    const take = (n: number): Uint8Array => {
        if (n < 0 || at + n > bytes.length) {
            throw new Error('relay-format');
        }
        at += n;
        return bytes.slice(at - n, at);
    };
    const takeLong = (): Uint8Array => {
        const [a, b, c, d] = take(4);
        return take(a * 2 ** 24 + b * 65536 + c * 256 + d);
    };
    const takeRoster = (): RosterBlock | null => {
        const [high, low] = take(2);
        const length = high * 256 + low;
        if (length > MAX_ROSTER) {
            throw new Error('relay-format');
        }
        return length === 0 ? null : { json: take(length), signature: take(SIGNATURE_BYTES) };
    };
    const end = <T,>(value: T): T => {
        if (at !== bytes.length) {
            throw new Error('relay-format');
        }
        return value;
    };
    switch (bytes[5]) {
        case KIND.plan: {
            const [flags] = take(1);
            if (flags > SIGNED) {
                throw new Error('relay-format');
            }
            const seal = flags === SIGNED ? { root: take(PUBLIC_KEY_BYTES), signer: take(PUBLIC_KEY_BYTES), signature: take(SIGNATURE_BYTES), roster: takeRoster() } : null;
            return end({ kind: 'plan', seal, body: takeLong() });
        }
        case KIND.key: {
            if (bytes.length > MAX_ROSTER) {
                throw new Error('relay-format');
            }
            return end({ kind: 'key', json: take(bytes.length - at) });
        }
        case KIND.roster: {
            const root = take(PUBLIC_KEY_BYTES);
            const roster = takeRoster();
            if (!roster) {
                throw new Error('relay-format');
            }
            return end({ kind: 'roster', root, roster });
        }
        case KIND.terrain: {
            const [high, low] = take(2);
            return end({ kind: 'terrain', json: take(high * 256 + low), data: take(bytes.length - at) });
        }
        case KIND.pack: {
            const [flags] = take(1);
            if (flags === 0 || flags > 7) {
                throw new Error(flags > 7 ? 'relay-newer' : 'relay-format');
            }
            const [plan, area, terrain] = PARTS.map((_, i) => (flags & (1 << i) ? takeLong() : null));
            return end({ kind: 'pack', plan, area, terrain });
        }
        default:
            throw new Error('relay-newer');
    }
}

export async function sealPlan(body: Uint8Array, key: SigningKey, root: Uint8Array, roster: RosterBlock | null): Promise<Seal> {
    return { root, signer: key.publicKey, signature: await sign(key, planMessage(root, key.publicKey, body)), roster };
}

export function verifyPlan(seal: Seal, body: Uint8Array): Promise<boolean> {
    return verify(seal.signer, seal.signature, planMessage(seal.root, seal.signer, body));
}

export async function sealRoster(json: Uint8Array, key: SigningKey): Promise<RosterBlock> {
    return { json, signature: await sign(key, rosterMessage(key.publicKey, json)) };
}

export function verifyRoster(root: Uint8Array, roster: RosterBlock): Promise<boolean> {
    return verify(root, roster.signature, rosterMessage(root, roster.json));
}
