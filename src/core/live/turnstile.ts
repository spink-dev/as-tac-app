/**
 * Optional bot check at sign-in (Cloudflare Turnstile). Off unless `VITE_TURNSTILE_SITE_KEY` is set
 * at build time; then its script is loaded from Cloudflare only at the moment someone signs in.
 * The person answers a visible check themselves if Cloudflare asks for one.
 */
const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined;
const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TIMEOUT_MS = 120000;

interface Turnstile {
    render(container: HTMLElement, options: Record<string, unknown>): string;
    remove(id: string): void;
}

const api = () => (window as Window & { turnstile?: Turnstile }).turnstile;

let loading: Promise<void> | null = null;

function load(): Promise<void> {
    loading ??= new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = SCRIPT;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => {
            loading = null;
            script.remove();
            reject(new Error('captcha'));
        };
        document.head.append(script);
    });
    return loading;
}

/** A one-time token for the next sign-in, `undefined` when no site key is configured. */
export async function captchaToken(siteKey: string | undefined = SITE_KEY): Promise<string | undefined> {
    if (!siteKey) {
        return undefined;
    }
    await load();
    const turnstile = api();
    if (!turnstile) {
        throw new Error('captcha');
    }
    const box = document.createElement('div');
    box.className = 'online-captcha';
    // Inside an open dialog, so the check is not inert behind it.
    (document.querySelector('dialog[open], [role="dialog"]') ?? document.body).append(box);
    let id: string | undefined;
    let timer = 0;
    try {
        return await new Promise<string>((resolve, reject) => {
            timer = window.setTimeout(() => reject(new Error('captcha')), TIMEOUT_MS);
            id = turnstile.render(box, {
                sitekey: siteKey,
                appearance: 'interaction-only',
                callback: resolve,
                'error-callback': () => reject(new Error('captcha')),
            });
        });
    } finally {
        window.clearTimeout(timer);
        if (id !== undefined) {
            turnstile.remove(id);
        }
        box.remove();
    }
}
