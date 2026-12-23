import type { ComponentType } from 'react';
import { BookOpen, Flag, Layers, Map as MapIcon, Mountain, Presentation, Radio, Settings, Share2, SlidersHorizontal, type LucideIcon } from 'lucide-react';
import type { PanelId } from '../../core/store/ui';
import type { StringKey } from '../../i18n';

export interface PanelMeta {
    id: PanelId;
    label: StringKey;
    icon: LucideIcon;
    /** Always visible in the compact tab row; the others are listed under «Mehr». */
    primary: boolean;
}

/**
 * The one list of panels, in display order: used by the panel's tabs and the workspace rail.
 * No components here, so any module can import it without a cycle.
 */
export const PANELS: readonly PanelMeta[] = [
    { id: 'inspector', label: 'panel.inspector', icon: SlidersHorizontal, primary: true },
    { id: 'layers', label: 'panel.layers', icon: Layers, primary: true },
    { id: 'teams', label: 'panel.teams', icon: Flag, primary: true },
    { id: 'phases', label: 'panel.phases', icon: Presentation, primary: true },
    { id: 'maps', label: 'panel.maps', icon: MapIcon, primary: true },
    { id: 'terrain', label: 'panel.terrain', icon: Mountain, primary: false },
    { id: 'share', label: 'panel.share', icon: Share2, primary: false },
    { id: 'live', label: 'panel.live', icon: Radio, primary: false },
    { id: 'settings', label: 'panel.settings', icon: Settings, primary: false },
    { id: 'log', label: 'panel.log', icon: BookOpen, primary: false },
];

/** Panels contributed by feature modules (phases, maps, share, live). */
export const PANEL_EXTENSIONS: { id: PanelId; label: StringKey; Component: ComponentType }[] = [];

export function registerPanel(id: PanelId, label: StringKey, Component: ComponentType) {
    if (!PANEL_EXTENSIONS.some((panel) => panel.id === id)) {
        PANEL_EXTENSIONS.push({ id, label, Component });
    }
}
