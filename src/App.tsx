import { lazy, Suspense, useCallback, useEffect } from 'react';
import { Toasts } from './ui/components';
import { onDemand, quietly } from './ui/onDemand';
import { openProject, showLibrary, takeInterrupted, useRoute } from './core/store/route';
import { Library } from './features/library/Library';
import { BaseMapNotice } from './features/share/BaseMap';
import { DownloadChip } from './features/areas/DownloadChip';
import { RelayDialogs } from './features/relay/RelayDialogs';
import { showDialog, useDialogs, type DialogName } from './core/store/dialogs';
import { LINKS } from './core/links';
import { startAutosave } from './core/storage/projects';
import { runMaintenance } from './core/storage/cleanup';
import { DamagedPlanDialog, SaveBanner, showDamagedPlan } from './features/share/SaveSafety';
import { recoverFromStaleBuild, registerPwa, takeResume } from './core/pwa';
import { StaleBuild, UpdatingOverlay, WhatsNewDialog } from './features/update/Update';
import { onMutationRejected } from './core/store/project';
import { toast } from './core/store/ui';
import { t } from './i18n';

// A page from an older build may find its files gone after an update: reload into the current one
// (saved), or, if that already failed once, offer the reload instead of an endless loading screen.
const loadWorkspace = () => import('./features/workspace/Workspace');
const Workspace = lazy(() => loadWorkspace().then((module) => ({ default: module.Workspace })).catch((error: unknown) => {
    console.warn('workspace chunk failed to load', error);
    void recoverFromStaleBuild();
    return { default: StaleBuild };
}));

// The start screen needs none of these: each loads when it first opens, or ahead of that (see `loadAhead`).
const DIALOGS = {
    newPlan: onDemand(() => import('./features/library/NewPlanDialog').then((module) => module.NewPlanDialog)),
    import: onDemand(() => import('./features/share/ImportDialog').then((module) => module.ImportDialog)),
    areaDownload: onDemand(() => import('./features/areas/AreaDownloadDialog').then((module) => module.AreaDownloadDialog)),
    join: onDemand(() => import('./features/live/JoinDialog').then((module) => module.JoinDialog)),
    credits: onDemand(() => import('./features/library/CreditsDialog').then((module) => module.CreditsDialog)),
    shortcuts: onDemand(() => import('./features/workspace/ShortcutsDialog').then((module) => module.ShortcutsDialog)),
} satisfies Partial<Record<DialogName, unknown>>;

function LazyDialog({ name }: { name: keyof typeof DIALOGS }) {
    const open = useDialogs((state) => state.open === name);
    const { Part } = DIALOGS[name];
    const close = useCallback(() => {
        if (useDialogs.getState().open === name) {
            useDialogs.getState().hide();
        }
    }, [name]);
    return <Part open={open} onFail={close} />;
}

/** The plan view, the map engine and its worker. */
async function loadPlanView() {
    const [, engine] = await Promise.all([loadWorkspace(), import('./map/engine')]);
    await fetch(engine.workerUrl).then((response) => response.arrayBuffer());
}

/**
 * Once the start screen stands, fetch what comes next, so that opening a plan stays as quick as when
 * everything was in one file: first the way to a new plan, then the plan view, then the rest.
 */
async function loadAhead() {
    await DIALOGS.newPlan.preload();
    await quietly(loadPlanView);
    for (const name of ['import', 'areaDownload', 'join', 'credits', 'shortcuts'] as const) {
        await DIALOGS[name].preload();
    }
    await quietly(() => Promise.all([import('./features/relay/SendDialog'), import('./features/relay/ReceiveDialog')]));
}

type LaunchParams = { files: { getFile: () => Promise<File> }[] };

/** Files opened with the installed app (PWA file handlers) and plans arriving as `#plan=` links. */
async function receiveLaunch() {
    const queue = (window as unknown as { launchQueue?: { setConsumer: (fn: (params: LaunchParams) => void) => void } }).launchQueue;
    queue?.setConsumer((params) => {
        const handle = params.files[0];
        if (handle) {
            void handle.getFile().then((file) => showDialog('import', { file })).catch(() => toast(t('import.errorFormat'), { tone: 'danger' }));
        }
    });
    // Files dropped anywhere open the import dialog instead of navigating away from the app.
    window.addEventListener('dragover', (event) => {
        if (event.dataTransfer?.types.includes('Files')) {
            event.preventDefault();
        }
    });
    window.addEventListener('drop', (event) => {
        const file = event.dataTransfer?.files[0];
        if (file && !event.defaultPrevented) {
            event.preventDefault();
            showDialog('import', { file });
        }
    });
    window.addEventListener('hashchange', () => void receiveLink());
    // Older invite links used `?join=`; they still open the dialog but leave no trace either.
    const params = new URLSearchParams(location.search);
    const legacyJoin = params.get('join');
    if (legacyJoin) {
        params.delete('join');
        const rest = params.toString();
        history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
        receiveJoinCode(legacyJoin);
    }
    await receiveLink();
}

