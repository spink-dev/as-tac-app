import { useEffect, useState } from 'react';
import { Copy, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { useT } from '../../i18n';
import { toast, useUi } from '../../core/store/ui';
import { useLive } from '../../core/live/state';
import { keepOwnViewToken, ownViewToken, VIEW_PREFIX } from '../../core/live/viewLink';
import { Button } from '../../ui/components';
import { appBaseUrl, QrSvg } from '../share/SharePanel';
import { onlineError, useLiveAdmin } from './Members';

/** The plan's one permanent, public, view-only link (owner only). */
export function ViewLink() {
    const t = useT();
    const admin = useLiveAdmin();
    const role = useLive((state) => state.role);
    const remoteId = useLive((state) => state.remoteId);
    const streamer = useUi((state) => state.streamer);
    /** `undefined`: not known yet. */
    const [active, setActive] = useState<boolean | undefined>(undefined);
    const [token, setToken] = useState('');
    const [ask, setAsk] = useState<'replace' | 'close' | null>(null);
    const [busy, setBusy] = useState(false);
    const mine = role === 'owner' && Boolean(admin);

    useEffect(() => {
        let current = true;
        setActive(undefined);
        if (mine && admin && remoteId) {
            void Promise.all([admin.info(), ownViewToken(remoteId)]).then(([info, stored]) => {
                if (current) {
                    setActive(info.viewSince !== null);
                    setToken(stored);
                }
            }).catch((error: unknown) => console.warn('view link not loaded', error));
        }
        return () => {
            current = false;
        };
    }, [mine, admin, remoteId]);

    if (!mine || !admin || !remoteId || active === undefined) {
        return null;
    }
    const run = async (work: () => Promise<void>) => {
        setBusy(true);
        try {
            await work();
            setAsk(null);
        } catch (error) {
            toast(onlineError(error), { tone: 'danger' });
        } finally {
            setBusy(false);
        }
    };
    const create = () => run(async () => {
        const next = await admin.createViewLink();
        await keepOwnViewToken(remoteId, next);
        setToken(next);
        setActive(true);
    });
    const close = () => run(async () => {
        await admin.closeViewLink();
        await keepOwnViewToken(remoteId, null);
        setToken('');
        setActive(false);
    });
    const link = `${appBaseUrl()}${VIEW_PREFIX}${token}`;
    return (
        <section className="section" data-testid="view-link">
            <div className="section__title">{t('online.viewLink')}</div>
            <p className="field__hint">{t('online.viewLead')}</p>
            {!active ? (
                <Button disabled={busy} onClick={() => void create()} data-testid="view-create"><Eye size={18} /> {t('online.viewCreate')}</Button>
            ) : streamer !== 'off' ? (
                <p className="notice">{t('online.viewStreamer')}</p>
            ) : (
                <>
                    {token ? (
                        <div className="invite">
                            <QrSvg text={link} label={t('online.viewLink')} />
                            <input className="input data online-link" readOnly value={link} aria-label={t('online.viewLink')} onFocus={(event) => event.target.select()} data-testid="view-url" />
                            <Button small variant="ghost" onClick={() => void navigator.clipboard?.writeText(link).then(() => toast(t('share.linkCopied'), { tone: 'ok' }))}><Copy size={16} /> {t('share.copyLink')}</Button>
                        </div>
                    ) : <p className="notice">{t('online.viewElsewhere')}</p>}
                    {ask ? (
                        <div className="notice notice--warn online-confirm" role="alert">
                            <p>{t(ask === 'replace' ? 'online.viewReplaceAsk' : 'online.viewCloseAsk')} {t('online.viewPicturesStay')}</p>
                            <span className="row-gap wrap">
                                <Button small variant="ghost" disabled={busy} onClick={() => setAsk(null)}>{t('common.cancel')}</Button>
                                <Button small variant="danger" disabled={busy} onClick={() => void (ask === 'replace' ? create() : close())} data-testid="view-confirm">{t(ask === 'replace' ? 'online.viewReplace' : 'online.viewClose')}</Button>
                            </span>
                        </div>
                    ) : (
                        <span className="row-gap wrap">
                            <Button small variant="ghost" onClick={() => setAsk('replace')} data-testid="view-replace"><RefreshCw size={16} /> {t('online.viewReplace')}</Button>
                            <Button small variant="ghost" onClick={() => setAsk('close')} data-testid="view-close"><EyeOff size={16} /> {t('online.viewClose')}</Button>
                        </span>
                    )}
                </>
            )}
        </section>
    );
}
