import { useEffect, useRef } from 'react';
import { Plus } from 'lucide-react';
import { useT } from '../../i18n';
import { useProject } from '../../core/store/project';
import { useUi } from '../../core/store/ui';
import { focusedPhaseIndex, focusPhase, usePhaseFocus, type PhaseScope } from '../../core/store/phaseFocus';
import { canEdit } from '../../core/actions';
import { LIMITS, type Phase } from '../../core/model/schema';
import { LOW, useMedia } from '../workspace/layout';
import { addPhase } from './briefing';

const NO_PHASES: Phase[] = [];
const SCOPES: PhaseScope[] = ['only', 'from'];

export function phaseTime(phase: Phase): string {
    return [phase.start, phase.end].filter(Boolean).join('–');
}

/** Plan mode: which phase is being planned. Others turn faint, new objects join the chosen one. */
export function PhaseStrip() {
    const t = useT();
    const mode = useUi((state) => state.mode);
    const streamer = useUi((state) => state.streamer);
    const phases = useProject((state) => state.project?.phases ?? NO_PHASES);
    useProject((state) => state.readOnly);
    const phaseId = usePhaseFocus((state) => state.phaseId);
    const scope = usePhaseFocus((state) => state.scope);
    const low = useMedia(LOW);
    const drawing = useUi((state) => state.tool !== 'select');
    const row = useRef<HTMLDivElement>(null);
    // A plan opens on «all»: the choice belongs to this sitting.
    useEffect(() => () => focusPhase(null), []);
    const chosen = focusedPhaseIndex({ phases }, phaseId);
    useEffect(() => {
        row.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }, [chosen, phases.length, mode, scope]);
    if (mode !== 'plan' || streamer !== 'off') {
        return null;
    }
    const editable = canEdit();
    if (phases.length === 0 && !editable) {
        return null;
    }
    if (low && drawing) {
        // Hardly any map is left here while drawing: only say where new objects go. Not a button: a tap
        // beside a tool must not throw away a half-drawn route.
        const name = chosen >= 0 ? phases[chosen].name : '';
        return name ? (
            <div className="phasestrip phasestrip--mini hud" role="group" aria-label={t('panel.phases')} data-testid="phasestrip-mini">
                <span className="phasestrip__n num">{chosen + 1}</span>
                <span className="phasestrip__name">{name}</span>
            </div>
        ) : null;
    }
    const add = () => {
        const id = addPhase();
        if (id) {
            focusPhase(id);
        }
    };
    return (
        <div className={`phasestrip hud ${phases.length === 0 ? 'phasestrip--empty' : ''}`} role="group" aria-label={t('panel.phases')} data-testid="phasestrip" ref={row}>
            {phases.length > 0 ? (
                <button type="button" className="phasestrip__item" aria-pressed={chosen < 0} title={t('inspector.allPhases')} onClick={() => focusPhase(null)}>{t('phases.all')}</button>
            ) : null}
            {phases.map((phase, i) => {
                const time = phaseTime(phase);
                const title = [`${i + 1}`, phase.name, time].filter(Boolean).join(' · ');
                return (
                    <button key={phase.id} type="button" className="phasestrip__item" aria-pressed={i === chosen} aria-label={title} title={title} onClick={() => focusPhase(i === chosen ? null : phase.id)}>
                        <span className="phasestrip__n num">{i + 1}</span>
                        {i === chosen ? <span className="phasestrip__name">{phase.name}</span> : null}
                        {phase.start ? <span className="phasestrip__time num">{phase.start}</span> : null}
                    </button>
                );
            })}
            {editable ? (
                <button type="button" className="phasestrip__item phasestrip__add" aria-label={t('phases.add')} title={t('phases.add')} disabled={phases.length >= LIMITS.phases} onClick={add} data-testid="phasestrip-add">
                    <Plus size={16} />{phases.length === 0 ? ` ${t('phases.first')}` : ''}
                </button>
            ) : null}
            {editable && chosen >= 0 && chosen < phases.length - 1 ? (
                <div className="phasestrip__scope" role="group" aria-label={t('phases.scope')}>
                    <span className="phasestrip__label" aria-hidden>{t('phases.new')}</span>
                    {SCOPES.map((value) => (
                        <button key={value} type="button" className="phasestrip__item" aria-pressed={scope === value} title={t(`phases.scopeHint.${value}`)} onClick={() => usePhaseFocus.setState({ scope: value })}>{t(`phases.scope.${value}`)}</button>
                    ))}
                </div>
            ) : null}
        </div>
    );
}
