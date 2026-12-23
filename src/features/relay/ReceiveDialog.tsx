import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, FileUp, KeyRound, Map as MapIcon, Mountain, QrCode, ScanLine, ShieldCheck, ShieldOff, Video } from 'lucide-react';
import { useT, formatBytes, formatDateTime, type StringKey } from '../../i18n';
import { showDialog, useDialogs } from '../../core/store/dialogs';
import { usePrefs } from '../../core/store/prefs';
import { useProject } from '../../core/store/project';
import { closeProject, openProject, useRoute } from '../../core/store/route';
import { isIos, pickFile } from '../../core/files/save';
import { MAX_ADMINS, openReceived, packRoster, type Bundle, type Roster } from '../../core/relay/bundle';
import { MAX_PAYLOAD } from '../../core/relay/fountain';
import { isRelayFile } from '../../core/relay/file';
import { existingKey, fingerprint, sameBytes } from '../../core/relay/keys';
import { addAdmin, sendState } from '../../core/relay/send';
import { acceptRoster, applyBundle, makeOffer, type Applied, type ApplyMode, type Missing, type Offer } from '../../core/relay/receive';
import { lookAtExtras, takeExtras, type ExtrasOffer, type ExtrasTaken } from '../../core/relay/extras';
import type { ChangeSummary } from '../../core/relay/content';
import type { AreaMeta } from '../../core/areas/types';
import { findTerrainArea, hasAsFine, takeTerrain, type TerrainParcel } from '../../core/terrain/transfer';
import { Button, Dialog, Segmented } from '../../ui/components';
import { startScanner, type CameraProblem } from './camera';
import { CodeView } from './CodeView';
import { GROUP_NAME } from './SendParts';
import { gridSpacing } from './SendTerrain';
import { relayErrorText } from './errors';
import { useViewFocus } from './useViewFocus';
import { useAwake } from './useAwake';

type View =
    | { name: 'ready' }
    | { name: 'scan' }
    | { name: 'camera'; problem: CameraProblem }
    | { name: 'reading' }
    | { name: 'offer'; offer: Offer; print: string; pinned: string; extras: ExtrasOffer | null }
    | { name: 'done'; bundle: Bundle; applied: Applied; missing: Missing; taken: ExtrasTaken | null; failed: string | null }
    | { name: 'extras'; extras: ExtrasOffer }
    | { name: 'key'; key: Uint8Array; person: string; print: string; plan: { id: string; name: string } | null }
    | { name: 'roster'; bytes: Uint8Array; person: string; plan: string }
    | { name: 'ground'; parcel: TerrainParcel; area: AreaMeta; have: boolean }
    | { name: 'groundDone'; area: AreaMeta }
    | { name: 'info'; ok: boolean; text: string }
    | { name: 'error'; text: string };

export interface ReceivePayload {
    file?: File;
}

const PROBLEM: Record<CameraProblem, StringKey> = {
    denied: 'relay.camDenied', missing: 'relay.camMissing', busy: 'relay.camBusy', insecure: 'relay.camInsecure', scanner: 'relay.scannerFailed',
};

/* ------------------------------------------------------------------ camera */

const RADIUS = 46;
const ROUND = 2 * Math.PI * RADIUS;

