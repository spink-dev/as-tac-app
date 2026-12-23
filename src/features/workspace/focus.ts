import { useEffect } from 'react';
import { mapRef, whenMapReady } from '../../map/MapView';
import { useUi } from '../../core/store/ui';
import { useProject } from '../../core/store/project';

export function focusMap() {
    mapRef.current?.getCanvas().focus({ preventScroll: true });
}

/** Focus is lost when nothing holds it or its holder sits in a closed sheet. */
function focusLost(): boolean {
    const active = document.activeElement;
    return !active || active === document.body || Boolean(active.closest('.panel:not(.is-open)'));
}

/** The button that opens a panel, if one is on screen. */
function panelOpener(panel: string | null): HTMLElement | null {
    const candidates = [document.getElementById(`rail-${panel}`), ...document.querySelectorAll<HTMLElement>('[data-panels-button]')];
    return candidates.find((element): element is HTMLElement => Boolean(element && element.getClientRects().length > 0)) ?? null;
}

/**
 * Whatever had the focus may disappear with an action (dialog, menu, chip, panel). Focus then goes to
 * the control that opened it, or to the map. Focus that is somewhere is never moved.
 */
export function useFocusKeeper() {
    useEffect(() => {
        let frame = 0;
        let closed: string | null = null;
        const check = () => {
            cancelAnimationFrame(frame);
            // Two frames: React has removed the old control, and a component that focuses itself has done so.
            frame = requestAnimationFrame(() => {
                frame = requestAnimationFrame(() => {
                    if (focusLost() && !document.querySelector('dialog[open]')) {
                        const opener = closed ? panelOpener(closed) : null;
                        if (opener) {
                            opener.focus({ preventScroll: true });
                        } else {
                            focusMap();
                        }
                    }
                    closed = null;
                });
            });
        };
        const stopReady = whenMapReady(check);
        const stopUi = useUi.subscribe((state, prev) => {
            if (prev.panel && prev.sheet !== 'closed' && (!state.panel || state.sheet === 'closed')) {
                closed = prev.panel;
            }
            if (state.selection !== prev.selection || state.panel !== prev.panel || state.sheet !== prev.sheet || state.palette !== prev.palette
                || state.tool !== prev.tool || state.mode !== prev.mode || Boolean(state.draft) !== Boolean(prev.draft)) {
                check();
            }
        });
        const stopProject = useProject.subscribe((state, prev) => {
            if (state.project !== prev.project) {
                check();
            }
        });
        return () => {
            cancelAnimationFrame(frame);
            stopReady();
            stopUi();
            stopProject();
        };
    }, []);
}
