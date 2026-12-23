import { MapView } from '../../map/MapView';
import { useUi } from '../../core/store/ui';
import { usePrefs } from '../../core/store/prefs';
import { TopBar } from './TopBar';
import { MapHud, Readout, usePanelRail } from './MapHud';
import { MapOverlay } from './MapOverlay';
import { SelectionChip } from './SelectionChip';
import { useFocusKeeper } from './focus';
import { useMeasured } from './layout';
import { ContextBar, DraftBar, HintBar, ToolRail } from './Tools';
import { useShortcuts } from './useShortcuts';
import { PanelHost } from '../panels/Panel';
import { CommandPalette } from './CommandPalette';
import { AlignBar } from '../maps/AlignBar';
import { BriefingBar } from '../briefing/BriefingBar';
import { PhaseStrip } from '../briefing/PhaseStrip';
import { FieldPanel, useFieldLayers } from '../field/FieldHud';
import '../maps/MapsPanel';
import '../briefing/PhasesPanel';
import '../share/SharePanel';
import '../live/LivePanel';
import { useEffect } from 'react';
import { connectLive, disconnectLive } from '../../core/live/session';
import { useProject } from '../../core/store/project';

export function Workspace() {
    const mode = useUi((state) => state.mode);
    const streamer = useUi((state) => state.streamer);
    const appearance = usePrefs((state) => state.appearance);
    const sheet = useUi((state) => (state.panel ? state.sheet : 'closed'));
    const rail = usePanelRail();
    const measure = useMeasured('--stack-h');
    useShortcuts();
    useFocusKeeper();
    useFieldLayers();
    const projectId = useProject((state) => state.project?.id);
    useEffect(() => {
        if (!projectId) {
            return;
        }
        void connectLive(projectId);
        return () => {
            void disconnectLive();
        };
    }, [projectId]);
    return (
        <div className="ws" data-mode={mode} data-streamer={streamer} data-sheet={sheet} data-appearance-map={appearance}>
            <MapView />
            <MapOverlay />
            <TopBar />
            <MapHud />
            <ToolRail />
            <div className="ws-bottom" ref={measure}>
                <AlignBar />
                <BriefingBar />
                <FieldPanel />
                <SelectionChip />
                <DraftBar />
                <HintBar />
                <ContextBar />
                <PhaseStrip />
            </div>
            {streamer === 'off' ? <Readout /> : null}
            <PanelHost rail={rail} />
            <CommandPalette />
            <div className="attribution">© OpenStreetMap</div>
        </div>
    );
}
