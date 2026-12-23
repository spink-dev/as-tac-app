import { create } from 'zustand';
import { loadProject, flushNow, onSavedAsCopy, saveProject, savedAs, resetSaveState, trackOpened } from '../storage/projects';
import { openTabs, TAB_ID } from '../storage/journal';
import { toast } from './ui';
import { t } from '../../i18n';
import { useProject } from './project';
import { useUi, type Mode, type StreamerProfile } from './ui';
import type { Project } from '../model/schema';
import { kvSet } from '../storage/db';

/** `restoring`: the page was reloaded with a plan open; neither plan names nor the plan show until it is back. */
export type Route = { name: 'library' } | { name: 'restoring' } | { name: 'workspace'; projectId: string };

export const useRoute = create<{ route: Route }>(() => ({ route: { name: 'library' } }));

type SessionPatch = Partial<Pick<ReturnType<typeof useUi.getState>, 'mode' | 'tool' | 'panel' | 'sheet' | 'streamer' | 'phaseIndex' | 'selection'>>;

/** `session`: UI state to start with (e.g. the mode and Streamer Safe profile kept across an update). */
/** `false`: the plan open so far could not be saved and stays open. */
export async function openProject(id: string, readOnly: false | 'viewer' | 'copy' = false, session?: SessionPatch): Promise<boolean> {
    if (useProject.getState().project?.id === id && !(await leaveOpen(id))) {
        return false;
    }
    // Another plan is left only once this one could be read.
    const project = await loadProject(id);
    return showProject(project, readOnly, session);
}

export async function showProject(project: Project, readOnly: false | 'viewer' | 'copy' = false, session?: SessionPatch): Promise<boolean> {
    if (!(await leaveOpen(project.id))) {
        return false;
    }
    resetSaveState();
    trackOpened(project);
    useUi.getState().resetSession();
    if (session) {
        // Before the plan renders: a privacy view must never show the plan for even one frame.
        useUi.getState().set(session);
    }
    useProject.getState().load(project, readOnly);
    useRoute.setState({ route: { name: 'workspace', projectId: project.id } });
    void kvSet('lastProject', project.id);
    rememberOpen();
    window.clearTimeout(settled);
    settled = window.setTimeout(() => {
        attempts = 0;
        rememberOpen();
    }, 8000);
    return true;
}

export async function createAndOpen(project: Project): Promise<boolean> {
    await saveProject(project);
    return showProject(project);
}

/** Finish what runs in the open plan (a path recording) and save it, before `next` takes its place. */
async function leaveOpen(next: string): Promise<boolean> {
    const open = useProject.getState().project;
    if (!open) {
        return true;
    }
    if (open.id !== next) {
        runBeforeClose();
    }
    if (await flushNow()) {
        return true;
    }
    toast(t('error.storage'), { tone: 'danger' });
    return false;
}

const beforeClose = new Set<() => void>();

/** Run something (e.g. save a running path recording) before the open plan closes. */
export function onBeforeClose(fn: () => void): () => void {
    beforeClose.add(fn);
    return () => {
        beforeClose.delete(fn);
    };
}

function runBeforeClose() {
    for (const fn of beforeClose) {
        try {
            fn();
        } catch (error) {
            console.warn('before-close handler failed', error);
        }
    }
}

export async function closeProject(force = false): Promise<boolean> {
    runBeforeClose();
    const saved = await flushNow();
    if (!saved && !force) {
        // Keep the workspace open: closing would drop edits that only live in memory.
        toast(t('error.storage'), { tone: 'danger', action: { label: t('common.retry'), run: () => void closeProject() } });
        return false;
    }
    trackOpened(null);
    useProject.getState().close();
    useUi.getState().resetSession();
    showLibrary();
    return true;
}

/** Back to the start screen, also when a plan could not be reopened after a reload. */
export function showLibrary() {
    window.clearTimeout(settled);
    useRoute.setState({ route: { name: 'library' } });
    for (const storage of storages()) {
        storage.removeItem(OPEN_KEY);
    }
}

/* ------------------------------------------------ the open plan after a reload */

