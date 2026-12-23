import { useUi, type Mode } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { flyTo } from '../../map/MapView';
import { focusedPhaseIndex } from '../../core/store/phaseFocus';
import { useLive } from '../../core/live/state';
import { pausePlayback } from '../briefing/briefing';

/**
 * Switching modes never loses work: drafts are dropped only when they cannot exist in the
 * target mode, and leaving a briefing discards temporary ink only (explicit, documented).
 */
export function setMode(mode: Mode) {
    const ui = useUi.getState();
    if (ui.mode === mode) {
        return;
    }
    const patch: Partial<ReturnType<typeof useUi.getState>> = { mode, draft: null };
    if (mode !== 'plan') {
        patch.tool = 'select';
        // Alignment edits plan data: it never survives leaving plan mode.
        patch.imageEditId = null;
    }
    if (ui.mode === 'briefing') {
        patch.briefingInk = [];
        pausePlayback();
    }
    if (mode === 'briefing') {
        patch.selection = [];
        patch.panel = null;
        patch.sheet = 'closed';
        // While following, phase and view are the leader's; this may run after they already arrived.
        if (!useLive.getState().following) {
            const project = useProject.getState().project;
            patch.phaseIndex = Math.max(0, focusedPhaseIndex(project));
            const camera = project?.phases[patch.phaseIndex]?.camera;
            if (camera) {
                flyTo(camera);
            }
        }
    }
    if (mode === 'field') {
        patch.panel = null;
        patch.sheet = 'closed';
    }
    ui.set(patch);
}
