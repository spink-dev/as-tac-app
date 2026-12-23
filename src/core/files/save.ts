/**
 * Chrome's share sheet (Android and desktop) only takes file types from a fixed list and refuses
 * everything else when it is too late to try again. `.astac` is not on it, `.txt` is: there the
 * same bytes go out as `<name>.astac.txt`, which the import recognises by its content.
 * List: components/browser_ui/webshare/android/…/ShareServiceImpl.java in Chromium.
 */
const CHROME_TYPES = /\.(avif|bmp|css|csv|flac|gif|html?|jpe?g|m4a|mp3|mp4|mpe?g|ogg|opus|pdf|png|svg|tiff?|txt|wav|webm|webp)$/i;

export function shareable(file: File, userAgent: string = navigator.userAgent): File {
    if (!/Chrom(e|ium)\//.test(userAgent) || (CHROME_TYPES.test(file.name) && !file.type.startsWith('application/x-'))) {
        return file;
    }
    return new File([file], CHROME_TYPES.test(file.name) ? file.name : `${file.name}.txt`, { type: 'text/plain' });
}

/**
 * Hand a file to the user: the OS share sheet where files can be shared (AirDrop, Quick Share,
 * messengers), otherwise a regular download. `refused`: there is a share sheet, but it did not
 * take the file, which was saved as a download instead; tell the user.
 */
export async function shareFile(blob: Blob, filename: string, title: string): Promise<'shared' | 'downloaded' | 'refused' | 'cancelled'> {
    const file = shareable(new File([blob], filename, { type: blob.type || 'application/octet-stream' }));
    if (typeof navigator.canShare !== 'function') {
        saveFile(blob, filename);
        return 'downloaded';
    }
    if (navigator.canShare({ files: [file] })) {
        try {
            await navigator.share({ files: [file], title });
            return 'shared';
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') {
                return 'cancelled';
            }
            console.warn('share sheet refused the file', error);
        }
    }
    saveFile(blob, filename);
    return 'refused';
}

export function saveFile(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}

let abandon: (() => void) | null = null;

/**
 * Open the system file picker. The input is attached while open: detached inputs are ignored
 * by some browsers. Where the picker has no `cancel` event, a cancelled pick stays pending
 * until the next pick, which settles it (no late `change` is ever dropped).
 */
export function pickFile(accept: string): Promise<File | null> {
    abandon?.();
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.style.position = 'fixed';
        input.style.left = '-9999px';
        input.setAttribute('aria-hidden', 'true');
        let settled = false;
        const done = (file: File | null) => {
            if (settled) {
                return;
            }
            settled = true;
            if (abandon === cancel) {
                abandon = null;
            }
            input.remove();
            resolve(file);
        };
        const cancel = () => done(null);
        abandon = cancel;
        input.addEventListener('change', () => done(input.files?.[0] ?? null), { once: true });
        input.addEventListener('cancel', cancel, { once: true });
        document.body.append(input);
        input.click();
    });
}

export function isIos(): boolean {
    return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
