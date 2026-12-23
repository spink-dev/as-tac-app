import { expect, it } from 'vitest';
import { LINKS } from '../../src/core/links';
import { JOIN_PREFIX, LINK_PREFIX } from '../../src/core/files/link';
import { VIEW_PREFIX } from '../../src/core/live/viewLink';

it('the start screen recognises the same links as the code that reads them', () => {
    expect(LINKS).toEqual({ plan: LINK_PREFIX, join: JOIN_PREFIX, view: VIEW_PREFIX });
});
