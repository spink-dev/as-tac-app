import { createHash } from 'node:crypto';
import type { Plugin } from 'vite';

/**
 * Content-Security-Policy of the built app, as a <meta> in index.html: it holds the same on nginx, on
 * Vercel and offline from the service worker. `frame-ancestors` only works as a header and stays in
 * docker/security-headers.conf and vercel.json.
 *
 * Every other host the app contacts must be listed here; tests/unit/csp.test.ts compares the list with
 * the addresses in the code.
 */
export const CONNECT_HOSTS = [
    // Area download (core/areas/overpass.ts)
    'https://overpass-api.de',
    'https://overpass.private.coffee',
    'https://overpass.openstreetmap.fr',
    // Place search (core/areas/search.ts)
    'https://nominatim.openstreetmap.org',
    // The map in the download dialog (features/areas/AreaDownloadDialog.tsx); MapLibre fetches its tiles
    'https://tile.openstreetmap.org',
    // Terrain (core/terrain)
    'https://tiles.mapterhorn.com',
    'https://download.mapterhorn.com',
];
export const TURNSTILE_HOST = 'https://challenges.cloudflare.com';

export interface CspEnv {
    VITE_SUPABASE_URL?: string;
    VITE_TURNSTILE_SITE_KEY?: string;
}

/** The Supabase project: its API and, for live updates, the WebSocket on the same host. */
function supabaseHosts(address: string | undefined): string[] {
    if (!address) {
        return [];
    }
    const { origin } = new URL(address);
    return [origin, origin.replace(/^http/, 'ws')];
}

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/** Hashes of everything written directly into the page: `<script>` without `src`, or `<style>`. */
export function inlineHashes(html: string, tag: 'script' | 'style'): string[] {
    // What the browser hashes is the text between the tags, with line ends as "\n".
    const blocks = html.replace(/\r\n?/g, '\n').matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, 'gi'));
    return [...blocks].filter(([, attributes]) => !/\ssrc\s*=/i.test(attributes)).map(([, , text]) => sha256(text));
}

export function contentSecurityPolicy(html: string, env: CspEnv): string {
    const turnstile = env.VITE_TURNSTILE_SITE_KEY ? [TURNSTILE_HOST] : [];
    const policy: Record<string, string[]> = {
        'default-src': ["'self'"],
        // WebAssembly: the QR reader. No 'unsafe-eval' and no 'unsafe-inline'.
        'script-src': ["'self'", ...inlineHashes(html, 'script'), "'wasm-unsafe-eval'", ...turnstile],
        // React and MapLibre set styles through the CSSOM, which needs no exception.
        'style-src': ["'self'", ...inlineHashes(html, 'style')],
        'img-src': ["'self'", 'blob:', 'data:'],
        // blob: MapLibre reads image maps from object URLs with fetch.
        'connect-src': ["'self'", 'blob:', ...CONNECT_HOSTS, ...supabaseHosts(env.VITE_SUPABASE_URL)],
        'worker-src': ["'self'", 'blob:'],
        'frame-src': turnstile.length > 0 ? turnstile : ["'none'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
    };
    return Object.entries(policy).map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
}

/** Builds only: the dev server needs inline scripts and its own WebSocket. Must be the last plugin. */
export function cspPlugin(): Plugin {
    let env: CspEnv = {};
    return {
        name: 'as-tac-csp',
        apply: 'build',
        enforce: 'post',
        configResolved(config) {
            env = config.env as CspEnv;
        },
        transformIndexHtml: {
            order: 'post',
            handler(html) {
                // Stylesheets go below the static shell, so it shows before they have arrived. The app's
                // own script still waits for them.
                const links = html.match(/[ \t]*<link\b[^>]*rel="stylesheet"[^>]*>\n?/g) ?? [];
                let page = links.reduce((text, link) => text.replace(link, ''), html);
                if (!page.includes('<!-- styles -->')) {
                    throw new Error('index.html: the place for the stylesheets is missing');
                }
                page = page.replace('<!-- styles -->', () => links.map((link) => link.trim()).join('\n        '));
                const charset = '<meta charset="UTF-8" />';
                if (!page.includes(charset)) {
                    throw new Error('index.html: the place for the Content-Security-Policy is missing');
                }
                // First in the page: a policy holds only for what comes after it.
                return page.replace(charset, () => `${charset}\n        <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(page, env)}" />`);
            },
        },
    };
}
