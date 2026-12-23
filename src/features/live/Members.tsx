import { useCallback, useEffect, useRef, useState } from 'react';
import { Crown, Download, LogOut, Trash2, Unplug, UserCog, UserX, X } from 'lucide-react';
import { formatBytes, relativeTime, t as translateNow, useT } from '../../i18n';
import { usePrefs } from '../../core/store/prefs';
import { useProject } from '../../core/store/project';
import { toast, useUi } from '../../core/store/ui';
import { useLive } from '../../core/live/state';
import { liveSession, unlinkLive } from '../../core/live/session';
import { giveUpOwnPlan, keepOwnViewToken, loadOwnPlan, plansWithoutCopy } from '../../core/live/viewLink';
import type { LiveAdmin, LiveError, Member, OpenInvite, OwnPlan, PlanInfo } from '../../core/live/types';
import { Button, IconButton, Segmented } from '../../ui/components';
import { leaveAndOpen } from './open';

/** A sentence for a failed online action; the details go to the console. */
export function onlineError(error: unknown): string {
    console.warn('online action failed', error);
    const { message, code } = error as LiveError;
    if (message === 'forbidden') {
        return translateNow('online.errorForbidden');
    }
    if (code === 'AT003') {
        return translateNow('online.errorServerFull');
    }
    if (message === 'captcha') {
        return translateNow('online.errorCaptcha');
    }
    if (/limit: members/.test(message ?? '')) {
        return translateNow('online.errorMembers');
    }
    if (/\blimit\b/.test(message ?? '')) {
        return translateNow('online.errorLimit');
    }
    return translateNow('online.errorConnection');
}

/** The connected plan's management functions, `null` without a connection or for link viewers. */
export function useLiveAdmin(): LiveAdmin | null {
    useLive((state) => state.remoteId);
    useLive((state) => state.status);
    return liveSession()?.transport.admin ?? null;
}

interface Loaded {
    members: Member[];
    info: PlanInfo | null;
    invites: OpenInvite[];
    banned: { userId: string; name: string }[];
}

type Ask = { kind: 'remove' | 'transfer'; member: Member } | { kind: 'end' | 'leave' };

const REFRESH_MS = 30000;

