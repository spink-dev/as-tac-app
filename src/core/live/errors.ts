/**
 * What a failed request means for the changes waiting on this device. Decided by HTTP status and
 * SQLSTATE only: message texts change and differ per server.
 */
export type FailureKind =
    /** No answer, dropped, timed out, server hiccup: retry soon. */
    | 'network'
    /** Free quota used up (402), database read-only (25006) or full (53100, AT003), plan too large (AT002): keep, retry rarely. */
    | 'quota'
    | 'planFull'
    /** The project is paused (540): keep, retry rarely. */
    | 'paused'
    /** Too many requests (429, AT004): keep, slow down. */
    | 'busy'
    | 'unauthenticated'
    | 'forbidden'
    /** This change can never be accepted (constraint, invalid, too large). */
    | 'permanent';

/** Failures where the server works as intended but takes nothing at the moment. */
export type Trouble = 'quota' | 'planFull' | 'paused' | 'busy' | 'unauthenticated';

const HELD: Partial<Record<FailureKind, { first: number; max: number }>> = {
    quota: { first: 5 * 60_000, max: 60 * 60_000 },
    planFull: { first: 5 * 60_000, max: 60 * 60_000 },
    paused: { first: 5 * 60_000, max: 60 * 60_000 },
    busy: { first: 30_000, max: 10 * 60_000 },
    unauthenticated: { first: 30_000, max: 10 * 60_000 },
};

export function troubleOf(kind: FailureKind): Trouble | null {
    return kind in HELD ? kind as Trouble : null;
}

/** Wait before the next try of a held queue; doubles per failure in a row. */
export function heldWait(kind: Trouble, failures: number): number {
    const { first, max } = HELD[kind]!;
    return Math.min(max, first * 2 ** Math.max(0, failures - 1));
}

const BY_CODE: Record<string, FailureKind> = {
    '42501': 'forbidden',
    '25006': 'quota',
    '53100': 'quota',
    AT001: 'permanent',
    AT002: 'planFull',
    AT003: 'quota',
    AT004: 'busy',
    // One more object than a plan may hold (`LIMITS`).
    AT006: 'permanent',
    // Starting a plan needs a key (AT008: used on too many devices). Never about changes waiting here.
    AT007: 'permanent',
    AT008: 'permanent',
    PGRST301: 'unauthenticated',
    PGRST302: 'unauthenticated',
    PGRST303: 'unauthenticated',
    // `raise exception` without a code: a rule of the live functions said no.
    P0001: 'permanent',
};
const BY_STATUS: Record<number, FailureKind> = { 401: 'unauthenticated', 402: 'quota', 413: 'permanent', 429: 'busy', 540: 'paused' };
/** Bare words of the live functions and the test mode, compared whole. */
const BY_WORD: Record<string, FailureKind> = { forbidden: 'forbidden', unauthenticated: 'unauthenticated', limit: 'permanent', batch: 'permanent', role: 'permanent' };

export function classify(error: unknown): FailureKind {
    const { status, code, message = '' } = (error ?? {}) as { status?: unknown; code?: unknown; message?: string };
    if (Object.hasOwn(BY_WORD, message) && (message === 'forbidden' || message === 'unauthenticated')) {
        return BY_WORD[message];
    }
    // The server client puts the SQLSTATE in front of the message.
    const state = typeof code === 'string' && code ? code : /^([0-9A-Z]{5})\s/.exec(message)?.[1] ?? '';
    if (Object.hasOwn(BY_CODE, state)) {
        return BY_CODE[state];
    }
    if (/^(22|23|54)[0-9A-Z]{3}$/.test(state)) {
        return 'permanent';
    }
    if (typeof status === 'number' && Object.hasOwn(BY_STATUS, status)) {
        return BY_STATUS[status];
    }
    return Object.hasOwn(BY_WORD, message) ? BY_WORD[message] : 'network';
}
