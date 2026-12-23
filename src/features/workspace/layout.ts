import { useCallback, useEffect, useState } from 'react';

export const NARROW = '(max-width: 760px)';
export const LOW = '(max-height: 520px)';

export function useMedia(query: string): boolean {
    const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
    useEffect(() => {
        const list = window.matchMedia(query);
        const update = () => setMatches(list.matches);
        update();
        list.addEventListener('change', update);
        return () => list.removeEventListener('change', update);
    }, [query]);
    return matches;
}

/**
 * Writes the height of an element into a CSS variable, so what sits next to it keeps clear of it at
 * any text size. Set on the root element because the toasts live outside the workspace.
 */
export function useMeasured(variable: '--top-h' | '--dock-h' | '--stack-h') {
    return useCallback((element: HTMLElement | null) => {
        if (!element) {
            return;
        }
        const root = document.documentElement;
        const write = () => root.style.setProperty(variable, `${Math.ceil(element.getBoundingClientRect().height)}px`);
        const observer = new ResizeObserver(write);
        observer.observe(element);
        write();
        return () => {
            observer.disconnect();
            root.style.removeProperty(variable);
        };
    }, [variable]);
}
