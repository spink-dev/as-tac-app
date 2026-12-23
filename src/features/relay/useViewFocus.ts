import { useEffect, useRef } from 'react';

/** A new step starts at its top, with the focus on its main action, so keyboard and screen reader follow along. */
export function useViewFocus(view: string) {
    const ref = useRef<HTMLDivElement>(null);
    const first = useRef(view);
    useEffect(() => {
        if (first.current !== view) {
            first.current = '';
            const body = ref.current?.closest<HTMLElement>('.dialog__body');
            body?.scrollTo({ top: 0 });
            const target = ref.current?.querySelector<HTMLElement>('[data-autofocus]') ?? body;
            target?.focus({ preventScroll: true });
        }
    }, [view]);
    return ref;
}
