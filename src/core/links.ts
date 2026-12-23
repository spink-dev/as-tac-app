/**
 * What a link into the app starts with. The same as in `files/link.ts` and `live/viewLink.ts`, whose
 * code the start screen does not need just to recognise a link (tests/unit/links.test.ts compares them).
 */
export const LINKS = { plan: '#plan=', join: '#join=', view: '#view=' } as const;
