// Map previews of the catalogue fields: one small sketch per field, made from public/maps with the
// same code the app uses for downloaded areas. Run after `npm run map:build` (Node 22.18 or newer):
//   node scripts/build-previews.mjs
// tests/unit/previews.test.ts fails when a preview no longer belongs to its field's data.
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { makeSketch } from '../src/features/library/preview/sketch.ts';

const root = new URL('..', import.meta.url);
const target = new URL('src/features/library/preview/fields/', root);
const { fields } = JSON.parse(readFileSync(new URL('src/config/maps.json', root), 'utf8'));
const names = new Set(fields.map((field) => `${field.id}.json`));
for (const file of readdirSync(target)) {
    if (!names.has(file)) {
        rmSync(new URL(file, target));
    }
}
let total = 0;
let largest = 0;
for (const field of fields) {
    const data = JSON.parse(readFileSync(new URL(`public${field.file}`, root), 'utf8'));
    const text = JSON.stringify(makeSketch(data, field.bounds, field.sha256, 'thumb'));
    writeFileSync(new URL(`${field.id}.json`, target), `${text}\n`);
    total += text.length;
    largest = Math.max(largest, text.length);
}
console.log(`${fields.length} previews, ${Math.round(total / 1024)} KB, largest ${Math.round(largest / 1024)} KB`);
