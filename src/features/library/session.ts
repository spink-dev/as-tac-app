import { create } from 'zustand';
import type { DeletedPlan } from '../../core/storage/projects';
import { onBeforeClose } from '../../core/store/route';
import { useUi } from '../../core/store/ui';

/** Toasts with an action stay this long (see `toast` in core/store/ui.ts). */
const UNDO_MS = 6000;

interface LibrarySession {
    /** Deleted plans whose «Rückgängig» is still on screen: they still need their area. */
    trash: DeletedPlan[];
    /**
     * Streamer Safe was on when the plan was left: the start screen shows base maps only until
     * someone asks for the plans, so a stream never sees one by surprise.
     */
    shielded: boolean;
}

function resumesShielded(): boolean {
    try {
        // The plan a reload (`open`) or an update (`resume`) is about to bring back.
        return ['as-tac.resume', 'as-tac.open'].some((key) => {
            const entry = JSON.parse(sessionStorage.getItem(key) ?? 'null') as { streamer?: string } | null;
            return Boolean(entry?.streamer && entry.streamer !== 'off');
        });
    } catch {
        return false;
    }
}

export const useLibrarySession = create<LibrarySession>(() => ({ trash: [], shielded: resumesShielded() }));

// Before the plan closes: closing resets Streamer Safe, and the start screen is drawn right after.
onBeforeClose(() => {
    useLibrarySession.setState({ shielded: useUi.getState().streamer !== 'off' });
});

export function keepForUndo(plan: DeletedPlan) {
    useLibrarySession.setState((state) => ({ trash: [...state.trash, plan] }));
    window.setTimeout(() => dropFromUndo(plan), UNDO_MS);
}

export function dropFromUndo(plan: DeletedPlan) {
    useLibrarySession.setState((state) => ({ trash: state.trash.filter((item) => item !== plan) }));
}
