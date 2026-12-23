// Helpers of relay.mjs and relay-admins.mjs: films the code on one screen for the fake camera of another browser.
import { writeFileSync } from 'node:fs';

/** The code on screen as colour pictures (one per shown code; red, green, blue), scaled to `size` (a side, or width and height). */
export async function record(page, count, size, selector = '[data-testid="relay-code"]') {
    const [width, height] = [size].flat().concat(size).slice(0, 2);
    const list = await page.evaluate(async ({ count, width, height, selector }) => {
        const code = document.querySelector(selector);
        const paper = getComputedStyle(code.parentElement).backgroundColor;
        const small = document.createElement('canvas');
        small.width = width;
        small.height = height;
        const context = small.getContext('2d', { willReadFrequently: true });
        const list = [];
        let last = '';
        const end = Date.now() + 30000;
        while (list.length < count && Date.now() < end) {
            await new Promise(requestAnimationFrame);
            context.fillStyle = paper;
            context.fillRect(0, 0, width, height);
            context.drawImage(code, 0, 0, width, height);
            const { data } = context.getImageData(0, 0, width, height);
            const seen = new Uint8Array(3 * width * height);
            for (let i = 0; i < width * height; i++) {
                for (let c = 0; c < 3; c++) {
                    seen[i * 3 + c] = data[i * 4 + c];
                }
            }
            let text = '';
            for (let i = 0; i < seen.length; i += 8192) {
                text += String.fromCharCode(...seen.subarray(i, i + 8192));
            }
            if (text !== last) {
                last = text;
                list.push(btoa(text));
            }
        }
        return list;
    }, { count, width, height, selector });
    return list.map((text) => Object.assign(Buffer.from(text, 'base64'), { width, height }));
}

/** Those pictures as a 30 fps camera film, which Chromium plays in a loop. `loss`: share of codes that never appear sharp. */
export function shoot(file, pictures, loss, { W = 640, H = 480, shots = 3 } = {}) {
    const parts = [Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`)];
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    // Every colour of the camera also sees some of the others; the film has colour at half the resolution.
    const MIX = [[0.78, 0.18, 0.04], [0.14, 0.72, 0.14], [0.04, 0.24, 0.72]];
    const seen = [0, 0, 0];
    pictures.forEach((picture, n) => {
        const next = pictures[(n + 1) % pictures.length];
        const { width, height } = picture;
        const left = (W - width) >> 1;
        const top = (H - height) >> 1;
        const lost = next.width === width && next.height === height && random() < loss;
        for (let shot = 0; shot < shots; shot++) {
            // The last picture of each code catches the change to the next one.
            const mix = lost ? 0.5 : shots > 2 && next.width === width && next.height === height && shot === shots - 1 ? random() : 0;
            const luma = Buffer.alloc(W * H, 24);
            const blue = new Float32Array((W * H) / 4);
            const red = new Float32Array((W * H) / 4);
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const i = 3 * (y * width + x);
                    for (let c = 0; c < 3; c++) {
                        seen[c] = 0;
                        for (let k = 0; k < 3; k++) {
                            seen[c] += MIX[c][k] * (picture[i + k] * (1 - mix) + next[i + k] * mix);
                        }
                    }
                    const value = seen[0] * 0.299 + seen[1] * 0.587 + seen[2] * 0.114;
                    luma[(y + top) * W + x + left] = Math.max(16, Math.min(235, 20 + value * 0.8 + (random() - 0.5) * 36));
                    const at = ((y + top) >> 1) * (W / 2) + ((x + left) >> 1);
                    blue[at] += ((seen[2] - value) * 0.564 * 0.8) / 4;
                    red[at] += ((seen[0] - value) * 0.713 * 0.8) / 4;
                }
            }
            parts.push(Buffer.from('FRAME\n'), luma, Buffer.from(blue.map((v) => 128 + v)), Buffer.from(red.map((v) => 128 + v)));
        }
    });
    writeFileSync(file, Buffer.concat(parts));
}
