import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { ICON, IconButton } from '../../ui/components';

export interface MenuItem {
    id: string;
    label: string;
    icon: ReactNode;
    run: () => void;
    danger?: boolean;
}

/** «Mehr» with a menu: arrow keys move, Escape and a press elsewhere close it, focus goes back to the button. */
export function RowMenu({ label, items }: { label: string; items: MenuItem[] }) {
    const [open, setOpen] = useState(false);
    const [above, setAbove] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const id = useId();
    const button = () => root.current?.querySelector<HTMLButtonElement>('button');

    const close = (focus: boolean) => {
        setOpen(false);
        if (focus) {
            button()?.focus({ preventScroll: true });
        }
    };

    useEffect(() => {
        if (!open) {
            return;
        }
        menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
        const outside = (event: PointerEvent) => {
            if (!root.current?.contains(event.target as Node)) {
                // A press on another control moves focus there itself; on empty ground it returns here.
                const control = (event.target as Element).closest?.('button, a, input, select');
                close(!control);
            }
        };
        document.addEventListener('pointerdown', outside, true);
        return () => document.removeEventListener('pointerdown', outside, true);
    }, [open]);

    const toggle = () => {
        if (open) {
            close(true);
            return;
        }
        const box = root.current?.getBoundingClientRect();
        setAbove(Boolean(box) && window.innerHeight - box!.bottom < items.length * 48 + 24 && box!.top > items.length * 48);
        setOpen(true);
    };

    const onKeyDown = (event: KeyboardEvent) => {
        const entries = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
        const at = entries.indexOf(document.activeElement as HTMLElement);
        const target = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: entries.length - 1 }[event.key];
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close(true);
        } else if (event.key === 'Tab') {
            close(true);
        } else if (target !== undefined) {
            event.preventDefault();
            entries[(target + entries.length) % entries.length]?.focus();
        }
    };

    return (
        <div className="row-menu" ref={root}>
            <IconButton label={label} tipPos="left" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle} data-testid="plan-menu">
                <MoreHorizontal {...ICON} />
            </IconButton>
            {open ? (
                <div className={`menu ${above ? 'menu--above' : ''}`} id={id} role="menu" aria-label={label} ref={menu} onKeyDown={onKeyDown}>
                    {items.map((item) => (
                        <button
                            key={item.id}
                            type="button"
                            role="menuitem"
                            tabIndex={-1}
                            className={`menu__item ${item.danger ? 'menu__item--danger' : ''}`}
                            onClick={() => {
                                close(true);
                                item.run();
                            }}
                        >
                            {item.icon} {item.label}
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    );
}
