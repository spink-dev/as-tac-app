import type { Element, Project } from '../core/model/schema';
import type { usePrefs } from '../core/store/prefs';
import type { useUi } from '../core/store/ui';

type Ui = ReturnType<typeof useUi.getState>;
type Prefs = ReturnType<typeof usePrefs.getState>;

/** A drag in progress, with everything the rest of the plan was drawn from. */
export interface Drag {
    project: Project;
    ui: Ui;
    prefs: Prefs;
    focusPhaseId: string | null;
    ids: string[];
}

const UI_KEYS = ['mode', 'phaseIndex', 'streamer', 'selection', 'briefingInk', 'streamerInk'] as const satisfies readonly (keyof Ui)[];
const PREF_KEYS = ['bearingUnit', 'northRef', 'appearance', 'locale'] as const satisfies readonly (keyof Prefs)[];

/** Whether the plan without the dragged objects still looks the same, so only those need drawing. */
export function sameDrag(a: Drag, b: Drag): boolean {
    return a.project === b.project && a.focusPhaseId === b.focusPhaseId
        && UI_KEYS.every((key) => a.ui[key] === b.ui[key]) && PREF_KEYS.every((key) => a.prefs[key] === b.prefs[key])
        && a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]);
}

/**
 * A zone around a marker of the same name shortens its own label (`zoneLabelBeside`). Moving such a
 * marker can change the label of a zone that stays: then the whole plan is drawn.
 */
export function affectsZoneNames(moving: Element[], project: Project): boolean {
    const names = moving.flatMap((element) => (element.kind === 'marker' && element.label?.trim() ? [element.label.trim().toLowerCase()] : []));
    return names.length > 0 && project.elements.some((element) => element.kind === 'zone' && names.some((name) => element.label?.trim().toLowerCase().startsWith(name)));
}
