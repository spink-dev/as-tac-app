import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { useT } from '../../i18n';
import { setSnap, useUi, type ToolId } from '../../core/store/ui';
import { useProject } from '../../core/store/project';
import { usePrefs } from '../../core/store/prefs';
import { armTool, cycleAppearance, cycleStreamer, pasteAt, selectAll, typeLabel } from '../../core/actions';
import { shortcutHint } from '../../core/shortcuts/registry';
import { elementAnchor, elementTitle, teamMap } from '../../map/planFeatures';
import { flyTo } from '../../map/MapView';
import { mapCenter } from '../../map/interaction';
import { PANELS } from '../panels/registry';
import { focusMap } from './focus';
import { setMode } from './modes';
import { showDialog } from '../../core/store/dialogs';
import { closeProject } from '../../core/store/route';

interface Item {
    id: string;
    label: string;
    meta?: string;
    group: 'objects' | 'actions';
    hint?: string;
    run: () => void;
}

/** ⌘K: find any object, tool or action by typing. */
/** Whole name first, then its beginning, then the beginning of a word: «Gelände» is the panel, not «814 Testgelände». */
export function bestFirst<T extends { label: string; meta?: string }>(items: T[], q: string): T[] {
    const rank = ({ label, meta }: T): number => {
        const name = label.toLowerCase();
        if (name === q) {
            return 0;
        }
        if (name.startsWith(q)) {
            return 1;
        }
        if (name.split(/[\s·:/(-]+/).some((word) => word.startsWith(q))) {
            return 2;
        }
        return name.includes(q) ? 3 : `${name} ${(meta ?? '').toLowerCase()}`.includes(q) ? 4 : 5;
    };
    return items.map((item) => ({ item, rank: rank(item) })).filter((entry) => entry.rank < 5).sort((a, b) => a.rank - b.rank).map((entry) => entry.item);
}

export function CommandPalette() {
    const t = useT();
    const open = useUi((state) => state.palette);
    const project = useProject((state) => state.project);
    const keybinds = usePrefs((state) => state.keybinds);
    const [query, setQuery] = useState('');
    const [active, setActive] = useState(0);
    const input = useRef<HTMLInputElement>(null);
    const close = () => useUi.getState().set({ palette: false });

    useEffect(() => {
        if (!open) {
            return;
        }
        // Restore focus to where it was (e.g. the toolbar button) when the palette closes.
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        // Focus right away so fast typing after the shortcut isn't lost; rAF covers late mounts.
        input.current?.focus();
        requestAnimationFrame(() => input.current?.focus());
        return () => {
            // Clear on close: a reopened palette must be empty in its first frame, before it takes focus.
            setQuery('');
            setActive(0);
            if (previous && previous !== document.body && previous.isConnected) {
                previous.focus();
            } else {
                focusMap();
            }
        };
    }, [open]);

    const items = useMemo<Item[]>(() => {
        if (!project) {
            return [];
        }
        const teams = teamMap(project);
        const objects: Item[] = project.elements.map((element) => ({
            id: element.id,
            label: elementTitle(element, teams, typeLabel),
            meta: typeLabel(element),
            group: 'objects',
            run: () => {
                flyTo({ center: elementAnchor(element), zoom: 17 });
                useUi.getState().select([element.id]);
            },
        }));
        const tools: ToolId[] = ['select', 'marker', 'route', 'zone', 'text', 'draw', 'erase', 'bearing', 'measure'];
        const actions: Item[] = [
            ...tools.map((tool) => ({ id: `tool.${tool}`, label: t(`tool.${tool}`), group: 'actions' as const, hint: shortcutHint(`tool.${tool}`, keybinds), run: () => armTool(tool) })),
            ...(['plan', 'field', 'briefing'] as const).map((mode) => ({ id: `mode.${mode}`, label: t(`mode.${mode}`), group: 'actions' as const, run: () => setMode(mode) })),
            ...PANELS.filter(({ id }) => id !== 'inspector').map(({ id, label }) => ({ id: `panel.${id}`, label: t(label), group: 'actions' as const, run: () => useUi.getState().set({ panel: id, sheet: 'half' }) })),
            { id: 'selectAll', label: t('ws.selectAll'), group: 'actions', hint: shortcutHint('edit.selectAll', keybinds), run: () => selectAll() },
            {
                id: 'paste', label: t('ws.paste'), group: 'actions', hint: shortcutHint('edit.paste', keybinds), run: () => {
                    const center = mapCenter();
                    if (center) {
                        pasteAt(center);
                    }
                },
            },
            { id: 'snap', label: t('ws.snap'), group: 'actions', hint: shortcutHint('edit.snap', keybinds), run: () => setSnap(!useUi.getState().snap) },
            { id: 'appearance', label: t('appearance.toggle'), group: 'actions', hint: shortcutHint('view.appearance', keybinds), run: () => cycleAppearance() },
            { id: 'streamer', label: t('streamer.title'), group: 'actions', hint: shortcutHint('view.streamer', keybinds), run: () => cycleStreamer() },
            { id: 'shortcuts', label: t('shortcuts.title'), group: 'actions', run: () => showDialog('shortcuts') },
            { id: 'share', label: t('share.title'), group: 'actions', run: () => useUi.getState().set({ panel: 'share', sheet: 'half' }) },
            { id: 'back', label: t('common.back'), group: 'actions', run: () => void closeProject() },
            (() => {
                const next = usePrefs.getState().locale === 'en' ? 'de' : 'en';
                // Found by either language's word ("Sprache", "Language", "English", "Deutsch").
                return { id: 'language', label: `${t('settings.language')}: ${next === 'en' ? 'English' : 'Deutsch'}`, meta: next === 'en' ? 'Language' : 'Sprache', group: 'actions' as const, run: () => usePrefs.getState().set({ locale: next }) };
            })(),
        ];
        return [...objects, ...actions];
    }, [project, keybinds, t]);

    const results = useMemo(() => {
        const q = query.trim().toLowerCase();
        return (q ? bestFirst(items, q) : items.filter((item) => item.group === 'actions')).slice(0, 40);
    }, [items, query]);

    if (!open) {
        return null;
    }
    const run = (item: Item | undefined) => {
        if (item) {
            close();
            item.run();
            if (item.group === 'objects' || item.id.startsWith('tool.')) {
                // The arrow keys and Enter now act on what was chosen.
                requestAnimationFrame(() => focusMap());
            }
        }
    };
    return (
        <div className="palette-backdrop" onPointerDown={(event) => {
            if (event.target === event.currentTarget) {
                // Cancel the follow-up mousedown so focus stays where it is restored to.
                event.preventDefault();
                close();
            }
        }}>
            <div className="palette" role="dialog" aria-modal="true" aria-label={t('common.search')} onKeyDown={(event) => {
                // The input is the only tab stop: keep focus inside the modal.
                if (event.key === 'Tab') {
                    event.preventDefault();
                    input.current?.focus();
                }
            }}>
                <div className="palette__search">
                    <Search size={18} />
                    <input
                        ref={input}
                        value={query}
                        placeholder={t('palette.placeholder')}
                        aria-label={t('palette.placeholder')}
                        aria-controls="palette-results"
                        aria-activedescendant={results[active] ? `pal-${results[active].id}` : undefined}
                        onChange={(event) => {
                            setQuery(event.target.value);
                            setActive(0);
                        }}
                        onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) {
                                return;
                            }
                            if (event.key === 'ArrowDown') {
                                setActive((i) => Math.min(results.length - 1, i + 1));
                                event.preventDefault();
                            } else if (event.key === 'ArrowUp') {
                                setActive((i) => Math.max(0, i - 1));
                                event.preventDefault();
                            } else if (event.key === 'Enter') {
                                // Otherwise the same key press also triggers the button that gets the focus back.
                                event.preventDefault();
                                run(results[active]);
                            } else if (event.key === 'Escape') {
                                close();
                            }
                        }}
                    />
                </div>
                <ul id="palette-results" className="palette__list" role="listbox">
                    {results.length === 0 ? <li className="palette__empty">{t('palette.empty')}</li> : null}
                    {results.map((item, i) => (
                        <li key={item.id} id={`pal-${item.id}`} role="option" aria-selected={i === active} className="palette__item" onPointerEnter={() => setActive(i)} onPointerDown={(event) => event.preventDefault()} onClick={() => run(item)}>
                            <span className="palette__label">{item.label}</span>
                            {item.meta ? <span className="palette__meta">{item.meta}</span> : null}
                            {item.hint ? <kbd className="kbd">{item.hint}</kbd> : null}
                        </li>
                    ))}
                </ul>
            </div>
        </div>
    );
}