/** The whole code must be right: a cut or mistyped link says so instead of doing nothing. */
function receiveJoinCode(text: string) {
    const code = text.trim().toUpperCase();
    if (/^[A-HJ-NP-Z2-9]{8}$/.test(code)) {
        showDialog('join', { code });
    } else {
        toast(t('import.errorJoinLink'), { tone: 'danger' });
    }
}

async function receiveLink() {
    if (location.hash.startsWith(LINKS.join)) {
        // Invite links carry only the code in the fragment (never sent to a server or logged);
        // it goes into the join dialog and is removed from the address bar and history.
        const code = location.hash.slice(LINKS.join.length);
        history.replaceState(null, '', location.pathname + location.search);
        receiveJoinCode(code);
        return;
    }
    if (location.hash.startsWith(LINKS.view)) {
        // Public view link: the token stays out of the address bar and history as well.
        const hash = location.hash;
        history.replaceState(null, '', location.pathname + location.search);
        try {
            const { viewToken } = await import('./core/live/viewLink');
            showDialog('join', { view: viewToken(hash) ?? '' });
        } catch (error) {
            console.warn('view link not opened', error);
            toast(t('load.failed'), { tone: 'danger' });
        }
        return;
    }
    if (location.hash.startsWith(LINKS.plan)) {
        const hash = location.hash;
        // Drop the plan from the address bar and history right away.
        history.replaceState(null, '', location.pathname + location.search);
        try {
            const { decodePlanLink } = await import('./core/files/link');
            const project = await decodePlanLink(hash);
            showDialog('import', { result: { kind: 'project', project, source: 'link', unaligned: [], skipped: 0, missingAssets: 0 } });
        } catch (error) {
            console.warn('plan link rejected', error);
            const text = await import('./features/share/ImportDialog').then((module) => module.linkErrorText(error), () => t('load.failed'));
            toast(text, { tone: 'danger' });
        }
    }
}

/** After a reload (an update, a crash, the system ending the app): reopen the plan that was open, in the same mode and privacy view. */
async function resumePlan() {
    const resume = takeResume() ?? await takeInterrupted();
    if (!resume) {
        if (useRoute.getState().route.name === 'restoring') {
            showLibrary();
        }
        return;
    }
    const session = resume.mode === 'field'
        ? { mode: 'field' as const, tool: 'select' as const, panel: null, sheet: 'closed' as const }
        : resume.mode === 'briefing'
            ? { mode: 'briefing' as const, tool: 'select' as const, phaseIndex: 0, selection: [], panel: null, sheet: 'closed' as const }
            : {};
    try {
        await openProject(resume.projectId, false, { ...session, streamer: resume.streamer });
    } catch (error) {
        console.warn('could not reopen the plan after the reload', error);
        showLibrary();
        if (error instanceof Error && error.message === 'invalid' && resume.streamer === 'off') {
            showDamagedPlan({ id: resume.projectId });
        }
    }
}

export function App() {
    const route = useRoute((state) => state.route);

    useEffect(() => {
        const stop = startAutosave();
        let last = 0;
        const stopRejected = onMutationRejected(() => {
            // One hint per burst, not one per keystroke.
            if (Date.now() - last > 4000) {
                last = Date.now();
                toast(t('common.rejected'), { tone: 'warn' });
            }
        });
        // A plan that comes back after a reload needs the plan view at once, not after the start screen.
        if (useRoute.getState().route.name === 'restoring') {
            void quietly(loadPlanView);
        }
        // The start screen is on the display before more code is parsed.
        let ahead = 0;
        const frame = requestAnimationFrame(() => {
            ahead = window.setTimeout(() => void loadAhead(), 150);
        });
        void registerPwa();
        void receiveLaunch();
        void resumePlan();
        const prune = window.setTimeout(() => void runMaintenance(), 15000);
        return () => {
            window.clearTimeout(prune);
            cancelAnimationFrame(frame);
            window.clearTimeout(ahead);
            stop();
            stopRejected();
        };
    }, []);

    return (
        <>
            {route.name === 'library' ? (
                <Library />
            ) : route.name === 'restoring' ? (
                <div className="boot"><span className="muted">AS-TAC</span></div>
            ) : (
                <Suspense fallback={<div className="boot"><span className="muted">AS-TAC</span></div>}>
                    <Workspace key={route.projectId} />
                </Suspense>
            )}
            {(Object.keys(DIALOGS) as (keyof typeof DIALOGS)[]).map((name) => <LazyDialog key={name} name={name} />)}
            <RelayDialogs />
            <WhatsNewDialog />
            <UpdatingOverlay />
            <SaveBanner />
            <DamagedPlanDialog />
            <BaseMapNotice />
            <DownloadChip />
            <Toasts />
        </>
    );
}
