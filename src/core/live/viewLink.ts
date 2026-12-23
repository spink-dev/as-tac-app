import { db, kvGet, kvSet, type LiveLinkRow } from '../storage/db';
import { saveProject } from '../storage/projects';
import type { Project } from '../model/schema';
import { storeHomes } from './homes';
import { backendFor, preferredBackend, projectFromEntities, pullAll, versionsKey } from './session';
import type { JoinInfo, LiveBackend, LiveError, LiveTransport, OwnPlan, PullOptions, PushResult, RemoteEntity, TransferOptions, TransportHandlers, ViewReader } from './types';

/**
 * The public view-only link of a live plan (`#view=<token>`). Viewers have no account and open no
 * realtime connection: they ask the server for changes since a marker, less often while nothing
 * changes and not at all while the app is hidden. The plan is stored like any other, read-only,
 * so it stays usable without a network.
 */
export const VIEW_PREFIX = '#view=';
/** `LiveLinkRow.userId` of a copy that came from the public link (nobody's account). */
export const VIEW_USER = 'view';
const TOKEN = /^[A-Za-z0-9_-]{32}$/;
const tokenKey = (projectId: string) => `live:view:${projectId}`;
/** The owner's own copy of the token: the server can't show it again. */
const ownTokenKey = (remoteId: string) => `live:viewtoken:${remoteId}`;

const POLL_MIN = 15000;
const POLL_MAX = 5 * 60000;

/** The token in a pasted link or on its own, `null` if there is none. */
export function viewToken(text: string): string | null {
    const at = text.indexOf(VIEW_PREFIX);
    const token = (at >= 0 ? text.slice(at + VIEW_PREFIX.length) : text).trim();
    return TOKEN.test(token) ? token : null;
}

export class ViewTransport implements LiveTransport {
    readonly kind;
    private handlers: TransportHandlers | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private interval = POLL_MIN;
    /** Ask the server on the next pull; otherwise it is answered from what is known. */
    private due = true;
    private failed = false;
    private seq = 0;
    private askedAt = 0;
    private ended = false;

    constructor(readonly planId: string, private reader: ViewReader, kind: LiveBackend['kind']) {
        this.kind = kind;
    }

    async pull(since: number, options: PullOptions): Promise<RemoteEntity[]> {
        // The session also pulls on its own schedule; without news expected that costs no request.
        if (this.handlers && !this.due && !this.failed && since >= this.seq) {
            return [];
        }
        this.askedAt = Date.now();
        try {
            const page = await this.reader.pull(since, options.limit, options.signal);
            this.failed = false;
            this.seq = page.seq;
            this.due = page.rows.length >= options.limit;
            this.interval = page.rows.length ? POLL_MIN : Math.min(POLL_MAX, this.interval * 1.5);
            this.schedule();
            return page.rows;
        } catch (error) {
            this.failed = true;
            if ((error as LiveError).code === 'AT005' && !this.ended) {
                this.ended = true;
                this.stop();
                this.handlers?.members?.();
            }
            throw error;
        }
    }

    async subscribe(handlers: TransportHandlers): Promise<void> {
        this.handlers = handlers;
        document.addEventListener('visibilitychange', this.onVisible);
        handlers.status(true);
        this.schedule();
    }

    private readonly onVisible = () => {
        if (document.hidden) {
            this.stop();
        } else if (!this.ended) {
            this.interval = POLL_MIN;
            if (Date.now() - this.askedAt > 5000) {
                this.ask();
            } else {
                this.schedule();
            }
        }
    };

    private ask() {
        this.due = true;
        this.handlers?.stale();
    }

    private stop() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    private schedule() {
        this.stop();
        if (this.handlers && !this.ended && !document.hidden) {
            // Spread out, so a crowd that opened the link together doesn't ask together.
            this.timer = setTimeout(() => this.ask(), this.interval * (0.85 + Math.random() * 0.3));
        }
    }

    async myRole() {
        return this.ended ? { role: null, ended: true } : { role: 'viewer' as const };
    }

    async push(): Promise<PushResult> {
        throw new Error('forbidden');
    }

    async createInvite(): Promise<string> {
        throw new Error('forbidden');
    }

    async sendChat(): Promise<void> {
        throw new Error('forbidden');
    }

    async uploadAsset(): Promise<void> {
        throw new Error('forbidden');
    }

    async chatHistory() {
        return [];
    }

    async hasAsset() {
        return false;
    }

    track() {
        // Nobody sees who looks at a public link.
    }

    broadcast() {
        // View only.
    }

    downloadAsset(hash: string, options?: TransferOptions): Promise<Blob | null> {
        return this.reader.picture(hash, options);
    }

    close(): void {
        this.stop();
        this.handlers = null;
        document.removeEventListener('visibilitychange', this.onVisible);
    }
}

