import { useEffect, useState, type ComponentType } from 'react';
import { t, useT } from '../i18n';
import { toast } from '../core/store/ui';
import { recoverFromStaleBuild } from '../core/pwa';

/**
 * Parts of the app that load when they are first needed. Once shown they stay mounted, as if they had
 * been there from the start. The service worker has all of them, so this works without a network too.
 */
export interface OnDemand<P extends object> {
    /** `open` turning true loads and mounts it; `onFail` closes whatever was opened. */
    Part: ComponentType<{ open: boolean; onFail: () => void; props?: P }>;
    /** Loads the code ahead of time. Never rejects: a failure is simply tried again on opening. */
    preload: () => Promise<void>;
}

let quiet = 0;

/**
 * A missing file normally means that the server has a newer build, and the app reloads into it
 * (`core/pwa.ts`). For the parts here that is decided below instead: loading ahead must never reload,
 * and on a dead connection a reload could lose the whole app. Registered when this module loads, so
 * before the listener in `pwa.ts`.
 */
if (typeof window !== 'undefined') {
    window.addEventListener('vite:preloadError', (event) => {
        if (quiet > 0) {
            event.stopImmediatePropagation();
        }
    });
}

/** Whether the server answers right now; `navigator.onLine` is also true on a network without data. */
async function serverAnswers(): Promise<boolean> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    try {
        const response = await fetch(`${import.meta.env.BASE_URL}version.json`, { cache: 'no-store', signal: controller.signal });
        return response.ok;
    } catch {
        return false;
    } finally {
        window.clearTimeout(timer);
    }
}

/** Run background loading; whatever fails in it neither reloads the page nor shows a message. */
export async function quietly(load: () => Promise<unknown>): Promise<void> {
    quiet++;
    try {
        await load();
    } catch (error) {
        console.info('could not load ahead', error);
    } finally {
        quiet--;
    }
}

export function onDemand<P extends object = object>(load: () => Promise<ComponentType<P>>): OnDemand<P> {
    let ready: ComponentType<P> | null = null;
    let pending: Promise<ComponentType<P>> | null = null;
    const get = () => {
        if (!pending) {
            quiet++;
            pending = load().then((component) => {
                ready = component;
                return component;
            }, (error: unknown) => {
                pending = null;
                throw error;
            }).finally(() => {
                quiet--;
            });
        }
        return pending;
    };

    function Part({ open, onFail, props }: { open: boolean; onFail: () => void; props?: P }) {
        const text = useT();
        const [Content, setContent] = useState<ComponentType<P> | null>(() => (open ? ready : null));
        const [slow, setSlow] = useState(false);
        useEffect(() => {
            if (!open || Content) {
                return;
            }
            if (ready) {
                setContent(() => ready);
                return;
            }
            let current = true;
            const timer = window.setTimeout(() => setSlow(true), 300);
            get().then((component) => {
                if (current) {
                    setContent(() => component);
                }
            }, async (error: unknown) => {
                console.warn('part of the app failed to load', error);
                const answers = await serverAnswers();
                if (current) {
                    onFail();
                    if (answers) {
                        // Gone from a server that is there: another build. Also after a dropout, because
                        // a browser may remember the failure until the page loads again. Saves first.
                        void recoverFromStaleBuild();
                    } else {
                        toast(t('load.missing'), { tone: 'warn' });
                    }
                }
            }).finally(() => {
                window.clearTimeout(timer);
                setSlow(false);
            });
            return () => {
                current = false;
                window.clearTimeout(timer);
            };
        }, [open, Content, onFail]);
        if (Content) {
            return <Content {...(props ?? {} as P)} />;
        }
        return open && slow ? <div className="on-demand" role="status">{text('common.loading')}</div> : null;
    }

    return { Part, preload: () => (ready ? Promise.resolve() : quietly(get)) };
}