/** Who belongs to the live plan, what they may do, open codes, space used, and how to end it. */
export function Members({ onDisconnect }: { onDisconnect?: () => void }) {
    const t = useT();
    const locale = usePrefs((state) => state.locale);
    const admin = useLiveAdmin();
    const role = useLive((state) => state.role);
    const people = useLive((state) => state.presence.length);
    const remoteId = useLive((state) => state.remoteId);
    const streamer = useUi((state) => state.streamer);
    const projectId = useProject((state) => state.project?.id);
    const [data, setData] = useState<Loaded | null>(null);
    const [failed, setFailed] = useState(false);
    const [open, setOpen] = useState<string | null>(null);
    const [ask, setAsk] = useState<Ask | null>(null);
    const [busy, setBusy] = useState(false);
    const alive = useRef(true);
    const owner = role === 'owner';

    const load = useCallback(async () => {
        if (!admin) {
            return;
        }
        try {
            const [members, info, invites, banned] = await Promise.all([
                admin.members(),
                // A server without the second migration has no answer to these.
                admin.info().catch(() => null),
                role === 'owner' || role === 'admin' ? admin.invites().catch(() => []) : [],
                role === 'owner' ? admin.banned().catch(() => []) : [],
            ]);
            if (alive.current) {
                setData({ members, info, invites, banned });
                setFailed(false);
            }
        } catch (error) {
            console.warn('members not loaded', error);
            if (alive.current) {
                setFailed(true);
            }
        }
    }, [admin, role]);

    useEffect(() => {
        alive.current = true;
        void load();
        const timer = window.setInterval(() => !document.hidden && void load(), REFRESH_MS);
        return () => {
            alive.current = false;
            window.clearInterval(timer);
        };
    }, [load, people]);

    if (!admin || !role) {
        return null;
    }

    const run = async (work: () => Promise<void>, done?: string) => {
        setBusy(true);
        try {
            await work();
            setAsk(null);
            if (done) {
                toast(done, { tone: 'ok' });
            }
            await load();
        } catch (error) {
            toast(onlineError(error), { tone: 'danger' });
        } finally {
            if (alive.current) {
                setBusy(false);
            }
        }
    };
    const finish = async (work: () => Promise<void>, done: string) => {
        setBusy(true);
        try {
            await work();
            if (remoteId) {
                await keepOwnViewToken(remoteId, null);
            }
            if (projectId) {
                await unlinkLive(projectId);
            }
            toast(done, { tone: 'ok' });
        } catch (error) {
            toast(onlineError(error), { tone: 'danger' });
            setBusy(false);
        }
    };
    const disconnect = onDisconnect ?? (() => projectId && void unlinkLive(projectId).then(() => toast(t('live.left'))));
    const nameOf = (member: Member) => member.name || t('live.anonymous');
    const info = data?.info;
    const refused = admin.refusedPictures();

    const confirm = (text: string, action: string, go: () => void) => (
        <div className="notice notice--warn online-confirm" role="alert">
            <p>{text}</p>
            <span className="row-gap wrap">
                <Button small variant="ghost" disabled={busy} onClick={() => setAsk(null)}>{t('common.cancel')}</Button>
                <Button small variant="danger" disabled={busy} onClick={go} data-testid="online-confirm">{action}</Button>
            </span>
        </div>
    );

    return (
        <>
            <section className="section" data-testid="online-members">
                <div className="section__title">{t('online.members', { n: data?.members.length ?? 0 })}</div>
                {failed ? <p className="field__hint" role="status">{t('online.needsConnection')}</p> : null}
                <ul className="people">
                    {data?.members.map((member) => {
                        const manage = owner && !member.me;
                        const expanded = open === member.userId;
                        return (
                            <li key={member.userId} className="online-member" data-testid="online-member">
                                <div className="person">
                                    <span className="person__name">{nameOf(member)}{member.me ? ` (${t('live.you')})` : ''}</span>
                                    <span className="badge">{t(`live.role.${member.role}`)}</span>
                                    {manage ? (
                                        <IconButton small label={t('online.manage', { name: nameOf(member) })} aria-expanded={expanded} pressed={expanded}
                                            onClick={() => {
                                                setAsk(null);
                                                setOpen(expanded ? null : member.userId);
                                            }}><UserCog size={18} /></IconButton>
                                    ) : null}
                                </div>
                                {manage && expanded ? (
                                    <div className="online-member__actions">
                                        <Segmented block disabled={busy} label={t('online.role')} value={member.role === 'admin' ? 'admin' : 'viewer'}
                                            options={[{ value: 'viewer', label: t('live.role.viewer') }, { value: 'admin', label: t('live.role.admin') }]}
                                            onChange={(value) => void run(() => admin.setRole(member.userId, value as 'admin' | 'viewer'), t('online.roleSet', { name: nameOf(member), role: t(`live.role.${value as 'admin' | 'viewer'}`) }))} />
                                        {ask && 'member' in ask && ask.member.userId === member.userId ? (
                                            ask.kind === 'remove'
                                                ? confirm(t('online.removeAsk', { name: nameOf(member) }), t('online.remove'), () => void run(() => admin.remove(member.userId), t('online.removed', { name: nameOf(member) })))
                                                : confirm(t('online.transferAsk', { name: nameOf(member) }), t('online.transfer'), () => void run(() => admin.transfer(member.userId), t('online.transferred', { name: nameOf(member) })))
                                        ) : (
                                            <span className="row-gap wrap">
                                                {member.role === 'admin' ? <Button small variant="ghost" onClick={() => setAsk({ kind: 'transfer', member })}><Crown size={16} /> {t('online.transfer')}</Button> : null}
                                                <Button small variant="ghost" onClick={() => setAsk({ kind: 'remove', member })} data-testid="online-remove"><UserX size={16} /> {t('online.remove')}</Button>
                                            </span>
                                        )}
                                    </div>
                                ) : null}
                            </li>
                        );
                    })}
                </ul>
                {data?.banned.length ? (
                    <details className="online-more">
                        <summary>{t('online.banned', { n: data.banned.length })}</summary>
                        <ul className="people">
                            {data.banned.map((person) => (
                                <li key={person.userId} className="person">
                                    <span className="person__name">{person.name || t('live.anonymous')}</span>
                                    <Button small variant="ghost" disabled={busy} onClick={() => void run(() => admin.unban(person.userId))}>{t('online.unban')}</Button>
                                </li>
                            ))}
                        </ul>
                    </details>
                ) : null}
                {data?.invites.length ? (
                    <div className="online-codes">
                        <p className="field__hint">{t('online.openCodes')}</p>
                        <ul className="people">
                            {data.invites.map((invite) => (
                                <li key={invite.code} className="person" data-testid="online-code">
                                    {/* A code on a stream would let anyone watching join. */}
                                    <span className="person__name data">{streamer !== 'off' ? '•••• ••••' : `${invite.code.slice(0, 4)} ${invite.code.slice(4)}`}</span>
                                    <span className="badge">{t(`live.role.${invite.role}`)}</span>
                                    <IconButton small label={t('online.revoke')} disabled={busy} onClick={() => void run(() => admin.revokeInvite(invite.code), t('online.revoked'))}><X size={18} /></IconButton>
                                </li>
                            ))}
                        </ul>
                    </div>
                ) : null}
            </section>

            <section className="section" data-testid="online-plan">
                <div className="section__title">{t('online.plan')}</div>
                {info ? (
                    <>
                        <Meter label={t('online.space')} value={info.bytes} max={info.maxBytes} text={`${formatBytes(info.bytes)} / ${formatBytes(info.maxBytes)}`} />
                        <Meter label={t('online.pictures', { n: info.pictures, max: info.maxPictures })} value={Math.max(info.pictureBytes / info.maxPictureBytes, info.pictures / info.maxPictures)} max={1} text={`${formatBytes(info.pictureBytes)} / ${formatBytes(info.maxPictureBytes)}`} />
                        {refused.length ? <p className="notice notice--warn">{t(refused.includes('full') ? 'online.pictureFull' : refused.includes('count') ? 'online.pictureCount' : 'online.pictureBytes', { max: info.maxPictures, size: formatBytes(info.maxPictureBytes) })}</p> : null}
                        <p className="field__hint">{t('online.expiry', { days: info.expireDays })}</p>
                        {owner && info.viewSince ? <p className="field__hint">{t('online.viewActive', { when: relativeTime(info.viewSince, locale) })}</p> : null}
                    </>
                ) : null}
                {ask?.kind === 'end' ? confirm(t('online.endAsk'), t('online.end'), () => void finish(() => admin.end(), t('online.ended')))
                    : ask?.kind === 'leave' ? confirm(t('online.leaveAsk'), t('online.leave'), () => void finish(() => admin.leave(), t('online.leftPlan')))
                        : (
                            <span className="row-gap wrap">
                                <Button small variant="ghost" disabled={busy} onClick={disconnect} data-testid="live-stop"><Unplug size={16} /> {t('online.disconnect')}</Button>
                                {owner
                                    ? <Button small variant="ghost" disabled={busy} onClick={() => setAsk({ kind: 'end' })} data-testid="online-end"><Trash2 size={16} /> {t('online.end')}</Button>
                                    : <Button small variant="ghost" disabled={busy} onClick={() => setAsk({ kind: 'leave' })} data-testid="online-leave"><LogOut size={16} /> {t('online.leave')}</Button>}
                            </span>
                        )}
                <p className="field__hint">{t(owner ? 'online.disconnectOwner' : 'online.disconnectMember')}</p>
            </section>
        </>
    );
}