function Scanner({ onPayload, onProblem }: { onPayload: (bytes: Uint8Array) => void; onProblem: (problem: CameraProblem) => void }) {
    const t = useT();
    const video = useRef<HTMLVideoElement>(null);
    const [running, setRunning] = useState(false);
    const [wide, setWide] = useState(false);
    const [progress, setProgress] = useState({ got: 0, blocks: 0 });
    const [hint, setHint] = useState<StringKey | null>(null);
    const awake = useAwake(true);
    const callbacks = useRef({ onPayload, onProblem });
    callbacks.current = { onPayload, onProblem };
    useEffect(() => {
        if (!video.current) {
            return;
        }
        let lastSeen = Date.now();
        let unread = 0;
        let stopped = false;
        const stop = startScanner(video.current, {
            onRunning: () => {
                lastSeen = Date.now();
                setRunning(true);
            },
            onWide: setWide,
            onProblem: (problem) => callbacks.current.onProblem(problem),
            onResult: (result) => {
                if (stopped) {
                    return;
                }
                switch (result.state) {
                    case 'nothing':
                        unread = result.seen ? unread + 1 : unread;
                        if (unread >= 12) {
                            // The code is in view, but this camera cannot tell its dots apart.
                            setHint('relay.unreadable');
                        } else if (Date.now() - lastSeen > 6000) {
                            setHint('relay.aimLong');
                        }
                        return;
                    case 'foreign':
                        lastSeen = Date.now();
                        setHint('relay.foreign');
                        return;
                    case 'restart':
                        lastSeen = Date.now();
                        setProgress({ got: 0, blocks: 0 });
                        setHint('relay.restart');
                        return;
                    case 'done':
                        stopped = true;
                        // Felt through a glove, without looking (Android only).
                        navigator.vibrate?.(120);
                        stop();
                        callbacks.current.onPayload(result.payload);
                        return;
                    default:
                        lastSeen = Date.now();
                        unread = 0;
                        setHint(null);
                        setProgress({ got: result.got, blocks: result.blocks });
                }
            },
        });
        return () => {
            stopped = true;
            stop();
        };
    }, []);
    const part = progress.blocks > 0 ? progress.got / progress.blocks : 0;
    return (
        <div className="relay-scan">
            <div className="relay-finder" data-found={progress.blocks > 0 || undefined} data-wide={wide || undefined}>
                <video ref={video} playsInline muted autoPlay aria-label={t('relay.aim')} />
            </div>
            <div className="relay-status">
                <div className="relay-ring" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(part * 100)} aria-label={t('relay.receiveTitle')} data-testid="relay-progress">
                    <svg viewBox="0 0 100 100" aria-hidden>
                        <circle cx="50" cy="50" r={RADIUS} />
                        <circle cx="50" cy="50" r={RADIUS} strokeDasharray={ROUND} strokeDashoffset={ROUND * (1 - part)} />
                    </svg>
                    <span className="num">{Math.round(part * 100)}%</span>
                </div>
                <div>
                    <p className="relay-headline" role="status">{!running ? t('relay.starting') : progress.blocks > 0 ? t('relay.holdStill') : t('relay.aim')}</p>
                    {progress.blocks > 1 ? <p className="num muted">{t('relay.progress', { n: progress.got, total: progress.blocks })}</p> : null}
                    {hint ? <p className="field__hint" role="status">{t(hint)}</p> : null}
                    {awake ? null : <p className="field__hint">{t('relay.awakeFailed')}</p>}
                </div>
            </div>
        </div>
    );
}

/* ------------------------------------------------------------------ result */

function Changes({ changes }: { changes: ChangeSummary }) {
    const t = useT();
    const total = changes.added + changes.changed + changes.removed;
    const shown = changes.names.slice(0, 5);
    return (
        <div className="relay-changes" data-testid="relay-changes">
            <p className="relay-headline num">{total === 0 ? t('relay.noChanges') : t('relay.counts', { added: changes.added, changed: changes.changed, removed: changes.removed })}</p>
            {shown.length > 0 ? (
                <ul>
                    {shown.map((item, i) => <li key={i}><span className="muted">{t(`relay.${item.kind}`)}</span> {item.name}</li>)}
                    {total > shown.length ? <li className="muted">{t('relay.more', { n: total - shown.length })}</li> : null}
                </ul>
            ) : null}
        </div>
    );
}

function MissingNote({ missing }: { missing: Missing }) {
    const t = useT();
    return (
        <>
            {missing.maps.length > 0 ? <p className="notice notice--warn" data-testid="relay-missing"><AlertTriangle size={18} /> <span>{t('relay.missingMaps', { n: missing.maps.length, names: missing.maps.join(', ') })}</span></p> : null}
            {missing.other > 0 ? <p className="field__hint">{t('relay.missingOther', { n: missing.other })}</p> : null}
            {missing.area ? <p className="notice notice--warn"><AlertTriangle size={18} /> <span>{t('relay.missingArea')}</span></p> : null}
        </>
    );
}

function Head({ bundle }: { bundle: Bundle }) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    return (
        <div className="relay-facts">
            <strong>{bundle.project.name}</strong>
            <span className="num">{t('relay.state', { time: formatDateTime(bundle.signedAt, locale) })}</span>
            <span className="relay-signer">{bundle.seal ? <ShieldCheck size={16} aria-hidden /> : <ShieldOff size={16} aria-hidden />} {bundle.seal ? t('relay.signedBy', { name: bundle.by || t('relay.unnamed') }) : t('relay.unsigned')}</span>
        </div>
    );
}

