import { useT } from '../../i18n';
import { mutate } from '../../core/store/project';
import { phaseIdsFor, focusedPhaseIndex, usePhaseFocus } from '../../core/store/phaseFocus';
import type { Project } from '../../core/model/schema';
import { Field } from '../../ui/components';
import { inAllPhases, inNoPhase, inPhase, togglePhase } from './assign';

type Ids = string[] | undefined;

/** Phases of one or many objects (elements or drawings). Every tap is one undo step for all of them. */
export function PhaseChips({ items, project }: { items: { id: string; phaseIds?: string[] }[]; project: Project }) {
    const t = useT();
    const focusId = usePhaseFocus((state) => state.phaseId);
    const phases = project.phases;
    if (phases.length === 0 || items.length === 0) {
        return null;
    }
    const lists = items.map((item) => item.phaseIds);
    const all = inAllPhases(lists);
    const focused = focusedPhaseIndex(project, focusId);
    // Without a chosen phase the quick choices start where the objects themselves start.
    const base = focused >= 0 ? focused : phases.findIndex((phase) => inPhase(lists, phase.id) !== false);
    const assign = (next: (ids: Ids) => Ids) => {
        const ids = new Set(items.map((item) => item.id));
        mutate(t('inspector.phases'), (draft) => {
            for (const item of [...draft.elements, ...draft.drawings]) {
                if (!ids.has(item.id)) {
                    continue;
                }
                const value = next(item.phaseIds);
                if (value) {
                    item.phaseIds = value;
                } else {
                    delete item.phaseIds;
                }
            }
        });
    };
    return (
        <Field label={t('inspector.phases')} hint={inNoPhase(lists, phases) ? t('phases.none') : undefined}>
            <div className="chip-row">
                <button type="button" className="chip" aria-pressed={all} onClick={() => assign(() => undefined)}>{t('inspector.allPhases')}</button>
                {phases.map((phase) => {
                    const pressed = inPhase(lists, phase.id);
                    return (
                        <button key={phase.id} type="button" className="chip" aria-pressed={pressed} onClick={() => assign((ids) => togglePhase(ids, phase.id, pressed !== true, phases))}>{phase.name}</button>
                    );
                })}
            </div>
            {base >= 0 && phases.length > 1 ? (
                <div className="chip-row phase-quick">
                    <button type="button" className="chip" onClick={() => assign(() => phaseIdsFor(phases, base, 'only'))}>{t('phases.onlyN', { n: base + 1 })}</button>
                    {base < phases.length - 1 ? <button type="button" className="chip" onClick={() => assign(() => phaseIdsFor(phases, base, 'from'))}>{t('phases.fromN', { n: base + 1 })}</button> : null}
                </div>
            ) : null}
        </Field>
    );
}
