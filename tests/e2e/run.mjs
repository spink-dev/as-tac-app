// Runs every browser scenario against a running preview (npm run preview → :4000) and fails on any failed check.
// Scenarios use separate browsers, so a few run side by side: E2E_JOBS=1 runs them one after the other.
// Names as arguments run only those: node tests/e2e/run.mjs live share
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';

const all = readdirSync(new URL('.', import.meta.url))
    .filter((file) => file.endsWith('.mjs') && file !== 'run.mjs' && !file.startsWith('_'))
    .map((file) => file.slice(0, -4))
    .sort();
const wanted = process.argv.slice(2);
const queue = wanted.length ? [...wanted] : all;
const jobs = Math.max(1, Number(process.env.E2E_JOBS) || 3);
let failed = 0;

function run(name) {
    return new Promise((resolve) => {
        const started = Date.now();
        let output = '';
        const child = spawn(process.execPath, [`tests/e2e/${name}.mjs`], { env: process.env });
        const timer = setTimeout(() => child.kill('SIGKILL'), 300000);
        const collect = (chunk) => {
            output += chunk;
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        child.on('close', (status) => {
            clearTimeout(timer);
            const seconds = ((Date.now() - started) / 1000).toFixed(1);
            if (status === 0 && /^skipped:/m.test(output)) {
                console.log(`skip ${name}: ${output.match(/^skipped:.*/m)[0]}`);
                resolve();
                return;
            }
            const ok = status === 0 && !/check failed|^FAIL|Error:/m.test(output) && /no page errors/.test(output);
            failed += ok ? 0 : 1;
            console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${seconds} s)`);
            if (!ok) {
                console.log(output.split('\n').slice(-25).join('\n'));
            }
            resolve();
        });
    });
}

await Promise.all(Array.from({ length: jobs }, async () => {
    while (queue.length) {
        await run(queue.shift());
    }
}));
process.exit(failed ? 1 : 0);
