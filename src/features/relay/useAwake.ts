import { useEffect, useState } from 'react';

/**
 * Keeps the screen on while `active`. Its own lock, separate from the one of field mode
 * (field/wakelock.ts), so closing a code never lets the screen of a running recording go dark.
 * Returns false when the browser refuses.
 */
export function useAwake(active: boolean): boolean {
    const [ok, setOk] = useState(true);
    useEffect(() => {
        if (!active) {
            return;
        }
        let ended = false;
        let lock: WakeLockSentinel | null = null;
        const ask = async () => {
            if (ended || document.hidden || (lock && !lock.released)) {
                return;
            }
            try {
                const next = await navigator.wakeLock.request('screen');
                if (ended) {
                    void next.release();
                    return;
                }
                lock = next;
                setOk(true);
            } catch (error) {
                console.warn('relay: screen lock', error);
                setOk(false);
            }
        };
        const retry = () => void ask();
        retry();
        document.addEventListener('visibilitychange', retry);
        document.addEventListener('pointerdown', retry);
        return () => {
            ended = true;
            document.removeEventListener('visibilitychange', retry);
            document.removeEventListener('pointerdown', retry);
            void lock?.release().catch(() => undefined);
        };
    }, [active]);
    return ok;
}
