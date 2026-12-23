import type { Phase, Project } from '../../core/model/schema';
import { NO_BRIEFING_PHASE } from '../../core/legacy/astac';
import { visibleInPhase } from '../../map/planFeatures';

type Ids = string[] | undefined;

/** «true»: chosen for every object, «mixed»: for some. An object in all phases counts only for «all». */
export type Pressed = boolean | 'mixed';

const known = (ids: Ids, phases: Phase[]) => (ids ?? []).filter((id) => phases.some((phase) => phase.id === id));

function every(flags: boolean[]): Pressed {
    return flags.length > 0 && flags.every(Boolean) ? true : flags.some(Boolean) ? 'mixed' : false;
}

export function inAllPhases(items: Ids[]): Pressed {
    return every(items.map((ids) => !ids || ids.length === 0));
}

export function inPhase(items: Ids[], phaseId: string): Pressed {
    return every(items.map((ids) => Boolean(ids?.includes(phaseId))));
}

export function inNoPhase(items: Ids[], phases: Phase[]): boolean {
    return items.length > 0 && items.every((ids) => Boolean(ids?.length) && known(ids, phases).length === 0);
}

/** One tap on a phase: from «all» it means just this one; otherwise it is added or taken away. */
export function togglePhase(ids: Ids, phaseId: string, on: boolean, phases: Phase[]): Ids {
    const current = known(ids, phases);
    const next = on ? [...new Set([...current, phaseId])] : current.filter((id) => id !== phaseId);
    if (next.length === 0) {
        // An empty list would mean «all».
        return [NO_BRIEFING_PHASE];
    }
    return next.length === phases.length && phases.length > 1 ? undefined : phases.filter((phase) => next.includes(phase.id)).map((phase) => phase.id);
}

/** How many objects appear and leave between two phases. */
export function phaseChanges(project: Pick<Project, 'elements'>, from: string, to: string): { added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const { phaseIds } of project.elements) {
        const before = visibleInPhase(phaseIds, from);
        const after = visibleInPhase(phaseIds, to);
        added += after && !before ? 1 : 0;
        removed += before && !after ? 1 : 0;
    }
    return { added, removed };
}
