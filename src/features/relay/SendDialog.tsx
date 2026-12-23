import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, FileUp, KeyRound, ScanLine, ShieldCheck, ShieldOff, Trash2 } from 'lucide-react';
import { useT, formatDateTime, relativeTime } from '../../i18n';
import { showDialog, useDialogs } from '../../core/store/dialogs';
import { usePrefs } from '../../core/store/prefs';
import { useProject } from '../../core/store/project';
import { useUi, toast } from '../../core/store/ui';
import { shareFile } from '../../core/files/save';
import { existingKey, fingerprint, ownName, sameBytes } from '../../core/relay/keys';
import { claimPlan, myKeyCode, prepareSend, removeAdmin, sendState, type SendState } from '../../core/relay/send';
import { relayFile } from '../../core/relay/file';
import { MAX_PLAN, type Bundle } from '../../core/relay/bundle';
import { Button, Dialog, Field, IconButton } from '../../ui/components';
import { CodeView } from './CodeView';
import { PartsPicker, useParts } from './SendParts';
import { SendTerrain, type TerrainArea } from './SendTerrain';
import { relayErrorText } from './errors';
import { useViewFocus } from './useViewFocus';

type View =
    | { name: 'loading' }
    | { name: 'claim' }
    | { name: 'plan'; bundle: Bundle; state: SendState; mine: boolean }
    | { name: 'key'; bytes: Uint8Array; print: string }
    | { name: 'error'; text: string };

export interface SendPayload {
    projectId?: string;
    /** Pass on the ground of this area instead of a plan. */
    terrain?: TerrainArea;
}

function Claim({ onYes, onNo }: { onYes: () => void; onNo: () => void }) {
    const t = useT();
    const stored = usePrefs((state) => state.displayName);
    const [name, setName] = useState(stored);
    return (
        <form className="stack" onSubmit={(event) => {
            event.preventDefault();
            usePrefs.getState().set({ displayName: name.trim().slice(0, 40) });
            onYes();
        }}>
            <h3 className="relay-headline">{t('relay.claimTitle')}</h3>
            <p className="dialog__lead">{t('relay.claimText')}</p>
            <Field label={t('relay.name')}>
                <input className="input" value={name} maxLength={40} autoComplete="nickname" onChange={(event) => setName(event.target.value)} />
            </Field>
            <Button variant="primary" block type="submit" data-autofocus data-testid="relay-claim"><ShieldCheck size={20} /> {t('relay.claimYes')}</Button>
            <Button block onClick={onNo} data-testid="relay-claim-no">{t('relay.claimNo')}</Button>
            <p className="field__hint">{t('relay.claimOther')}</p>
        </form>
    );
}

