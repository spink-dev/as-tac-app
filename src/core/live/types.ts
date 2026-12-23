import type { TransferProgress } from './transfer';
import type { LiveRole, Presence, ChatMessage } from './state';

/** Server-side collections: plan collections plus `meta` (name, area, settings) and `order` (id sequences). */
export type RemoteCollection = 'meta' | 'order' | 'layers' | 'teams' | 'images' | 'phases' | 'elements' | 'drawings' | 'log';

export interface RemoteEntity {
    collection: RemoteCollection;
    entityId: string;
    data: unknown | null;
    version: number;
    seq: number;
    clientId: string | null;
    /** Display name of the last writer, where the backend knows it. */
    by?: string;
}

export interface PushOp {
    collection: RemoteCollection;
    entityId: string;
    data: unknown | null;
    /** Version this change was based on; 0 = the entity is new. */
    base: number;
}

export interface PushResult {
    applied: { collection: RemoteCollection; entityId: string; version: number; seq: number }[];
    conflicts: { collection: RemoteCollection; entityId: string; version: number; data: unknown | null; by?: string | null }[];
}

export interface BriefingMessage {
    type: 'briefing';
    from: string;
    /** Sender's display name (only owners and admins can broadcast). */
    name?: string;
    /** `false` ends the sender's leadership; leaders re-send `true` as a heartbeat. */
    leading?: boolean;
    /** With `leading: false`: the admin who takes over (followers keep following). */
    to?: string;
    phaseIndex: number;
    camera: { center: [number, number]; zoom: number; bearing: number } | null;
}

/** «Someone is editing these objects»: a hint between owners and admins, never stored. */
export interface EditingMessage {
    from: string;
    name: string;
    /** Up to five entity ids; empty = stopped. */
    ids: string[];
}

/**
 * Errors of a backend keep their message ('forbidden', 'unauthenticated', '<sqlstate> <text>') and
 * carry the HTTP status and the SQLSTATE or PostgREST code. Own codes (supabase/migrations):
 * AT001 object too large, AT002 plan full, AT003 server nearly full, AT004 too much written in an
 * hour, AT005 view link not valid, AT007 no valid key to start plans, AT008 key used on too many devices.
 */
export type LiveError = Error & { status?: number; code?: string; permanent?: boolean };

export interface TransferOptions {
    signal?: AbortSignal;
    onProgress?: (progress: TransferProgress) => void;
}

export interface PullOptions {
    /** At most this many rows, ordered by seq (a page covers everything up to its last seq). */
    limit: number;
    signal?: AbortSignal;
    /** Leave out rows written by this client (its own writes are already local). */
    exclude?: string;
}

export interface TransportHandlers {
    entity: (entity: RemoteEntity) => void;
    /** A change was announced without its content; fetch it with a pull. */
    stale: () => void;
    presence: (people: Presence[]) => void;
    briefing: (message: BriefingMessage) => void;
    chat: (message: ChatMessage) => void;
    status: (online: boolean) => void;
    /** Members or roles changed, or the plan was ended: ask for the own role again. */
    members?: () => void;
    editing?: (message: EditingMessage) => void;
}

export interface Member {
    userId: string;
    name: string;
    role: LiveRole;
    me: boolean;
}

export interface OpenInvite {
    code: string;
    role: 'admin' | 'viewer';
    expiresAt: string;
}

export interface PlanInfo {
    role: LiveRole | null;
    /** The plan no longer exists (as opposed to: this account was removed). */
    ended: boolean;
    bytes: number;
    maxBytes: number;
    pictures: number;
    maxPictures: number;
    pictureBytes: number;
    maxPictureBytes: number;
    /** Plans nobody opened for this many days may be deleted by whoever runs the server. */
    expireDays: number;
    /** When the current public view link was made, `null` without one. */
    viewSince: string | null;
}

/** A replaced version of one plan object. */
export interface HistoryEntry {
    id: string;
    collection: RemoteCollection;
    entityId: string;
    label: string;
    writer: string;
    writtenAt: string;
    replacer: string;
    replacedAt: string;
    /** It was replaced by a deletion. */
    removed: boolean;
}

