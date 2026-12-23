import { describe, expect, it } from 'vitest';
import { createFrames, FrameCollector } from '../../src/core/relay/fountain';
import { fits, FRAME_SIZE, joinFrames, ROUND, splitFrames } from '../../src/core/relay/pages';

describe('frames in round pictures', () => {
    it('fit the fast and the safe picture', () => {
        expect(fits('fast')).toBe(true);
        expect(fits('safe')).toBe(true);
    });

    it('come out as they went in, and nonsense gives none', () => {
        const frames = [1, 2, 3].map((n) => new Uint8Array(20).fill(n));
        expect(splitFrames(joinFrames(frames))).toEqual(frames);
        expect(splitFrames(new Uint8Array(0))).toEqual([]);
        expect(splitFrames(Uint8Array.of(0, 1, 2))).toEqual([]);
        expect(splitFrames(Uint8Array.of(4, 1, 2))).toEqual([]);
    });

    it('go on where they were when the sender switches between fast and safe', async () => {
        const payload = Uint8Array.from({ length: 60_000 }, (_, i) => (i * i * 31 + (i >> 5)) & 255);
        const source = await createFrames(payload, FRAME_SIZE);
        const collector = new FrameCollector();
        let shown = 0;
        let got = 0;
        for (const speed of ['fast', 'fast', 'safe', 'safe', 'fast'] as const) {
            for (let i = 0; i < 5; i++) {
                for (const frame of splitFrames(joinFrames(Array.from({ length: ROUND[speed].frames }, () => source.frame(shown++))))) {
                    const result = await collector.push(frame);
                    if (result.state === 'done') {
                        expect(result.payload).toEqual(payload);
                        return;
                    }
                    expect(result.state).toBe('progress');
                    got += 1;
                    expect(result).toMatchObject({ got });
                }
            }
        }
        expect.fail('not complete');
    });
});