const OPEN_KEY = 'as-tac.open';
/** The installed app was ended by the system (or the phone restarted): the plan comes back within this time. */
const RELAUNCH_MS = 12 * 3600 * 1000;
/** Reloads in a row without the plan staying open: it may be the plan that crashes the page. */
const MAX_ATTEMPTS = 3;

export interface OpenPlan {
    projectId: string;
    mode: Mode;
    streamer: StreamerProfile;
}

let settled = 0;
let attempts = 0;

/** This tab's own storage first; the shared one survives the end of the installed app. */
function storages(): Storage[] {
    try {
        return [sessionStorage, localStorage];
    } catch {
        return [];
    }
}

function rememberOpen() {
    const project = useProject.getState().project;
    if (!project || useRoute.getState().route.name !== 'workspace') {
        return;
    }
    const { mode, streamer } = useUi.getState();
    const value = JSON.stringify({ projectId: savedAs(project.id), mode, streamer, at: Date.now(), attempts });
    for (const storage of storages()) {
        try {
            storage.setItem(OPEN_KEY, value);
        } catch {
            // Storage full: the app starts in the library after a reload.
        }
    }
}

useUi.subscribe((now, before) => {
    if (now.mode !== before.mode || now.streamer !== before.streamer) {
        rememberOpen();
    }
});
onSavedAsCopy(() => rememberOpen());
if (typeof window !== 'undefined') {
    // Leaving with the plan on screen is no crash (a crashed page sends no event, a broken one shows no workspace).
    window.addEventListener('pagehide', () => {
        if (attempts > 0 && document.querySelector('.ws')) {
            attempts = 0;
            rememberOpen();
        }
    });
}

function readOpen(storage: Storage | undefined): (OpenPlan & { at: number; attempts: number }) | null {
    try {
        const value = JSON.parse(storage?.getItem(OPEN_KEY) ?? 'null') as Partial<OpenPlan> & { at?: unknown; attempts?: unknown } | null;
        if (typeof value?.projectId !== 'string' || typeof value.at !== 'number') {
            return null;
        }
        return {
            projectId: value.projectId,
            mode: value.mode === 'field' || value.mode === 'briefing' ? value.mode : 'plan',
            streamer: value.streamer === 'field' || value.streamer === 'public' ? value.streamer : 'off',
            at: value.at,
            attempts: typeof value.attempts === 'number' ? value.attempts : 0,
        };
    } catch {
        return null;
    }
}

function installedApp(): boolean {
    return matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** What was open when this page was reloaded, or when the installed app ended. Opening the app's address anew starts in the library. */
function interrupted() {
    if (typeof window === 'undefined' || typeof performance === 'undefined' || typeof matchMedia === 'undefined') {
        return null;
    }
    // A link or an invitation comes first.
    if (/^#(plan|join)=/.test(location.hash) || new URLSearchParams(location.search).has('join')) {
        return null;
    }
    const [own, shared] = storages();
    const type = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type;
    const reloaded = type === 'reload' || type === 'back_forward' ? readOpen(own) : null;
    if (reloaded) {
        return { ...reloaded, relaunch: false };
    }
    const last = installedApp() ? readOpen(shared) : null;
    return last && Math.abs(Date.now() - last.at) < RELAUNCH_MS ? { ...last, relaunch: true } : null;
}

function mayResume(): boolean {
    try {
        return Boolean(interrupted() || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('as-tac.resume')));
    } catch {
        return false;
    }
}

/** The plan to reopen after an unexpected reload, once. `null` when there is none or it keeps failing. */
export async function takeInterrupted(): Promise<OpenPlan | null> {
    const last = interrupted();
    if (!last || last.attempts >= MAX_ATTEMPTS) {
        return null;
    }
    if (last.relaunch && (await openTabs())?.some((tab) => tab !== TAB_ID)) {
        // A second window: the plan is still open in the first one.
        return null;
    }
    attempts = last.attempts + 1;
    try {
        sessionStorage.setItem(OPEN_KEY, JSON.stringify({ ...last, attempts }));
    } catch {
        // Without storage there is nothing to come back to anyway.
    }
    return { projectId: last.projectId, mode: last.mode, streamer: last.streamer };
}

// Before anything renders: the start screen must not flash up (it names the plans) while the plan comes back.
if (mayResume()) {
    useRoute.setState({ route: { name: 'restoring' } });
}
