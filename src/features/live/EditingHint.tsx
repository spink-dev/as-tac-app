import { PencilLine } from 'lucide-react';
import { useLive } from '../../core/live/state';
import { useT } from '../../i18n';

/** Names of the other admins who work on one of these objects right now, or `null`. */
export function useEditors(ids: string[]): string | null {
    const t = useT();
    const names = useLive((state) => {
        const found = Object.values(state.editing).filter((entry) => entry.ids.some((id) => ids.includes(id))).map((entry) => entry.name);
        return found.length > 0 ? [...new Set(found)].filter(Boolean).join(', ') : null;
    });
    return names === '' ? t('live.anonymous') : names;
}

/** «Kim is editing»: a hint for the details of an object. It locks nothing. */
export function EditingHint({ entityId }: { entityId: string }) {
    const t = useT();
    const names = useEditors([entityId]);
    return names ? <p className="editing-hint" role="status" data-testid="editing-hint"><PencilLine size={16} aria-hidden /> {t('live.editing', { name: names })}</p> : null;
}