/** The transport for a stored copy that came from a view link. */
export async function openView(link: LiveLinkRow): Promise<LiveTransport> {
    const token = await kvGet<string>(tokenKey(link.projectId), '');
    const reader = backendFor(link.backend).viewer?.(token);
    if (!reader) {
        throw new Error('not-configured');
    }
    return new ViewTransport(link.remoteId, reader, link.backend);
}

export async function isViewCopy(projectId: string): Promise<boolean> {
    return (await db.liveLinks.get(projectId))?.userId === VIEW_USER;
}

/** Store what was pulled as a local plan, with the versions it is based on (as when joining). */
async function store(entities: RemoteEntity[], info: Pick<JoinInfo, 'planId' | 'name' | 'areaId' | 'role'>, backend: LiveBackend['kind'], userId: string, projectId?: string): Promise<Project> {
    const project = projectFromEntities(entities, info);
    if (projectId) {
        project.id = projectId;
    }
    await saveProject(project);
    await kvSet(versionsKey(project.id), Object.fromEntries(entities.map((e) => [`${e.collection}:${e.entityId}`, e.version])));
    // An object whose layer has not arrived yet goes back to it once the layer is there.
    await storeHomes(project);
    await db.liveLinks.put({ projectId: project.id, remoteId: info.planId, role: info.role, backend, lastSeq: entities.reduce((max, e) => Math.max(max, e.seq), 0), name: info.name, userId });
    return project;
}

/**
 * Open a view link: loads the plan and keeps it, or opens the copy already on this device. A
 * replaced link leads to the same copy. Someone who is a member of the plan gets their own copy.
 */
export async function openViewLink(token: string, onProgress?: (count: number) => void): Promise<{ projectId: string; name: string; offline: boolean }> {
    const kind = preferredBackend();
    const backend = backendFor(kind);
    const reader = backend.viewer?.(token);
    if (!reader || !TOKEN.test(token)) {
        throw new Error('view-link');
    }
    const copies = await db.liveLinks.filter((link) => link.userId === VIEW_USER && link.backend === kind).toArray();
    let head: Awaited<ReturnType<ViewReader['pull']>>;
    try {
        head = await reader.pull(Number.MAX_SAFE_INTEGER, 1);
    } catch (error) {
        if ((error as LiveError).code !== 'AT005') {
            // No network: the copy from last time.
            for (const copy of copies) {
                if (await kvGet<string>(tokenKey(copy.projectId), '') === token && await db.projects.get(copy.projectId)) {
                    return { projectId: copy.projectId, name: copy.name, offline: true };
                }
            }
        }
        throw error;
    }
    const me = await backend.userId();
    const member = me ? await db.liveLinks.filter((link) => link.remoteId === head.planId && link.userId === me).first() : undefined;
    const known = member ?? copies.find((link) => link.remoteId === head.planId);
    if (known && await db.projects.get(known.projectId)) {
        if (known !== member) {
            await kvSet(tokenKey(known.projectId), token);
        }
        return { projectId: known.projectId, name: head.name, offline: false };
    }
    const entities = await pullAll(new ViewTransport(head.planId, reader, kind), onProgress);
    const project = await store(entities, { planId: head.planId, name: head.name, areaId: head.areaId, role: 'viewer' }, kind, VIEW_USER);
    await kvSet(tokenKey(project.id), token);
    return { projectId: project.id, name: head.name, offline: false };
}

/** The view link of an own plan, if this device made it. */
export function ownViewToken(remoteId: string): Promise<string> {
    return kvGet<string>(ownTokenKey(remoteId), '');
}

export async function keepOwnViewToken(remoteId: string, token: string | null): Promise<void> {
    await (token ? kvSet(ownTokenKey(remoteId), token) : db.kv.delete(ownTokenKey(remoteId)));
}

/** Plans of this account on the server that this device has no copy of. */
export async function plansWithoutCopy(): Promise<OwnPlan[]> {
    const backend = backendFor(preferredBackend());
    const me = await backend.userId();
    if (!me || !backend.ownPlans) {
        return [];
    }
    const here = new Set((await db.liveLinks.filter((link) => link.userId === me).toArray()).map((link) => link.remoteId));
    return (await backend.ownPlans()).filter((plan) => !here.has(plan.planId));
}

export async function loadOwnPlan(plan: OwnPlan, onProgress?: (count: number) => void): Promise<Project> {
    const kind = preferredBackend();
    const backend = backendFor(kind);
    const me = await backend.userId();
    if (!me) {
        throw new Error('unauthenticated');
    }
    const transport = backend.open(plan.planId);
    try {
        return await store(await pullAll(transport, onProgress), plan, kind, me);
    } finally {
        transport.close();
    }
}

/** End or leave a plan that has no copy on this device. */
export async function giveUpOwnPlan(plan: OwnPlan): Promise<void> {
    const transport = backendFor(preferredBackend()).open(plan.planId);
    try {
        await (plan.role === 'owner' ? transport.admin?.end() : transport.admin?.leave());
        await keepOwnViewToken(plan.planId, null);
    } finally {
        transport.close();
    }
}