function Admins({ state, onChanged, onKey }: { state: SendState; onChanged: () => void; onKey: () => void }) {
    const t = useT();
    const [name, setName] = useState(ownName());
    if (state.role === 'owner') {
        const admins = state.roster?.admins ?? [];
        return (
            <details className="relay-more" data-testid="relay-admins">
                <summary><KeyRound size={18} aria-hidden /> {t('relay.admins')}</summary>
                <div className="stack">
                    <p className="field__hint">{t('relay.adminsHint')}</p>
                    {admins.length === 0 ? <p className="field__hint">{t('relay.adminsNone')}</p> : (
                        <ul className="relay-admins">
                            {admins.map((admin) => {
                                const name = admin.name || t('relay.unnamed');
                                return (
                                    <li key={admin.key.join()}>
                                        <span>{name}</span>
                                        <IconButton label={t('relay.removeAdmin', { name })} tipPos="left" onClick={() => void removeAdmin(state.local.projectId, admin.key).then(() => {
                                            toast(t('relay.removeNote'), { tone: 'warn' });
                                            onChanged();
                                        })}><Trash2 size={18} /></IconButton>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                    <Button onClick={() => showDialog('qrReceive')}><ScanLine size={18} /> {t('relay.scanKey')}</Button>
                </div>
            </details>
        );
    }
    return state.needsConfirmation || state.role === 'forward' ? (
        <details className="relay-more" open={state.needsConfirmation || undefined}>
            <summary><KeyRound size={18} aria-hidden /> {t('relay.myKey')}</summary>
            <form className="stack" onSubmit={(event) => {
                event.preventDefault();
                usePrefs.getState().set({ displayName: name.trim().slice(0, 40) });
                onKey();
            }}>
                <p className="field__hint">{t('relay.unsignedAdmin')}</p>
                <Field label={t('relay.name')}>
                    <input className="input" value={name} maxLength={40} required pattern=".*\S.*" autoComplete="nickname" onChange={(event) => setName(event.target.value)} />
                </Field>
                <Button type="submit" data-testid="relay-show-key"><KeyRound size={18} /> {t('relay.showKey')}</Button>
            </form>
        </details>
    ) : null;
}

export function SendDialog() {
    const terrain = useDialogs((state) => (state.payload as SendPayload | null)?.terrain);
    const hide = useDialogs((state) => state.hide);
    return terrain ? <SendTerrain area={terrain} onClose={hide} /> : <SendPlan />;
}

/** «Weitergeben»: the newest signed state of the plan as a moving code. */
function SendPlan() {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const payload = useDialogs((state) => state.payload as SendPayload | null);
    const hide = useDialogs((state) => state.hide);
    const openId = useProject((state) => state.project?.id);
    const streamer = useUi((state) => state.streamer);
    const projectId = payload?.projectId ?? openId;
    const [view, setView] = useState<View>({ name: 'loading' });
    const focus = useViewFocus(view.name);
    const parts = useParts(view.name === 'plan' && view.bundle.bytes.length <= MAX_PLAN ? view.bundle : null);

    const fail = (error: unknown) => {
        console.warn('relay: send', error);
        setView({ name: 'error', text: relayErrorText(error) });
    };
    const showPlan = useCallback(async () => {
        const { bundle, state } = await prepareSend(projectId);
        const key = await existingKey();
        setView({ name: 'plan', bundle, state, mine: sameBytes(bundle.seal?.signer, key?.publicKey) });
    }, [projectId]);
    // The plan as it is at this moment: edits made meanwhile do not disturb a running transfer.
    useEffect(() => {
        void sendState(projectId).then((state) => (state.role === 'claim' ? setView({ name: 'claim' }) : showPlan())).catch(fail);
    }, [projectId, showPlan]);

    const showKey = () => void (async () => {
        // The first time this creates the key, so it comes before reading it.
        const bytes = await myKeyCode();
        const key = await existingKey();
        setView({ name: 'key', bytes, print: await fingerprint(key!.publicKey) });
    })().catch(fail);

    const asFile = async (bundle: Bundle, bytes: Uint8Array) => {
        const { blob, filename } = relayFile(bytes, bundle.project);
        const how = await shareFile(blob, filename, bundle.project.name);
        if (how !== 'cancelled') {
            toast(t(how === 'shared' ? 'relay.fileSent' : how === 'refused' ? 'relay.shareRefused' : 'relay.fileSaved'), { tone: how === 'refused' ? 'warn' : 'ok' });
        }
    };

    const body = () => {
        if (streamer !== 'off') {
            return <p className="notice notice--warn"><ShieldOff size={18} /> {t('relay.streamer')}</p>;
        }
        switch (view.name) {
            case 'loading':
                return <p className="dialog__lead" role="status">{t('relay.preparing')}</p>;
            case 'error':
                return <p className="notice notice--danger" role="alert"><AlertTriangle size={18} /> {view.text}</p>;
            case 'claim':
                return <Claim
                    onYes={() => void claimPlan(projectId).then(showPlan).catch(fail)}
                    onNo={() => void prepareSend(projectId, true).then(({ bundle, state }) => setView({ name: 'plan', bundle, state, mine: false })).catch(fail)}
                />;
            case 'key':
                return (
                    <>
                        <CodeView bytes={view.bytes} label={t('relay.myKey')} />
                        <div className="relay-facts">
                            <strong>{ownName() || t('relay.unnamed')}</strong>
                            <span className="num">{view.print}</span>
                        </div>
                        <p>{t('relay.keyFor')}</p>
                        <Button block variant="primary" onClick={() => showDialog('qrReceive')}><ScanLine size={20} /> {t('relay.scanConfirmation')}</Button>
                        <Button block onClick={() => void showPlan().catch(fail)}>{t('relay.back')}</Button>
                    </>
                );
            case 'plan': {
                const { bundle, state, mine } = view;
                const { plan, groups, ground } = parts.choice;
                const extras = groups.length > 0 || ground;
                const empty = !plan && !extras;
                const maps = bundle.project.images.map((image) => image.name);
                return (
                    <>
                        {bundle.bytes.length > MAX_PLAN
                            ? <p className="notice notice--warn"><AlertTriangle size={18} /> {t('relay.tooLarge')}</p>
                            : (
                                <>
                                    <PartsPicker parts={parts} planSize={bundle.bytes.length} />
                                    {parts.bytes ? <CodeView key={extras ? 'large' : 'plan'} large={extras} bytes={parts.bytes} label={t('relay.codeLabel', { name: bundle.project.name })} />
                                        : parts.error ? <p className="notice notice--danger" role="alert"><AlertTriangle size={18} /> {parts.error}</p>
                                            : <p className="dialog__lead" role="status">{t(empty ? 'relay.partsEmpty' : 'relay.partsPacking')}</p>}
                                </>
                            )}
                        <div className="relay-facts" data-testid="relay-facts">
                            <strong>{bundle.project.name}</strong>
                            <span className="num">{t('relay.state', { time: formatDateTime(bundle.signedAt, locale) })} <span className="muted">{t('relay.age', { age: relativeTime(bundle.signedAt, locale) })}</span></span>
                            <span>{!bundle.seal ? t('relay.unsigned') : mine ? t('relay.signedByMe') : t('relay.signedBy', { name: bundle.by || t('relay.unnamed') })}{state.role === 'forward' ? ` · ${t('relay.forwardNote')}` : ''}</span>
                        </div>
                        {state.outdated ? <p className="notice notice--warn" data-testid="relay-outdated"><AlertTriangle size={18} /> <span>{t('relay.outdated', { time: formatDateTime(bundle.signedAt, locale) })}</span></p> : null}
                        {bundle.seal ? null : <p className="notice notice--warn"><ShieldOff size={18} /> {t('relay.unsignedSend')}</p>}
                        {maps.length > 0 ? <p className="field__hint">{t('relay.mapsNotSent', { n: maps.length, names: maps.join(', ') })}</p> : null}
                        {bundle.bytes.length > MAX_PLAN ? null : <Button block disabled={!parts.bytes} onClick={() => parts.bytes && void asFile(bundle, parts.bytes)} data-testid="relay-file"><FileUp size={18} /> {t('relay.asFile')}</Button>}
                        <Admins state={state} onChanged={() => void showPlan().catch(fail)} onKey={showKey} />
                    </>
                );
            }
        }
    };
    return (
        <Dialog open onClose={hide} title={t(view.name === 'key' ? 'relay.myKey' : 'relay.sendTitle')}>
            <div className="relay" data-view={view.name} ref={focus}>{body()}</div>
        </Dialog>
    );
}
