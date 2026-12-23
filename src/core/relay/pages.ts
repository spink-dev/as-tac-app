import { FORMATS, layoutOf } from '../roundcode/layout';

/**
 * A round picture carries one or several frames of the same size, after one byte with their number.
 * Fast and safe pictures share the frame size, so the sender can switch in the middle of a transfer
 * and the receiver keeps what it has.
 */
export const FRAME_SIZE = 893;

export type RoundSpeed = 'fast' | 'safe';
export const ROUND: Record<RoundSpeed, { format: string; frames: number }> = {
    fast: { format: 'XL colour', frames: 4 },
    safe: { format: 'L', frames: 1 },
};
export const formatOf = (speed: RoundSpeed) => FORMATS.find(({ name }) => name === ROUND[speed].format)!;

export function joinFrames(frames: readonly Uint8Array[]): Uint8Array {
    const page = new Uint8Array(1 + frames.reduce((sum, frame) => sum + frame.length, 0));
    page[0] = frames.length;
    let at = 1;
    for (const frame of frames) {
        page.set(frame, at);
        at += frame.length;
    }
    return page;
}

export function splitFrames(page: Uint8Array): Uint8Array[] {
    const count = page[0];
    const size = (page.length - 1) / count;
    return count >= 1 && count <= 16 && size >= 1 && Number.isInteger(size) ? Array.from({ length: count }, (_, i) => page.slice(1 + i * size, 1 + (i + 1) * size)) : [];
}

/** Whether the frame size fits both pictures; checked by a test. */
export const fits = (speed: RoundSpeed) => layoutOf(formatOf(speed), 'lines').capacity >= 1 + ROUND[speed].frames * FRAME_SIZE;
