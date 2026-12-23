import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONNECT_HOSTS, contentSecurityPolicy, inlineHashes, TURNSTILE_HOST } from '../../scripts/csp';

const page = '<script>a()</script><script type="module" src="/x.js"></script><style>b{}</style>';
const directive = (policy: string, name: string) => policy.split('; ').find((part) => part.startsWith(`${name} `)) ?? '';

/** Addresses in the code that the app never contacts itself: links to open, sources of data, comments. */
// www.w3.org is the name of the SVG format, not an address that is opened.
const LINKS_ONLY = ['http://www.w3.org', 
    // XML namespace of GPX files
    'http://www.topografix.com',
    'https://www.ncei.noaa.gov', 'https://github.com', 'https://mapterhorn.com', 'https://www.openstreetmap.org', 'https://loopback.invalid', 'https://openstreetmap.org',
];

function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
        .map((entry) => `${entry.parentPath}/${entry.name}`);
}

describe('Content-Security-Policy', () => {
    it('allows exactly the inline scripts and styles of the page', () => {
        // echo -n 'a()' | openssl dgst -sha256 -binary | base64
        expect(inlineHashes(page, 'script')).toHaveLength(1);
        const policy = contentSecurityPolicy(page, {});
        expect(directive(policy, 'script-src')).toContain(inlineHashes(page, 'script')[0]);
        expect(directive(policy, 'style-src')).toBe(`style-src 'self' ${inlineHashes(page, 'style')[0]}`);
        expect(policy).not.toContain('unsafe-inline');
        expect(policy).not.toContain("'unsafe-eval'");
    });

    it('opens the online services only when they are configured', () => {
        const plain = contentSecurityPolicy(page, { VITE_SUPABASE_URL: '', VITE_TURNSTILE_SITE_KEY: '' });
        expect(plain).not.toContain(TURNSTILE_HOST);
        expect(plain).not.toContain('wss:');
        expect(directive(plain, 'frame-src')).toBe("frame-src 'none'");
        const online = contentSecurityPolicy(page, { VITE_SUPABASE_URL: 'https://abc.supabase.co/', VITE_TURNSTILE_SITE_KEY: 'key' });
        expect(directive(online, 'connect-src')).toMatch(/ https:\/\/abc\.supabase\.co wss:\/\/abc\.supabase\.co$/);
        expect(directive(online, 'script-src')).toContain(TURNSTILE_HOST);
        expect(directive(online, 'frame-src')).toBe(`frame-src ${TURNSTILE_HOST}`);
    });

    it('knows every address in the code', () => {
        const known = new Set([...CONNECT_HOSTS, TURNSTILE_HOST, ...LINKS_ONLY]);
        const unknown = sources('src').filter((file) => !file.includes('/i18n/')).flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/(?:https?|wss?):\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi)]
            .map(([address]) => address).filter((address) => !known.has(address)).map((address) => `${file}: ${address}`));
        expect(unknown).toEqual([]);
    });
});

describe('static shell', () => {
    it('has the colours of the design tokens', () => {
        const html = readFileSync('index.html', 'utf8');
        const tokens = readFileSync('src/ui/styles/tokens.css', 'utf8');
        for (const mode of ['day', 'dark', 'red']) {
            const block = tokens.slice(tokens.indexOf(`[data-appearance='${mode}'] {`));
            const token = (name: string) => new RegExp(`--${name}: ([^;]+);`).exec(block)?.[1];
            const line = html.split('\n').find((text) => text.includes(`[data-appearance='${mode}']`)) ?? '';
            expect(line).toContain(`--shell-bg: ${token('bg')};`);
            expect(line).toContain(`--shell-ink: ${token('ink-3')};`);
        }
    });
});
