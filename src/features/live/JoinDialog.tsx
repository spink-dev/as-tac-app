import { useEffect, useRef, useState } from 'react';
import { Radio, RotateCcw } from 'lucide-react';
import { useT } from '../../i18n';
import { showDialog, useDialogs } from '../../core/store/dialogs';
import { usePrefs } from '../../core/store/prefs';
import { Button, Dialog, Field } from '../../ui/components';
import { joinLive, preferredBackend } from '../../core/live/session';
import { currentUser, signInDevice } from '../../core/live/supabase';
import { useRoute } from '../../core/store/route';
import { toast } from '../../core/store/ui';
import { JOIN_PREFIX } from '../../core/files/link';
import { openViewLink, viewToken } from '../../core/live/viewLink';
import type { LiveError } from '../../core/live/types';
import { MyPlans, onlineError } from './Members';
import { leaveAndOpen } from './open';

const CODE = /^[A-HJ-NP-Z2-9]{8}$/;

/** Join a live plan with an 8-character invite code (typed, or from a link / QR), or open a public view link. */
export function JoinDialog() {
    const view = useDialogs((state) => (state.open === 'join' ? (state.payload as { view?: string } | null)?.view : undefined));
    return view === undefined ? <JoinWithCode /> : <OpenView key={view} token={view} />;
}

/** `#view=` links load right away: following the link was the decision. */
function OpenView({ token }: { token: string }) {
    const t = useT();
    const hide = useDialogs((state) => state.hide);
    const [loaded, setLoaded] = useState(0);
    const [error, setError] = useState<'invalid' | 'failed' | 'unsaved' | null>(token ? null : 'invalid');
    const running = useRef(false);
    const load = async () => {
        if (running.current || !token) {
            return;
        }
        running.current = true;
        setError(null);
        try {
            const opened = await openViewLink(token, setLoaded);
            const route = useRoute.getState().route;
            if (!(route.name === 'workspace' && route.projectId === opened.projectId)) {
                if (!(await leaveAndOpen(opened.projectId))) {
                    setError('unsaved');
                    return;
                }
            }
            if (useDialogs.getState().open === 'join') {
                hide();
            }
            toast(t(opened.offline ? 'online.viewOffline' : 'online.viewOpened', { name: opened.name }), { tone: opened.offline ? 'warn' : 'ok' });
        } catch (err) {
            console.warn('view link failed', err);
            setError((err as LiveError).code === 'AT005' || (err as Error).message === 'view-link' ? 'invalid' : 'failed');
        } finally {
            running.current = false;
        }
    };
    useEffect(() => {
        void load();
        // Once per link; the retry button starts it again.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return (
        <Dialog open onClose={hide} title={t('online.viewTitle')} footer={(
            <>
                <Button variant="ghost" onClick={hide}>{t('common.cancel')}</Button>
                {error === 'failed' || error === 'unsaved' ? <Button variant="primary" onClick={() => void load()}><RotateCcw size={18} /> {t('online.retry')}</Button> : null}
            </>
        )}>
            {error
                ? <p className="notice notice--danger" role="alert" data-testid="view-error">{t(error === 'invalid' ? 'online.viewInvalid' : error === 'unsaved' ? 'online.openRefused' : 'online.viewFailed')}</p>
                : <p role="status">{t('online.viewLoading', { n: loaded })}</p>}
        </Dialog>
    );
}

function JoinWithCode() {
    const t = useT();
    const open = useDialogs((state) => state.open === 'join');
    const payload = useDialogs((state) => (state.open === 'join' ? state.payload as { code?: string } | null : null));
    const hide = useDialogs((state) => state.hide);
    const displayName = usePrefs((state) => state.displayName);
    const [code, setCode] = useState('');
    const [busy, setBusy] = useState(false);
    const [loaded, setLoaded] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        if (open) {
            setCode((payload?.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8));
            setError(null);
        }
    }, [open, payload]);
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const valid = CODE.test(normalized);
    const backend = preferredBackend();

    const join = async () => {
        setBusy(true);
        setError(null);
        try {
            if (backend === 'supabase' && !(await currentUser())) {
                await signInDevice();
            }
            // Visible from the first byte: on a slow link the download can take a while.
            setLoaded(0);
            const { project, info, alreadyMember } = await joinLive(normalized, backend, setLoaded);
            if (!(await leaveAndOpen(project.id))) {
                setError(t('online.openRefused'));
                return;
            }
            hide();
            // A code never changes the role of someone who is already a member (the owner does that).
            toast(alreadyMember ? t('live.alreadyMember', { name: info.name, role: t(`live.role.${info.role}`) }) : t('live.joined', { name: info.name }), { tone: 'ok' });
        } catch (err) {
            console.warn('join failed', err);
            setError(err instanceof Error && err.message === 'invite' ? t('live.codeInvalid') : err instanceof Error && err.message === 'live-newer' ? t('live.joinNewer') : err instanceof Error && err.message === 'live-migration' ? t('live.joinMigration') : err instanceof Error && err.message === 'newer' ? t('library.errorNewer') : onlineError(err));
        } finally {
            setBusy(false);
            setLoaded(null);
        }
    };

    return (
        <Dialog open={open} onClose={hide} title={t('library.join')} footer={(
            <>
                <Button variant="ghost" onClick={hide}>{t('common.cancel')}</Button>
                <Button variant="primary" disabled={!valid || busy} onClick={() => void join()} data-testid="join-submit"><Radio size={18} /> {t('live.join')}</Button>
            </>
        )}>
            <form className="stack" onSubmit={(event) => {
                event.preventDefault();
                if (valid && !busy) {
                    void join();
                }
            }}>
                <p className="dialog__lead">{t('live.joinLead')}</p>
                <Field label={t('live.joinCode')}>
                    <input className="input input--code data" value={code} autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} maxLength={300}
                        placeholder="ABCD 2345" aria-invalid={code.length > 0 && !valid} data-testid="join-code"
                        onChange={(event) => {
                            // An installed app gets links by pasting: they open in the browser otherwise.
                            const text = event.target.value;
                            const token = viewToken(text);
                            const at = text.indexOf(JOIN_PREFIX);
                            if (token) {
                                showDialog('join', { view: token });
                            } else {
                                setCode((at >= 0 ? text.slice(at + JOIN_PREFIX.length) : text).toUpperCase().slice(0, 9));
                            }
                        }} />
                </Field>
                <p className="field__hint">{t('online.pasteHint')}</p>
                <Field label={t('live.displayName')}>
                    <input className="input" maxLength={40} value={displayName} placeholder={t('live.anonymous')} onChange={(event) => usePrefs.getState().set({ displayName: event.target.value })} />
                </Field>
                {backend === 'loopback' ? <p className="field__hint">{t('live.notConfigured')}</p> : null}
                {busy && loaded !== null ? <p className="field__hint" role="status" data-testid="join-progress">{t('live.joinProgress', { n: loaded })}</p> : null}
                {error ? <p className="notice notice--danger" role="alert">{error}</p> : null}
                <p className="field__hint">{t('live.gpsNever')}</p>
            </form>
            {open ? <MyPlans onOpened={hide} /> : null}
        </Dialog>
    );
}