export type PictureRefusal = 'count' | 'bytes' | 'full';

/** Running a live plan: people, codes, history, public link, end. The server checks every role. */
export interface LiveAdmin {
    info(): Promise<PlanInfo>;
    members(): Promise<Member[]>;
    setRole(userId: string, role: 'admin' | 'viewer'): Promise<void>;
    /** Also closes every open code of the plan. */
    remove(userId: string): Promise<void>;
    transfer(userId: string): Promise<void>;
    leave(): Promise<void>;
    /** Delete the plan on the server, pictures first. */
    end(): Promise<void>;
    invites(): Promise<OpenInvite[]>;
    revokeInvite(code: string): Promise<void>;
    banned(): Promise<{ userId: string; name: string }[]>;
    unban(userId: string): Promise<void>;
    /** Newest first; `before` = id of the last entry shown. */
    history(before: string | null, limit: number): Promise<HistoryEntry[]>;
    historyData(id: string): Promise<unknown>;
    /** Returned once: the server keeps only a hash. Replaces the previous link. */
    createViewLink(): Promise<string>;
    closeViewLink(): Promise<void>;
    /** Pictures of this device the server refused, with the reason. */
    refusedPictures(): PictureRefusal[];
}

/** Read access with the public link: no account, no realtime connection. */
export interface ViewReader {
    pull(since: number, limit: number, signal?: AbortSignal): Promise<{ planId: string; name: string; areaId: string | null; seq: number; rows: RemoteEntity[] }>;
    picture(hash: string, options?: TransferOptions): Promise<Blob | null>;
}

export interface JoinInfo {
    planId: string;
    name: string;
    areaId: string | null;
    role: LiveRole;
}

/**
 * One live plan on one backend. Supabase in production; the loopback transport runs the same
 * protocol between tabs of one browser (BroadcastChannel + a shared local "server") for testing.
 */
export interface LiveTransport {
    readonly kind: 'supabase' | 'loopback';
    readonly planId: string;
    /** One page of entities changed after `since`. */
    pull(since: number, options: PullOptions): Promise<RemoteEntity[]>;
    push(ops: PushOp[], clientId: string, signal?: AbortSignal): Promise<PushResult>;
    /** `exclude`: don't deliver changes written by this client back to it. */
    subscribe(handlers: TransportHandlers, options?: { exclude?: string }): Promise<void>;
    track(me: Presence): void;
    broadcast(message: BriefingMessage): void;
    createInvite(role: 'admin' | 'viewer'): Promise<string>;
    chatHistory(): Promise<ChatMessage[]>;
    sendChat(body: string): Promise<void>;
    /** Resumable where the backend allows; retries over weak links. */
    uploadAsset(hash: string, blob: Blob, options?: TransferOptions): Promise<void>;
    /** Whether the server already holds this picture (cheap check before an upload). */
    hasAsset(hash: string, signal?: AbortSignal): Promise<boolean>;
    /** `null` when the server doesn't have it (yet); throws on network trouble. */
    downloadAsset(hash: string, options?: TransferOptions): Promise<Blob | null>;
    /**
     * This account's role now; `null` = removed or plan gone. Throws on network trouble and on a
     * missing sign-in, never answers `null` for those.
     */
    myRole?(signal?: AbortSignal): Promise<{ role: LiveRole | null; ended?: boolean }>;
    /** Only delivered to owners and admins. */
    announceEditing?(message: EditingMessage): void;
    /** Missing where nobody has an account (public view link). */
    readonly admin?: LiveAdmin;
    close(): void;
}

export interface OwnPlan {
    planId: string;
    name: string;
    areaId: string | null;
    role: LiveRole;
}

export interface LiveBackend {
    readonly kind: 'supabase' | 'loopback';
    /** Current account on this backend, `null` when signed out. */
    userId(): Promise<string | null>;
    createPlan(name: string, areaId: string | null, displayName: string): Promise<string>;
    redeem(code: string, displayName: string): Promise<JoinInfo>;
    open(planId: string): LiveTransport;
    /** Plans on the server that this account belongs to. */
    ownPlans?(): Promise<OwnPlan[]>;
    viewer?(token: string): ViewReader;
}
