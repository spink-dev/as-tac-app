// Helpers of relay.mjs and relay-admins.mjs: films the code on one screen for the fake camera of another browser.
import { writeFileSync } from 'node:fs';

/** The code on screen as grey pictures (one per shown code), scaled to `size`. */
export async function record(page, count, size) {
    const list = await page.evaluate(async ({ count, size }) => {
        const code = document.querySelector('[data-testid="relay-code"]');
        const paper = getComputedStyle(code.parentElement).backgroundColor;
        const small = document.createElement('canvas');
        small.width = small.height = size;
        const context = small.getContext('2d', { willReadFrequently: true });
        const list = [];
        let last = '';
        const end = Date.now() + 30000;
        while (list.length < count && Date.now() < end) {
            await new Promise(requestAnimationFrame);
            context.fillStyle = paper;
            context.fillRect(0, 0, size, size);
            context.drawImage(code, 0, 0, size, size);
            const { data } = context.getImageData(0, 0, size, size);
            const grey = new Uint8Array(size * size);
            for (let i = 0; i < grey.length; i++) {
                grey[i] = data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114;
            }
            let text = '';
            for (let i = 0; i < grey.length; i += 8192) {
                text += String.fromCharCode(...grey.subarray(i, i + 8192));
            }
            if (text !== last) {
                last = text;
                list.push(btoa(text));
            }
        }
        return list;
    }, { count, size });
    return list.map((text) => Buffer.from(text, 'base64'));
}

/** Those pictures as a 30 fps camera film, which Chromium plays in a loop. `loss`: share of codes that never appear sharp. */
export function shoot(file, pictures, size, loss, { W = 640, H = 480, shots = 3 } = {}) {
    const left = (W - size) >> 1;
    const top = (H - size) >> 1;
    const parts = [Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`)];
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const chroma = Buffer.alloc((W * H) / 2, 128);
    pictures.forEach((picture, n) => {
        const next = pictures[(n + 1) % pictures.length];
        const lost = random() < loss;
        for (let shot = 0; shot < shots; shot++) {
            // The last picture of each code catches the change to the next one.
            const mix = lost ? 0.5 : shots > 2 && shot === shots - 1 ? random() : 0;
            const luma = Buffer.alloc(W * H, 24);
            for (let y = 0; y < size; y++) {
                for (let x = 0; x < size; x++) {
                    const i = y * size + x;
                    const value = picture[i] * (1 - mix) + next[i] * mix;
                    luma[(y + top) * W + x + left] = Math.max(16, Math.min(235, 20 + value * 0.8 + (random() - 0.5) * 36));
                }
            }
            parts.push(Buffer.from('FRAME\n'), luma, chroma);
        }
    });
    writeFileSync(file, Buffer.concat(parts));
}
