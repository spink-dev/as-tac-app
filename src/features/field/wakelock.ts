import { create } from 'zustand';

/**
 * Keeps the screen on while recording or navigating. The browser drops the lock whenever the page
 * is hidden, and may refuse it (low battery, power saver), so the actual state is tracked and shown.
 */
export type WakeState = 'off' | 'on' | 'failed' | 'unsupported';

interface Sentinel {
    release: () => Promise<void>;
    addEventListener: (type: 'release', fn: () => void) => void;
}
type WakeApi = { request: (type: 'screen') => Promise<Sentinel> };

export const useWake = create<{ state: WakeState }>(() => ({ state: 'off' }));

let wanted = false;
let sentinel: Sentinel | null = null;
let pending = false;

async function acquire() {
    if (!wanted || sentinel || pending || document.hidden) {
        return;
    }
    const api = (navigator as unknown as { wakeLock?: WakeApi }).wakeLock;
    if (!api) {
        useWake.setState({ state: 'unsupported' });
        return;
    }
    pending = true;
    try {
        const lock = await api.request('screen');
        if (!wanted) {
            // Turned off while the request was under way.
            void lock.release().catch(() => undefined);
            return;
        }
        sentinel = lock;
        lock.addEventListener('release', () => {
            if (sentinel !== lock) {
                return;
            }
            sentinel = null;
            if (wanted && !document.hidden) {
                useWake.setState({ state: 'failed' });
            }
        });
        useWake.setState({ state: 'on' });
    } catch {
        if (wanted && !document.hidden) {
            useWake.setState({ state: 'failed' });
        }
    } finally {
        pending = false;
    }
}

export function setWakeWanted(next: boolean) {
    if (next === wanted) {
        return;
    }
    wanted = next;
    if (next) {
        void acquire();
        return;
    }
    const lock = sentinel;
    sentinel = null;
    useWake.setState({ state: 'off' });
    void lock?.release().catch(() => undefined);
}

/** Ask again when the page returns, and on the next tap after a refusal. */
export function installWakeLock(): () => void {
    const retry = () => void acquire();
    document.addEventListener('visibilitychange', retry);
    document.addEventListener('pointerdown', retry);
    return () => {
        document.removeEventListener('visibilitychange', retry);
        document.removeEventListener('pointerdown', retry);
        setWakeWanted(false);
    };
}