function Meter({ label, value, max, text }: { label: string; value: number; max: number; text: string }) {
    const share = Math.min(1, value / max);
    return (
        <div className="online-meter">
            <span className="online-meter__head"><span>{label}</span><span className="num">{text}</span></span>
            <span className="online-meter__bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} aria-valuetext={text}>
                <span className={share > 0.85 ? 'is-high' : ''} style={{ transform: `scaleX(${share})` }} />
            </span>
        </div>
    );
}

/**
 * Online plans of this account that this device has no copy of: after deleting or disconnecting
 * one, it would otherwise stay on the server without anyone noticing.
 */
export function MyPlans({ onOpened }: { onOpened?: () => void }) {
    const t = useT();
    const [plans, setPlans] = useState<OwnPlan[]>([]);
    const [ask, setAsk] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const load = useCallback(() => plansWithoutCopy().then(setPlans).catch((error: unknown) => console.warn('own plans not loaded', error)), []);
    useEffect(() => void load(), [load]);
    if (plans.length === 0) {
        return null;
    }
    const run = async (work: () => Promise<void>) => {
        setBusy(true);
        try {
            await work();
        } catch (error) {
            toast(onlineError(error), { tone: 'danger' });
        } finally {
            setBusy(false);
        }
    };
    return (
        <section className="section" data-testid="online-myplans">
            <div className="section__title">{t('online.myPlans')}</div>
            <p className="field__hint">{t('online.myPlansHint')}</p>
            <ul className="people">
                {plans.map((plan) => (
                    <li key={plan.planId} className="online-member">
                        <div className="person">
                            <span className="person__name">{plan.name}</span>
                            <span className="badge">{t(`live.role.${plan.role}`)}</span>
                        </div>
                        {ask === plan.planId ? (
                            <div className="notice notice--warn online-confirm" role="alert">
                                <p>{t(plan.role === 'owner' ? 'online.endAskNoCopy' : 'online.leaveAsk')}</p>
                                <span className="row-gap wrap">
                                    <Button small variant="ghost" disabled={busy} onClick={() => setAsk(null)}>{t('common.cancel')}</Button>
                                    <Button small variant="danger" disabled={busy} data-testid="online-confirm" onClick={() => void run(async () => {
                                        await giveUpOwnPlan(plan);
                                        setAsk(null);
                                        toast(t(plan.role === 'owner' ? 'online.ended' : 'online.leftPlan'), { tone: 'ok' });
                                        await load();
                                    })}>{t(plan.role === 'owner' ? 'online.end' : 'online.leave')}</Button>
                                </span>
                            </div>
                        ) : (
                            <span className="row-gap wrap">
                                <Button small disabled={busy} data-testid="online-reload" onClick={() => void run(async () => {
                                    const project = await loadOwnPlan(plan);
                                    if (await leaveAndOpen(project.id)) {
                                        onOpened?.();
                                    } else {
                                        toast(t('online.openRefused'), { tone: 'danger' });
                                        await load();
                                    }
                                })}><Download size={16} /> {t('online.reload')}</Button>
                                <Button small variant="ghost" disabled={busy} onClick={() => setAsk(plan.planId)}>{t(plan.role === 'owner' ? 'online.end' : 'online.leave')}</Button>
                            </span>
                        )}
                    </li>
                ))}
            </ul>
        </section>
    );
}
