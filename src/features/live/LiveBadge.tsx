import { CloudOff, GitCompareArrows, Radio } from 'lucide-react';
import { useLive } from '../../core/live/state';
import { useKept } from '../../core/live/keep';
import { useUi } from '../../core/store/ui';
import { useT } from '../../i18n';
import { useEditors } from './EditingHint';

export function LiveBadge() {
    const t = useT();
    const status = useLive((state) => state.status);
    const presence = useLive((state) => state.presence);
    const queued = useLive((state) => state.queued);
    const unread = useLive((state) => state.unread);
    const receiving = useLive((state) => state.receiving);
    const outdated = useLive((state) => state.outdated);
    const trouble = useLive((state) => state.trouble);
    const open = useKept((state) => state.conflicts.filter((c) => c.state === 'open').length + state.shelves.filter((s) => s.state === 'open').length);
    const editors = useEditors(useUi((state) => state.selection));
    const decisions = t('live.openDecisions', { n: open });
    if (status === 'off') {
        // Decisions stay reachable after leaving the live plan.
        return open > 0 ? (
            <button type="button" className="live-badge live-badge--clash" onClick={() => useUi.getState().openPanel('live')} title={decisions} aria-label={decisions} data-testid="live-decisions">
                <GitCompareArrows size={16} strokeWidth={2} aria-hidden /> <span className="num">{open}</span>
            </button>
        ) : null;
    }
    const label = outdated !== null ? t('live.outdatedShort')
        : trouble ? t('live.heldQueued', { n: queued })
        : editors ? t('live.editing', { name: editors })
        : receiving !== null ? t('live.receiving', { n: receiving })
        : status === 'online' ? t('live.present', { n: presence.length })
            : status === 'limited' ? (queued > 0 ? t('live.sending', { n: queued }) : t('live.limitedShort'))
                : status === 'connecting' ? t('live.connecting') : t('live.offlineQueued', { n: queued });
    return (
        <button type="button" className={`live-badge live-badge--${outdated !== null || trouble ? 'outdated' : status}`} onClick={() => useUi.getState().openPanel('live')} title={label}>
            {(status === 'online' || status === 'limited') && !trouble ? <Radio size={16} strokeWidth={2} /> : <CloudOff size={16} strokeWidth={2} />}
            <span className="live-badge__faces" aria-hidden>
                {presence.slice(0, 3).map((person) => (
                    <span key={person.clientId} className="face" style={{ background: person.color }}>{person.name.slice(0, 1).toUpperCase()}</span>
                ))}
            </span>
            <span className="live-badge__text">{label}</span>
            {open > 0 ? <span className="live-badge__clash num" title={decisions}><GitCompareArrows size={14} strokeWidth={2} aria-label={decisions} /> {open}</span> : null}
            {unread > 0 ? <span className="live-badge__unread num">{unread}</span> : null}
        </button>
    );
}
