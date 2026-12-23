import { create } from 'zustand';
import type { Phase, Project } from '../model/schema';

/** The phase being worked on in plan mode (session only, never stored in the plan). */
export type PhaseScope = 'only' | 'from';

interface PhaseFocusState {
    /** Id, not index: survives reordering; an id the plan does not know means «all». */
    phaseId: string | null;
    /** What a new object joins: this phase only, or this one and all later ones. */
    scope: PhaseScope;
}

export const usePhaseFocus = create<PhaseFocusState>(() => ({ phaseId: null, scope: 'only' }));

type WithPhases = Pick<Project, 'phases'>;

export function focusedPhaseIndex(project: WithPhases | null | undefined, phaseId = usePhaseFocus.getState().phaseId): number {
    return phaseId && project ? project.phases.findIndex((phase) => phase.id === phaseId) : -1;
}

export function focusPhase(phaseId: string | null) {
    usePhaseFocus.setState({ phaseId });
}

/** `phaseIds` for one phase, or for it and every later one (`undefined`: all phases). */
export function phaseIdsFor(phases: Phase[], index: number, scope: PhaseScope): string[] | undefined {
    if (index < 0 || !phases[index] || (scope === 'from' && index === 0)) {
        return undefined;
    }
    return scope === 'only' ? [phases[index].id] : phases.slice(index).map((phase) => phase.id);
}

/**
 * Spread into a newly created object: it joins the chosen phase; nothing is added while «all» is
 * chosen. Copies keep the phases of their original and do not use this.
 */
export function newObjectPhases(project: WithPhases): { phaseIds?: string[] } {
    const { phaseId, scope } = usePhaseFocus.getState();
    const ids = phaseIdsFor(project.phases, focusedPhaseIndex(project, phaseId), scope);
    return ids ? { phaseIds: ids } : {};
}
