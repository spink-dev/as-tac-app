import { useEffect, useState } from 'react';
import { Copy, Download, KeyRound, LogIn, Radio, Send, Unplug, UserPlus } from 'lucide-react';
import { formatBytes, formatTime, useT } from '../../i18n';
import { useLive } from '../../core/live/state';
import { usePrefs } from '../../core/store/prefs';
import { UpdateAction } from '../update/Update';
import { usePwa } from '../../core/pwa';
import { useProject } from '../../core/store/project';
import { toast, useUi } from '../../core/store/ui';
import { showDialog } from '../../core/store/dialogs';
import { Button, Empty, Field, Segmented } from '../../ui/components';
import { createInvite, goLive, loadPictures, myClientId, retryNow, sendChat, unlinkLive } from '../../core/live/session';
import { currentUser, mayCreatePlans, sendMagicLink, supabaseConfigured, unlockLive } from '../../core/live/supabase';
import { Conflicts } from './Conflicts';
import { History } from './History';
import { Members, useLiveAdmin } from './Members';
import { ViewLink } from './ViewLink';
import { registerPanel } from '../panels/registry';
import { QrSvg, appBaseUrl } from '../share/SharePanel';
import { JOIN_PREFIX } from '../../core/files/link';

function NotLive() {
    const t = useT();
    const readOnly = useProject((state) => state.readOnly);
    const displayName = usePrefs((state) => state.displayName);
    const [user, setUser] = useState<{ id: string; email: string | null; anonymous: boolean } | null>(null);
    const [email, setEmail] = useState('');
    const [key, setKey] = useState('');
    const [may, setMay] = useState<boolean | 'checking'>('checking');
    const [busy, setBusy] = useState(false);
    const configured = supabaseConfigured();
    const error = useLive((state) => state.error);
    useEffect(() => {
        if (configured) {
            void currentUser().then(async (next) => {
                setUser(next);
                // Unreachable: offer the start anyway, the server decides then.
                setMay(next ? await mayCreatePlans().catch(() => true) : false);
            }).catch(() => setUser(null));
        }
    }, [configured]);
    const run = async (fn: () => Promise<void>) => {
        setBusy(true);
        try {
            await fn();
        } catch (reason) {
            console.warn('live action failed', reason);
            const code = (reason as { code?: string } | null)?.code;
            if (code === 'AT007') {
                setMay(false);
            }
            toast(code === 'AT007' ? t('live.keyInvalid') : code === 'AT008' ? t('live.keyUsedUp') : reason instanceof Error && reason.message === 'newer' ? t('library.errorNewer') : t('live.failed'), { tone: 'danger' });
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className="stack">
            <p className="field__hint">{t('live.lead')}</p>
            {error === 'other-account' ? <p className="notice notice--warn">{t('live.otherAccount')}</p> : null}
            {error === 'removed' || error === 'ended' ? <p className="notice notice--warn" role="status" data-testid="live-ended">{t(error === 'ended' ? 'live.endedByOwner' : 'live.removed')}</p> : null}
            <Conflicts />
            <Field label={t('live.displayName')}>
                <input className="input" maxLength={40} value={displayName} placeholder={t('live.anonymous')} onChange={(event) => usePrefs.getState().set({ displayName: event.target.value })} />
            </Field>
            {configured ? (
                <>
                    {user ? <p className="field__hint">{user.email ? t('live.signedInAs', { email: user.email }) : t('live.anonymousDevice')}</p> : null}
                    {user && may ? (
                        <Button variant="primary" disabled={busy || may === 'checking' || Boolean(readOnly)} onClick={() => void run(() => goLive('supabase'))} data-testid="go-live"><Radio size={18} /> {t('live.start')}</Button>
                    ) : (
                        <>
                            <p className="field__hint">{t('live.keyLead')}</p>
                            <form className="stack" onSubmit={(event) => {
                                event.preventDefault();
                                void run(async () => {
                                    await unlockLive(key);
                                    setKey('');
                                    setMay(true);
                                    setUser(await currentUser());
                                    toast(t('live.unlocked'), { tone: 'ok' });
                                });
                            }}>
                                <Field label={t('live.key')}>
                                    <input className="input data" type="password" autoComplete="off" spellCheck={false} maxLength={100} value={key} data-testid="live-key" onChange={(event) => setKey(event.target.value)} />
                                </Field>
                                <Button type="submit" variant="primary" disabled={busy || !key.trim()} data-testid="live-unlock"><KeyRound size={18} /> {t('live.unlock')}</Button>
                            </form>
                            <Button onClick={() => showDialog('join')} data-testid="live-join"><LogIn size={18} /> {t('library.join')}</Button>
                        </>
                    )}
                    {user ? null : (
                        <>
                            <form className="row-gap" onSubmit={(event) => {
                                event.preventDefault();
                                void run(async () => {
                                    await sendMagicLink(email.trim());
                                    toast(t('live.linkSent', { email: email.trim() }), { tone: 'ok' });
                                });
                            }}>
                                <input className="input" type="email" required value={email} placeholder={t('live.email')} aria-label={t('live.email')} onChange={(event) => setEmail(event.target.value)} />
                                <Button type="submit" disabled={busy || !email.includes('@')}>{t('live.sendLink')}</Button>
                            </form>
                            <p className="field__hint">{t('live.accountHint')}</p>
                        </>
                    )}
                </>
            ) : (
                <>
                    <p className="notice">{t('live.notConfigured')}</p>
                    <Button variant="primary" disabled={busy || Boolean(readOnly)} onClick={() => void run(() => goLive('loopback'))} data-testid="go-live"><Radio size={18} /> {t('live.startLocal')}</Button>
                </>
            )}
            <p className="field__hint">{t('live.gpsNever')} {t('live.imagesNote')}</p>
        </div>
    );
}

function Invite() {
    const t = useT();
    const [role, setRole] = useState<'viewer' | 'admin'>('viewer');
    const [code, setCode] = useState<string | null>(null);
    const streamer = useUi((state) => state.streamer);
    // Only the owner hands out admin rights (enforced by the server as well).
    const owner = useLive((state) => state.role) === 'owner';
    const link = code ? `${appBaseUrl()}${JOIN_PREFIX}${code}` : null;
    if (streamer !== 'off') {
        // An invite code on a stream would let any viewer join the plan.
        return (
            <section className="section">
                <div className="section__title">{t('live.invite')}</div>
                <p className="notice">{t('live.inviteStreamer')}</p>
            </section>
        );
    }
    return (
        <section className="section">
            <div className="section__title">{t('live.invite')}</div>
            {owner ? (
                <Segmented block value={role} onChange={(value) => {
                    setRole(value);
                    setCode(null);
                }} options={[{ value: 'viewer', label: t('live.inviteViewer') }, { value: 'admin', label: t('live.inviteAdmin') }]} />
            ) : null}
            {code && link ? (
                <div className="invite">
                    <strong>{t(role === 'admin' ? 'live.inviteForAdmin' : 'live.inviteForViewer')}</strong>
                    <Button variant="primary" block onClick={() => void navigator.clipboard?.writeText(link).then(() => toast(t('share.linkCopied'), { tone: 'ok' }))} data-testid="invite-copy"><Copy size={18} /> {t('share.copyLink')}</Button>
                    <span className="invite__code data" data-testid="invite-code">{code.slice(0, 4)} {code.slice(4)}</span>
                    <p className="field__hint">{t(role === 'admin' ? 'live.inviteAdminHint' : 'live.inviteHint')}</p>
                    <details className="relay-more" open={role === 'viewer' || undefined}>
                        <summary>{t('live.inviteQr')}</summary>
                        <QrSvg text={link} label={t('live.inviteCode')} />
                    </details>
                </div>
            ) : (
                <Button onClick={async () => {
                    try {
                        setCode(await createInvite(owner ? role : 'viewer'));
                    } catch {
                        toast(t('live.failed'), { tone: 'danger' });
                    }
                }} data-testid="create-invite"><UserPlus size={18} /> {t('live.inviteCreate')}</Button>
            )}
        </section>
    );
}

function Chat() {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const chat = useLive((state) => state.chat);
    const [text, setText] = useState('');
    useEffect(() => {
        useLive.setState({ unread: 0 });
    }, [chat.length]);
    return (
        <section className="section">
            <div className="section__title">{t('live.chat')}</div>
            {chat.length === 0 ? <Empty>{t('live.chatEmpty')}</Empty> : (
                <ol className="chat" aria-live="polite">
                    {chat.slice(-50).map((message) => (
                        <li key={message.id} className="chat__msg">
                            <span className="chat__meta"><strong>{message.authorName || t('live.anonymous')}</strong> <time className="num">{formatTime(message.createdAt, locale)}</time></span>
                            <span className="chat__body">{message.body}</span>
                        </li>
                    ))}
                </ol>
            )}
            <form className="row-gap" onSubmit={(event) => {
                event.preventDefault();
                const body = text.trim();
                if (body) {
                    setText('');
                    void sendChat(body).catch(() => toast(t('live.failed'), { tone: 'danger' }));
                }
            }}>
                <input className="input" maxLength={1000} value={text} placeholder={t('live.chatPlaceholder')} aria-label={t('live.chatPlaceholder')} onChange={(event) => setText(event.target.value)} />
                <Button type="submit" variant="primary" disabled={!text.trim()} aria-label={t('live.chatSend')}><Send size={18} /></Button>
            </form>
        </section>
    );
}

/** Pictures waiting (data saver, or still on their way) and pictures moving right now. */
function Pictures() {
    const t = useT();
    const missing = useLive((state) => state.missing);
    const transfers = useLive((state) => state.transfers);
    const moving = Object.values(transfers);
    if (missing.length === 0 && moving.length === 0) {
        return null;
    }
    const percent = (done: number, total: number | null) => (total ? `${Math.round((done / total) * 100)} %` : formatBytes(done));
    return (
        <section className="section" data-testid="live-pictures">
            {moving.map((transfer, i) => (
                <p key={i} className="field__hint num">{transfer.dir === 'up' ? t('live.uploading', { p: percent(transfer.done, transfer.total) }) : t('live.downloading', { p: percent(transfer.done, transfer.total) })}</p>
            ))}
            {missing.length > 0 ? (
                <div className="notice">
                    <p>{t('live.picturesMissing', { n: missing.length })}</p>
                    <Button small onClick={() => loadPictures()} disabled={moving.some((transfer) => transfer.dir === 'down')} data-testid="load-pictures"><Download size={16} /> {t('live.loadPictures')}</Button>
                </div>
            ) : null}
        </section>
    );
}

export function LivePanel() {
    const t = useT();
    const status = useLive((state) => state.status);
    const role = useLive((state) => state.role);
    const backend = useLive((state) => state.backend);
    const presence = useLive((state) => state.presence);
    const queued = useLive((state) => state.queued);
    const receiving = useLive((state) => state.receiving);
    const trouble = useLive((state) => state.trouble);
    const editing = useLive((state) => state.editing);
    const leaderId = useLive((state) => state.leaderId);
    const outdated = useLive((state) => state.outdated);
    const updateStatus = usePwa((state) => state.status);
    const project = useProject((state) => state.project);
    const members = useLiveAdmin() !== null;
    const [confirmStop, setConfirmStop] = useState(false);
    if (!project) {
        return null;
    }
    if (status === 'off') {
        return <NotLive />;
    }
    const me = myClientId();
    const stop = () => {
        // Unsent changes then stay on this device only: ask once more first.
        if (queued > 0 && !confirmStop) {
            setConfirmStop(true);
            return;
        }
        setConfirmStop(false);
        void unlinkLive(project.id).then(() => {
            toast(t('live.left'));
            useUi.getState().openPanel(null);
        });
    };
    /** Names of the objects somebody works on. */
    const namesOf = (ids: string[]) => {
        const items: { id: string; label?: string; name?: string; text?: string }[] = [...project.elements, ...project.teams, ...project.images, ...project.phases, ...project.layers];
        return items.filter((item) => ids.includes(item.id)).map((item) => item.label || item.name || item.text).filter(Boolean).slice(0, 2).join(', ');
    };
    const admin = role === 'owner' || role === 'admin';
    return (
        <div className="stack" data-testid="live-panel">
            <div className="live-status">
                <span className={`live-dot live-dot--${trouble ? 'offline' : status}`} aria-hidden />
                <strong data-testid="live-status">{trouble ? t('live.heldQueued', { n: queued })
                    : receiving !== null ? t('live.receiving', { n: receiving })
                    : status === 'online' || status === 'limited' ? (queued > 0 ? t('live.sending', { n: queued }) : status === 'limited' ? t('live.limited') : t('live.synced'))
                        : status === 'connecting' ? t('live.connecting') : t('live.offlineQueued', { n: queued })}</strong>
                <span className="spacer" />
                <span className="badge">{role ? t(`live.role.${role}`) : ''}</span>
                {backend === 'loopback' ? <span className="badge badge--warn">{t('live.testMode')}</span> : null}
            </div>
            {outdated !== null ? (
                <div className="notice notice--warn update-banner" role="status" data-testid="live-outdated">
                    <span className="spacer">
                        {t(role === 'viewer' ? 'live.outdatedViewer' : 'live.outdated')}
                        {updateStatus === 'current' && role !== 'viewer' ? ` ${t('live.outdatedNoUpdate')}` : ''}
                    </span>
                    <UpdateAction small />
                </div>
            ) : null}
            {trouble ? (
                <div className="notice notice--warn" role="status" data-testid="live-trouble">
                    <p>{t(`live.trouble.${trouble}`)}</p>
                    <Button small onClick={() => retryNow()}>{t('live.tryNow')}</Button>
                </div>
            ) : null}
            <Conflicts />
            <section className="section">
                <div className="section__title">{t('live.present', { n: presence.length })}</div>
                <ul className="people" data-testid="presence">
                    {presence.map((person) => (
                        <li key={person.clientId} className="person">
                            <span className="face" style={{ background: person.color }} aria-hidden>{person.name.slice(0, 1).toUpperCase()}</span>
                            <span className="person__name">{person.name}{person.clientId === me ? ` (${t('live.you')})` : ''}{editing[person.clientId] ? <span className="person__doing">{t('live.editingWhat', { name: namesOf(editing[person.clientId].ids) || t('live.kind.elements') })}</span> : null}</span>
                            {person.clientId === leaderId ? <span className="badge badge--ok">{t('live.leads')}</span> : null}
                            <span className="badge">{t(`live.role.${person.role}`)}</span>
                        </li>
                    ))}
                </ul>
            </section>
            <Pictures />
            {admin ? <Invite /> : <p className="notice">{t('live.viewerLock')}</p>}
            {admin ? <Chat /> : null}
            <Members onDisconnect={stop} />
            <ViewLink />
            <History />
            <p className="field__hint">{t('live.gpsNever')}</p>
            {confirmStop && queued > 0 ? (
                <div className="notice notice--warn" role="alert">
                    <p>{t('live.stopConfirm', { n: queued })}</p>
                    <span className="row-gap">
                        <Button small variant="ghost" onClick={() => setConfirmStop(false)}>{t('common.cancel')}</Button>
                        <Button small variant="danger" onClick={stop} data-testid="live-stop-confirm">{t('live.stop')}</Button>
                    </span>
                </div>
            ) : members ? null : (
                <Button variant="ghost" onClick={stop} data-testid="live-stop"><Unplug size={18} /> {t('live.stop')}</Button>
            )}
        </div>
    );
}

registerPanel('live', 'panel.live', LivePanel);
