import { create } from 'zustand';
import { useUi } from '../../core/store/ui';
import { mutate, useProject } from '../../core/store/project';
import { canEdit } from '../../core/actions';
import { uid } from '../../core/model/factory';
import { LIMITS, type Phase } from '../../core/model/schema';
import { currentCamera, flyTo, mapRef } from '../../map/MapView';
import { broadcastBriefing } from '../../core/live/briefingSync';
import { t } from '../../i18n';

/** Whether the phases run on by themselves (this device only; followers get each step as usual). */
export const usePlayback = create<{ playing: boolean }>(() => ({ playing: false }));

export function pausePlayback() {
    if (usePlayback.getState().playing) {
        usePlayback.setState({ playing: false });
    }
}

/** Time a phase stays while playing: enough to look, longer when there are notes to read. */
export function dwellMs(phase: Pick<Phase, 'notes'>): number {
    return Math.min(20000, 5000 + (phase.notes?.length ?? 0) * 55);
}

function showPhase(index: number, fromRemote: boolean) {
    const project = useProject.getState().project;
    if (!project || project.phases.length === 0) {
        return;
    }
    const clamped = Math.max(0, Math.min(project.phases.length - 1, index));
    const ui = useUi.getState();
    // Temporary marks belong to the phase they were drawn on.
    ui.set({ phaseIndex: clamped, briefingInk: clamped === ui.phaseIndex ? ui.briefingInk : [] });
    const camera = project.phases[clamped].camera;
    if (camera) {
        flyTo(camera);
    }
    if (!fromRemote) {
        broadcastBriefing();
    }
}

/** Go to a phase by hand or because the leader did: either ends playing. */
export function goToPhase(index: number, fromRemote = false) {
    pausePlayback();
    showPhase(index, fromRemote);
}

export function stepPhase(delta: number) {
    goToPhase(useUi.getState().phaseIndex + delta);
}

/** Next phase while playing; stops on the last one. */
export function playNext() {
    const count = useProject.getState().project?.phases.length ?? 0;
    const next = useUi.getState().phaseIndex + 1;
    if (next < count) {
        showPhase(next, false);
    }
    if (next >= count - 1) {
        pausePlayback();
    }
}

export function togglePlayback() {
    if (usePlayback.getState().playing) {
        pausePlayback();
        return;
    }
    const count = useProject.getState().project?.phases.length ?? 0;
    if (count < 2) {
        return;
    }
    const ui = useUi.getState();
    if (ui.tool !== 'select') {
        ui.setTool('select');
    }
    if (ui.phaseIndex >= count - 1) {
        showPhase(0, false);
    }
    usePlayback.setState({ playing: true });
}

/** Append a phase with the current view. Returns its id, or null when that is not possible. */
export function addPhase(): string | null {
    const project = useProject.getState().project;
    if (!project || !canEdit() || project.phases.length >= LIMITS.phases) {
        return null;
    }
    const map = mapRef.current;
    const phase: Phase = { id: uid('ph'), name: t('phases.newName', { n: project.phases.length + 1 }), camera: map ? currentCamera(map) : undefined };
    return mutate(t('phases.add'), (draft) => {
        draft.phases.push(phase);
    }) ? phase.id : null;
}