/** Map and heights that came along, and what happens to them. */
function ExtrasList({ extras }: { extras: ExtrasOffer }) {
    const t = useT();
    const { area, terrain, map, ground } = extras;
    return (
        <div data-testid="relay-extras">
            <p className="relay-headline">{t('relay.withIt')}</p>
            <ul className="relay-extras">
                {area ? <li data-map={map}><MapIcon size={18} aria-hidden /> <span>{map === 'have' ? t('relay.xMapHave') : area.head.whole ? t('relay.xMapNew') : t('relay.xMapSome', { names: area.head.groups.map(({ g }) => t(GROUP_NAME[g])).join(', ') })}</span></li> : null}
                {terrain ? <li data-ground={ground}><Mountain size={18} aria-hidden /> <span>{ground === 'new' ? t('relay.xGroundNew', { m: gridSpacing(terrain.head) }) : t(ground === 'have' ? 'relay.xGroundHave' : 'relay.xGroundNoMap')}</span></li> : null}
            </ul>
        </div>
    );
}

function OfferView({ offer, extras, onExtras, print, pinned, busy, keepMine, onSide, onApply, onClose, onOpen }: {
    offer: Offer; extras: ExtrasOffer | null; onExtras: () => void; print: string; pinned: string; busy: boolean; keepMine: boolean;
    onSide: (mine: boolean) => void; onApply: (mode: ApplyMode) => void; onClose: () => void; onOpen: (id: string) => void;
}) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const { bundle, decision, changes, clashes } = offer;
    const time = (iso: string) => formatDateTime(iso, locale);
    const asCopy = <Button block disabled={busy} onClick={() => onApply('copy')} data-testid="relay-copy">{t('relay.asCopy')}</Button>;
    const main = (key: StringKey, mode: ApplyMode) => <Button block variant="primary" disabled={busy} data-autofocus onClick={() => onApply(mode)} data-testid="relay-accept"><CheckCircle2 size={20} /> {t(key)}</Button>;
    const parts = (): { title: StringKey; tone: string; text?: ReactNode; actions: ReactNode; showChanges?: boolean } => {
        switch (decision.kind) {
            case 'new':
                return {
                    title: 'relay.newPlan', tone: 'ok',
                    text: decision.known ? <p className="field__hint">{t('relay.knownKey')} <span className="num">{print}</span></p> : null,
                    actions: main('relay.take', 'accept'),
                };
            case 'update':
                return { title: 'relay.newerState', tone: 'ok', showChanges: true, actions: main('relay.take', 'accept') };
            case 'same':
                return { title: 'relay.sameTitle', tone: 'ok', actions: <Button block variant={extras?.useful ? 'secondary' : 'primary'} data-autofocus onClick={onClose}>{t('common.done')}</Button> };
            case 'older':
                return {
                    title: 'relay.olderTitle', tone: 'warn',
                    text: <p>{decision.because === 'live' || !decision.since ? t('relay.olderLive') : t('relay.olderText', { mine: time(decision.since), theirs: time(bundle.signedAt) })} {t('relay.olderGive')}</p>,
                    actions: <><Button block variant="primary" data-autofocus onClick={() => showDialog('share', { projectId: offer.projectId ?? undefined })}><QrCode size={20} /> {t('relay.send')}</Button>{asCopy}</>,
                };
            case 'merge':
                return {
                    title: 'relay.mergeTitle', tone: 'ok', showChanges: true,
                    text: (
                        <>
                            <p>{t('relay.mergeText')}</p>
                            {clashes.count > 0 ? (
                                <div className="notice notice--warn">
                                    <AlertTriangle size={18} />
                                    <div className="stack">
                                        <span>{t('relay.clashes', { n: clashes.count, names: clashes.names.slice(0, 5).join(', ') })}</span>
                                        <Segmented block label={t('relay.clashSide')} value={keepMine ? 'mine' : 'theirs'} disabled={busy} onChange={(side) => onSide(side === 'mine')} options={[{ value: 'mine', label: t('relay.mine') }, { value: 'theirs', label: t('relay.theirs') }]} />
                                    </div>
                                </div>
                            ) : null}
                        </>
                    ),
                    actions: <>{main('relay.combine', 'accept')}{asCopy}</>,
                };
            case 'choose':
                return {
                    title: 'relay.chooseTitle', tone: 'warn', showChanges: true,
                    text: <p>{t(decision.because === 'no-base' ? 'relay.chooseNoBase' : 'relay.chooseDiverged')} {t('relay.chooseKept')}</p>,
                    actions: <>{main('relay.replace', 'replace')}{asCopy}<Button block variant="ghost" onClick={onClose}>{t('relay.keepMine')}</Button></>,
                };
            case 'copy':
                return {
                    title: 'relay.copyTitle', tone: decision.because === 'other-key' ? 'danger' : 'warn',
                    text: <p>{decision.because === 'unsigned' ? t('relay.copyUnsigned')
                        : decision.because === 'other-key' ? t('relay.copyOtherKey', { old: pinned, new: print })
                            : decision.because === 'not-admin' ? t('relay.copyNotAdmin', { key: print })
                                : t('relay.copyFuture', { time: time(new Date(Math.min(bundle.revision, 8.64e15)).toISOString()) })}</p>,
                    actions: <>{asCopy}<Button block variant="ghost" data-autofocus onClick={onClose}>{t('common.cancel')}</Button></>,
                };
        }
    };
    const { title, tone, text, actions, showChanges } = parts();
    // Taking it over ties this plan to the key: say so whenever none is remembered yet.
    const firstKey = bundle.seal && !offer.pinned && ['new', 'update', 'merge', 'choose'].includes(decision.kind);
    const needsOpening = offer.openFirst && ['update', 'merge', 'choose'].includes(decision.kind);
    // The plan itself brings nothing here, what came with it may.
    const extrasAlone = extras?.useful && (['same', 'older', 'copy'].includes(decision.kind) || needsOpening);
    return (
        <div className="stack" data-testid="relay-offer" data-decision={decision.kind}>
            <h3 className={`relay-verdict relay-verdict--${tone}`}>{tone === 'ok' ? <CheckCircle2 size={22} aria-hidden /> : <AlertTriangle size={22} aria-hidden />} {t(title)}</h3>
            <Head bundle={bundle} />
            {showChanges && changes ? <Changes changes={changes} /> : decision.kind === 'new' || decision.kind === 'copy' ? <p className="num">{t('relay.objects', { n: bundle.project.elements.length })}</p> : null}
            {text}
            {extras ? <ExtrasList extras={extras} /> : null}
            {firstKey ? <p className="notice" data-testid="relay-first-key"><KeyRound size={18} /> <span>{t('relay.firstKey', { key: print })}</span></p> : null}
            {decision.kind === 'older' || decision.kind === 'same' ? null : <MissingNote missing={extras?.map ? { ...offer.missing, area: false } : offer.missing} />}
            {needsOpening ? <p className="notice">{t('relay.openFirst')}</p> : null}
            {extrasAlone ? <Button block variant={decision.kind === 'copy' ? 'secondary' : 'primary'} disabled={busy} onClick={onExtras} data-testid="relay-extras-take"><CheckCircle2 size={20} /> {t(busy ? 'relay.groundChecking' : 'relay.xTake')}</Button> : null}
            <div className="relay-actions">{needsOpening && offer.projectId ? <Button block variant="primary" data-autofocus onClick={() => onOpen(offer.projectId!)}>{t('relay.openPlan')}</Button> : actions}</div>
        </div>
    );
}

