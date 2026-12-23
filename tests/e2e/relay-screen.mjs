// The ground of a field sent as the code across the whole screen; everything else as in relay-terrain.mjs.
process.env.RELAY_CODE = 'screen';
await import('./relay-terrain.mjs');
