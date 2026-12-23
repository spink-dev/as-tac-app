import { db } from '../storage/db';
import { usePrefs } from '../store/prefs';

/**
 * Signing keys: ECDSA P-256 with SHA-256. Ed25519 would be smaller to implement, but Web Crypto has
 * it only since Safari 17 and Chrome 137, and browsers built on older Chromium versions lack it;
 * P-256 is in every browser this app runs in. Keys and signatures are 65 and 64 bytes.
 *
 * The private key is created on this device as non-extractable and stored as a CryptoKey object in
 * IndexedDB: no code, this app's included, can read it out, export it or sync it.
 */
export const PUBLIC_KEY_BYTES = 65;
export const SIGNATURE_BYTES = 64;
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;
const KEY = 'relay:key';

export interface SigningKey {
    privateKey: CryptoKey;
    publicKey: Uint8Array;
}

function usable(value: unknown): value is SigningKey {
    const key = value as SigningKey | undefined;
    return key?.privateKey?.type === 'private' && key.publicKey instanceof Uint8Array && key.publicKey.length === PUBLIC_KEY_BYTES;
}

/** This device's key, or `null` when it never signed anything. */
export async function existingKey(): Promise<SigningKey | null> {
    const row = await db.kv.get(KEY);
    return usable(row?.value) ? row.value : null;
}

/** This device's key, created on first use. */
export async function deviceKey(): Promise<SigningKey> {
    const found = await existingKey();
    if (found) {
        return found;
    }
    const pair = await crypto.subtle.generateKey(ALGORITHM, false, ['sign', 'verify']);
    const created: SigningKey = { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
    // Another window may have created one meanwhile: the first one stays.
    return db.transaction('rw', db.kv, async () => {
        const row = await db.kv.get(KEY);
        if (usable(row?.value)) {
            return row.value;
        }
        await db.kv.put({ key: KEY, value: created });
        return created;
    });
}

export async function sign(key: SigningKey, message: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.sign(SIGN, key.privateKey, message as Uint8Array<ArrayBuffer>));
}

export async function verify(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
    try {
        const key = await crypto.subtle.importKey('raw', publicKey as Uint8Array<ArrayBuffer>, ALGORITHM, false, ['verify']);
        return await crypto.subtle.verify(SIGN, key, signature as Uint8Array<ArrayBuffer>, message as Uint8Array<ArrayBuffer>);
    } catch {
        // Not a point on the curve, wrong length: as invalid as a wrong signature.
        return false;
    }
}

/** Short form people can compare by eye: 16 hex digits in groups of four. */
export async function fingerprint(publicKey: Uint8Array): Promise<string> {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', publicKey as Uint8Array<ArrayBuffer>));
    return Array.from(hash.subarray(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase().replace(/(.{4})(?=.)/g, '$1 ');
}

export function sameBytes(a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean {
    return Boolean(a && b) && a!.length === b!.length && a!.every((byte, i) => byte === b![i]);
}

export function toBase64(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes));
}

export function fromBase64(text: string): Uint8Array {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** The name shown to receivers (the live display name; may be empty). */
export function ownName(): string {
    return usePrefs.getState().displayName.trim().slice(0, 40);
}