/* ------------------------------------------------------------------ dialog */

async function goTo(projectId: string): Promise<void> {
    if (useProject.getState().project?.id === projectId) {
        return;
    }
    if (useRoute.getState().route.name === 'workspace' && !(await closeProject())) {
        throw new Error('relay-storage');
    }
    await openProject(projectId);
}

/** «Empfangen»: scan (or open a file), show what it is and what it changes, take it over. */
export function ReceiveDialog() {
    const t = useT();
    const payload = useDialogs((state) => state.payload as ReceivePayload | null);
    const hide = useDialogs((state) => state.hide);
    const [view, setView] = useState<View>({ name: 'ready' });
    const focus = useViewFocus(view.name);
    const [busy, setBusy] = useState(false);
    const [keepMine, setKeepMine] = useState(true);

    const fail = (error: unknown) => {
        console.warn('relay: receive', error);
        setView({ name: 'error', text: relayErrorText(error) });
    };
    const offerFor = async (bundle: Bundle, mine: boolean, extras: ExtrasOffer | null) => {
        const offer = await makeOffer(bundle, mine);
        setKeepMine(mine);
        setView({
            name: 'offer', offer, extras,
            print: bundle.seal ? await fingerprint(offer.decision.kind === 'copy' && offer.decision.because === 'not-admin' ? bundle.seal.signer : bundle.seal.root) : '',
            pinned: offer.pinned ? await fingerprint(offer.pinned) : '',
        });
    };
    const rosterReceived = async (root: Uint8Array, roster: Roster) => {
        const { admin, firstKey } = await acceptRoster(root, roster);
        const result = t(admin ? 'relay.rosterYes' : 'relay.rosterNo');
        setView({ name: 'info', ok: admin, text: firstKey ? `${result} ${t('relay.firstKey', { key: await fingerprint(root) })}` : result });
    };
    const read = async (bytes: Uint8Array) => {
        setView({ name: 'reading' });
        try {
            const received = await openReceived(bytes);
            if (received.kind === 'plan') {
                await offerFor(received, true, null);
            } else if (received.kind === 'pack') {
                const extras = await lookAtExtras(received);
                await (received.plan ? offerFor(received.plan, true, extras) : setView({ name: 'extras', extras }));
            } else if (received.kind === 'roster') {
                await rosterReceived(received.root, received.roster);
            } else if (received.kind === 'terrain') {
                const area = await findTerrainArea(received.head);
                setView(area ? { name: 'ground', parcel: received, area, have: await hasAsFine(area, received.head) } : { name: 'info', ok: false, text: t('relay.groundNoArea', { name: received.head.name }) });
            } else {
                const project = useProject.getState().project;
                const owner = project && (await sendState(project.id)).role === 'owner';
                const own = sameBytes((await existingKey())?.publicKey, received.key);
                setView({ name: 'key', key: received.key, person: received.name || t('relay.unnamed'), print: await fingerprint(received.key), plan: owner && !own ? { id: project.id, name: project.name } : null });
            }
        } catch (error) {
            fail(error);
        }
    };
    const readFile = async (file: File) => {
        // An ordinary plan or map file: the import dialog knows those.
        if (!(await isRelayFile(file))) {
            showDialog('import', { file });
            return;
        }
        if (file.size > MAX_PAYLOAD) {
            fail(new Error('relay-too-large'));
            return;
        }
        await read(new Uint8Array(await file.arrayBuffer()));
    };
    useEffect(() => {
        if (payload?.file) {
            void readFile(payload.file).catch(fail);
            return;
        }
        // Allowed before: no extra tap. Otherwise the browser's question follows the button.
        void navigator.permissions?.query({ name: 'camera' as PermissionName })
            .then((permission) => permission.state === 'granted' && setView((now) => (now.name === 'ready' ? { name: 'scan' } : now))).catch(() => undefined);
        // Only the file handed over on opening.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [payload]);

    const guarded = (work: () => Promise<void>) => {
        if (busy) {
            return;
        }
        setBusy(true);
        void work().catch(fail).finally(() => setBusy(false));
    };
    const storedNames = (taken: ExtrasTaken) => [taken.map ? t('relay.partMap') : '', taken.ground ? t('relay.partGround') : ''].filter(Boolean).join(', ');
    const onlyExtras = (extras: ExtrasOffer) => guarded(async () => {
        const taken = await takeExtras(extras);
        setView({ name: 'info', ok: true, text: taken.map || taken.ground ? t('relay.xDone', { names: storedNames(taken) }) : t('relay.xNothing') });
    });
    const apply = (offer: Offer, mode: ApplyMode, extras: ExtrasOffer | null) => guarded(async () => {
        let taken: ExtrasTaken | null = null;
        let failed: string | null = null;
        try {
            // First, so the plan opens on its map.
            taken = extras?.useful ? await takeExtras(extras) : null;
        } catch (error) {
            // The plan matters most: it is taken over all the same.
            console.warn('relay: extras', error);
            failed = relayErrorText(error);
        }
        const applied = await applyBundle(offer.bundle, mode, keepMine);
        // A new plan opens at once; an update of a closed plan opens too, so the result is on screen.
        await goTo(applied.projectId);
        setView({ name: 'done', bundle: offer.bundle, applied, taken, failed, missing: extras?.map && !failed ? { ...offer.missing, area: false } : offer.missing });
    });
    const pick = async () => {
        const file = await pickFile(isIos() ? '' : '.txt,.astac,text/plain');
        if (file) {
            await readFile(file);
        }
    };
    const filePick = <Button block onClick={() => void pick().catch(fail)} data-testid="relay-open-file"><FileUp size={18} /> {t('relay.pickFile')}</Button>;
    const scan = (key: StringKey) => <Button block variant="primary" data-autofocus onClick={() => setView({ name: 'scan' })} data-testid="relay-start"><Video size={20} /> {t(key)}</Button>;

    const body = () => {
        switch (view.name) {
            case 'ready':
                return (
                    <>
                        <div className="relay-idle" aria-hidden><ScanLine size={56} strokeWidth={1.25} /></div>
                        <p>{t('relay.startHint')}</p>
                        <div className="relay-actions">{scan('relay.start')}{filePick}</div>
                    </>
                );
            case 'scan':
                return <Scanner onPayload={(bytes) => void read(bytes)} onProblem={(problem) => setView({ name: 'camera', problem })} />;
            case 'camera':
                return (
                    <>
                        <p className="notice notice--warn" role="alert" data-testid="relay-camera-problem"><AlertTriangle size={18} /> <span>{t(PROBLEM[view.problem])}</span></p>
                        <div className="relay-actions">{scan('relay.start')}{filePick}</div>
                    </>
                );
            case 'reading':
                return <p className="dialog__lead" role="status">{t('relay.reading')}</p>;
            case 'error':
                return (
                    <>
                        <p className="notice notice--danger" role="alert" data-testid="relay-error"><AlertTriangle size={18} /> <span>{view.text}</span></p>
                        <div className="relay-actions">{scan('relay.again')}{filePick}</div>
                    </>
                );
            case 'offer':
                return <OfferView
                    offer={view.offer} extras={view.extras} onExtras={() => onlyExtras(view.extras!)} print={view.print} pinned={view.pinned} busy={busy} keepMine={keepMine} onClose={hide}
                    onSide={(mine) => guarded(() => offerFor(view.offer.bundle, mine, view.extras))}
                    onApply={(mode) => apply(view.offer, mode, view.extras)}
                    onOpen={(id) => guarded(async () => {
                        await goTo(id);
                        await offerFor(view.offer.bundle, keepMine, view.extras);
                    })}
                />;
            case 'done':
                return (
                    <div className="stack" data-testid="relay-done">
                        <h3 className="relay-verdict relay-verdict--ok" role="status"><CheckCircle2 size={22} aria-hidden /> {t('relay.doneTitle')}</h3>
                        <Head bundle={view.bundle} />
                        {view.applied.changes ? <Changes changes={view.applied.changes} /> : null}
                        {view.applied.backup ? <p className="notice">{t('relay.doneBackup', { name: view.applied.backup })}</p> : null}
                        {view.taken && (view.taken.map || view.taken.ground) ? <p className="notice notice--ok" data-testid="relay-extras-done"><CheckCircle2 size={18} /> <span>{t('relay.xDone', { names: storedNames(view.taken) })}</span></p> : null}
                        {view.failed ? <p className="notice notice--warn" role="alert"><AlertTriangle size={18} /> <span>{t('relay.xFailed', { why: view.failed })}</span></p> : null}
                        <MissingNote missing={view.missing} />
                        {view.applied.copy ? null : <p className="field__hint">{t('relay.donePass')}</p>}
                        <div className="relay-actions">
                            <Button block variant="primary" data-autofocus onClick={hide} data-testid="relay-close">{t('common.done')}</Button>
                            {view.applied.copy ? null : <Button block onClick={() => showDialog('share')} data-testid="relay-pass-on"><QrCode size={18} /> {t('relay.send')}</Button>}
                        </div>
                    </div>
                );
            case 'key':
                return (
                    <div className="stack" data-testid="relay-key">
                        <h3 className="relay-verdict"><KeyRound size={22} aria-hidden /> {t('relay.keyTitle', { name: view.person })}</h3>
                        <p className="relay-print num">{view.print}</p>
                        <p>{view.plan ? t('relay.keyAsk', { name: view.person, plan: view.plan.name }) : t('relay.keyNotOwner')}</p>
                        <div className="relay-actions">
                            {view.plan ? <Button block variant="primary" disabled={busy} data-testid="relay-key-confirm" onClick={() => guarded(async () => {
                                const { plan, key, person } = view;
                                try {
                                    const roster = await addAdmin(plan!.id, key, person.slice(0, 40));
                                    setView({ name: 'roster', bytes: packRoster((await existingKey())!.publicKey, roster), person, plan: plan!.name });
                                } catch (error) {
                                    if ((error as Error)?.message !== 'relay-too-many') {
                                        throw error;
                                    }
                                    setView({ name: 'error', text: t('relay.tooManyAdmins', { n: MAX_ADMINS }) });
                                }
                            })}><ShieldCheck size={20} /> {t('relay.keyConfirm')}</Button> : null}
                            <Button block onClick={hide}>{t('common.cancel')}</Button>
                        </div>
                    </div>
                );
            case 'roster':
                return (
                    <>
                        <CodeView bytes={view.bytes} label={t('relay.rosterTitle', { plan: view.plan })} />
                        <p>{t('relay.rosterShow', { name: view.person })}</p>
                        <Button block variant="primary" onClick={hide}>{t('common.done')}</Button>
                    </>
                );
            case 'extras':
                return (
                    <div className="stack" data-testid="relay-extras-only">
                        <h3 className="relay-verdict relay-verdict--ok"><MapIcon size={22} aria-hidden /> {t('relay.xOnlyTitle')}</h3>
                        <strong>{view.extras.area?.head.name ?? view.extras.terrain?.head.name}</strong>
                        <ExtrasList extras={view.extras} />
                        <div className="relay-actions">
                            {view.extras.useful ? <Button block variant="primary" disabled={busy} data-autofocus onClick={() => onlyExtras(view.extras)} data-testid="relay-extras-take"><CheckCircle2 size={20} /> {t(busy ? 'relay.groundChecking' : 'relay.groundTake')}</Button> : null}
                            <Button block disabled={busy} onClick={hide}>{t(view.extras.useful ? 'common.cancel' : 'common.done')}</Button>
                        </div>
                    </div>
                );
            case 'ground':
                return (
                    <div className="stack" data-testid="relay-ground">
                        <h3 className="relay-verdict relay-verdict--ok"><Mountain size={22} aria-hidden /> {t('relay.groundOf', { name: view.area.name })}</h3>
                        <p className="num">{t('relay.groundFacts', { m: gridSpacing(view.parcel.head), size: formatBytes(view.parcel.data.length) })}</p>
                        <p>{t(view.have ? 'relay.groundHave' : 'relay.groundCheck')}</p>
                        <div className="relay-actions">
                            <Button block variant="primary" disabled={busy} data-autofocus data-testid="relay-ground-take" onClick={() => guarded(async () => {
                                await takeTerrain(view.area, view.parcel);
                                setView({ name: 'groundDone', area: view.area });
                            })}><CheckCircle2 size={20} /> {t(busy ? 'relay.groundChecking' : 'relay.groundTake')}</Button>
                            <Button block disabled={busy} onClick={hide}>{t('common.cancel')}</Button>
                        </div>
                    </div>
                );
            case 'groundDone':
                return (
                    <div className="stack" data-testid="relay-ground-done">
                        <p className="notice notice--ok" role="status"><CheckCircle2 size={18} /> <span>{t('relay.groundDone', { name: view.area.name })}</span></p>
                        <div className="relay-actions">
                            <Button block variant="primary" data-autofocus onClick={hide}>{t('common.done')}</Button>
                            <Button block onClick={() => showDialog('share', { terrain: { id: view.area.id, name: view.area.name, bounds: view.area.bounds } })}><QrCode size={18} /> {t('relay.groundSend')}</Button>
                        </div>
                    </div>
                );
            case 'info':
                return (
                    <>
                        <p className={`notice notice--${view.ok ? 'ok' : 'warn'}`} role="status" data-testid="relay-info">{view.ok ? <ShieldCheck size={18} /> : <AlertTriangle size={18} />} <span>{view.text}</span></p>
                        <Button block variant="primary" data-autofocus onClick={hide}>{t('common.done')}</Button>
                    </>
                );
        }
    };
    return (
        <Dialog open onClose={hide} title={view.name === 'roster' ? t('relay.rosterTitle', { plan: view.plan }) : t('relay.receiveTitle')}>
            <div className="relay" data-view={view.name} ref={focus}>{body()}</div>
        </Dialog>
    );
}
