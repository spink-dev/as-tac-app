import { config } from 'zod';

// Zod would compile its checks with `new Function`, which the Content-Security-Policy forbids (it asks
// first, and even the question is reported as a violation). Must run before the first check.
config({ jitless: true });
