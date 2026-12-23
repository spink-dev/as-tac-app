import { useEffect, useMemo } from 'react';
import { ChevronUp, Copy, Trash2, X } from 'lucide-react';
import { useT } from '../../i18n';
import { useUi } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { canEdit, copySelection, deleteSelection, elementLocked, patchElement, typeLabel } from '../../core/actions';
import { elementAnchor, elementColor, elementTitle, teamMap } from '../../map/planFeatures';
import { mapRef } from '../../map/MapView';
import { prefersReducedMotion } from '../../ui/components';
import { NARROW, useMedia } from './layout';
import type { LngLat } from '../../core/model/schema';

const MARGIN = 36;
/** Height of the sheet over the map per snap point; it is still opening when this is needed. */
const SHEET: Record<string, number> = { peek: 0.34, half: 0.6 };

/** Moves the map just far enough that `p` is not under the panel or the bars at the bottom. */
function reveal(p: LngLat, narrow: boolean) {
    const map = mapRef.current;
    const stack = document.querySelector('.ws-bottom')?.getBoundingClientRect();
    if (!map) {
        return;
    }
    const { panel, sheet } = useUi.getState();
    const open = panel !== null && sheet !== 'closed';
    const at = map.project(p);
    let dx = 0;
    let dy = 0;
    if (open && narrow) {
        dy = Math.max(0, at.y + MARGIN - window.innerHeight * (1 - (SHEET[sheet] ?? SHEET.half)));
    } else {
        const side = document.querySelector('.panel.is-open')?.getBoundingClientRect();
        if (open && side) {
            dx = Math.max(0, at.x + MARGIN - side.left);
        }
        if (stack && stack.height > 0 && at.x - dx > stack.left - MARGIN && at.x - dx < stack.right + MARGIN) {
            dy = Math.max(0, at.y + MARGIN - stack.top);
        }
    }
    if (dx > 0 || dy > 0) {
        map.panBy([dx, dy], { duration: prefersReducedMotion() ? 0 : 220 });
    }
}

/** What is selected, in one line, while the details are closed: name, team, delete, details. */
export function SelectionChip() {
    const t = useT();
    const project = useProject((state) => state.project);
    const readOnly = useProject((state) => state.readOnly);
    const selection = useUi((state) => state.selection);
    const placedId = useUi((state) => state.placedId);
    const panelOpen = useUi((state) => state.panel !== null && state.sheet !== 'closed');
    const sheet = useUi((state) => state.sheet);
    const mode = useUi((state) => state.mode);
    const streamer = useUi((state) => state.streamer);
    const drafting = useUi((state) => Boolean(state.draft));
    const narrow = useMedia(NARROW);
    const teams = useMemo(() => (project ? teamMap(project) : new Map()), [project]);

    const element = selection.length === 1 ? project?.elements.find((item) => item.id === selection[0]) : undefined;
    const stroke = selection.length === 1 ? project?.drawings.find((item) => item.id === selection[0]) : undefined;

    // A placed object must stay in sight, and on the phone also the one whose details were opened.
    useEffect(() => {
        const id = placedId ?? (narrow && panelOpen && selection.length === 1 ? selection[0] : null);
        const target = id ? useProject.getState().project?.elements.find((item) => item.id === id) : undefined;
        if (placedId) {
            useUi.setState({ placedId: null });
        }
        if (target) {
            // Next frame: the chip or panel this placement brought up has its size then. Not cancelled
            // on re-render, because clearing placedId re-renders at once.
            requestAnimationFrame(() => reveal(elementAnchor(target), narrow));
        }
    }, [placedId, narrow, panelOpen, sheet, selection]);

    if (!project || mode !== 'plan' || streamer !== 'off' || panelOpen || drafting || (!element && !stroke && selection.length < 2)) {
        return null;
    }
    const editable = canEdit() && !readOnly;
    const locked = element ? elementLocked(project, element) : false;
    const teamable = element && (element.kind === 'marker' || element.kind === 'route') && project.teams.length > 0;
    const name = element ? elementTitle(element, teams, typeLabel) : stroke ? t('tool.draw') : t('ws.selected', { n: selection.length });
    const changeTeam = (id: string) => {
        const nameOf = (teamId?: string) => {
            const team = project.teams.find((item) => item.id === teamId);
            return team ? team.callsign ?? team.name : undefined;
        };
        // A marker named after its team when it was placed follows the team; a name someone typed stays.
        const named = element?.label !== undefined && element.label === nameOf(element.teamId);
        if (element) {
            patchElement(element.id, { teamId: id || undefined, ...(named ? { label: nameOf(id) } : {}) }, t('common.team'));
        }
    };
    return (
        <div className="selchip hud" role="group" aria-label={name} data-testid="selection-chip">
            {element || stroke ? <span className="dot" style={{ ['--dot' as string]: element ? elementColor(element, teams) : stroke?.color }} /> : null}
            <span className="selchip__name" role="status">{name}</span>
            {teamable && editable ? (
                <label className="ctx-select selchip__team">
                    <span className="sr-only">{t('common.team')}</span>
                    <select value={element.teamId ?? ''} disabled={locked} onChange={(event) => changeTeam(event.target.value)}>
                        <option value="">{t('common.team')}: –</option>
                        {project.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
                    </select>
                </label>
            ) : null}
            {selection.length > 1 ? (
                <button type="button" className="icon-btn" aria-label={t('common.copy')} title={t('common.copy')} onClick={() => copySelection()}><Copy size={18} /></button>
            ) : null}
            {editable && !locked ? (
                <button type="button" className="icon-btn" aria-label={t('common.delete')} title={t('common.delete')} onClick={() => deleteSelection()} data-testid="chip-delete"><Trash2 size={18} /></button>
            ) : null}
            <button type="button" className="ctx-chip" onClick={() => useUi.getState().set({ panel: 'inspector', sheet: 'half' })} data-testid="chip-details">
                <ChevronUp size={16} /> {t('panel.inspector')}
            </button>
            {selection.length > 1 ? (
                <button type="button" className="icon-btn" aria-label={t('ws.deselect')} title={t('ws.deselect')} onClick={() => useUi.getState().set({ selection: [], multi: false })}><X size={18} /></button>
            ) : null}
        </div>
    );
}
