/**
 * The deck viewer's loader on the LMS frame's marks, run for real with its
 * imports replaced by recording stubs (`importRouteWithStubs`); kept real:
 * React Router, the marks' readers (`@classmoji/utils/deck-back`) and the
 * return path.
 *
 * Pinned:
 *   - a launch's own deck (`?lti_item=deck`) and a deck the webapp kept in
 *     the LMS page's frame (`?lti_frame=1`) both get the origins the slide
 *     access check handed out (`frameResize`), so the viewer fits the frame;
 *   - only the launch's own deck is `launchItem` (no back arrow): the kept
 *     deck keeps its way back to the class;
 *   - a deck with neither mark gets no origins, and a mark gets none the
 *     check did not hand out (the mark grants nothing).
 */
import { test, expect } from '@playwright/test';

import { importRouteWithStubs, resetRouteStubs } from '../helpers/routeStubs.helpers.ts';

type Loader = (args: {
  request: Request;
  params: Record<string, string | undefined>;
}) => Promise<{ frameResize: unknown; launchItem: unknown }>;

const DECK_ID = '11111111-1111-4111-8111-111111111111';
const CANVAS = 'https://school.instructure.com';

let loader: Loader;

test.beforeAll(async () => {
  loader = (
    await importRouteWithStubs<{ loader: Loader }>(
      // Its own instance: another spec in this worker may load the route
      // with a different set of real imports.
      new URL('../../app/routes/$slideId/route.tsx?frame-mark', import.meta.url),
      ['react-router', '@classmoji/utils/deck-back', '@classmoji/utils/return-path']
    )
  ).loader;
});

const slide = {
  id: DECK_ID,
  title: 'Deck',
  kind: 'DECK',
  classroom_id: 'class-1',
  content_path: 'slides/deck-x',
  is_draft: false,
  is_public: false,
  classroom: {
    id: 'class-1',
    slug: 'class-x',
    status: 'ACTIVE',
    content_repo: 'content',
    git_organization: { login: 'org', provider: 'GITHUB' },
  },
};

/** The viewer's loader for `search`, with the slide access check handing out `origins`. */
const load = (search: string, origins: string[] | null = [CANVAS]) => {
  resetRouteStubs({
    'getPrisma().slide.findUnique': async () => slide,
    assertSlideAccess: async () => ({
      canEdit: false,
      canPresent: false,
      canViewSpeakerNotes: false,
      membership: { role: 'STUDENT' },
      userId: 'student-1',
      accessGrantedVia: 'membership',
      frameResizeOrigins: origins,
    }),
  });
  return loader({
    request: new Request(`http://localhost/${DECK_ID}${search}`),
    params: { slideId: DECK_ID },
  });
};

// MUTATION: fit only the launch's own deck → a deck kept in Canvas's frame
// from the class's navigation keeps the frame's last height; this fails.
test('a deck the webapp kept in the LMS frame fits it, and keeps its back arrow', async () => {
  const kept = await load('?lti_frame=1');
  expect(kept.frameResize).toEqual([CANVAS]);
  expect(kept.launchItem).toBe(false);
});

// MUTATION: hide the arrow on the frame mark too (read it as `launchItem`) →
// the way back to the class is gone; this fails.
test('a launch’s own deck fits the frame and has no back arrow', async () => {
  const own = await load('?lti_item=deck');
  expect(own.frameResize).toEqual([CANVAS]);
  expect(own.launchItem).toBe(true);
});

test('a deck with neither mark fits nothing; a mark gets no origins the check withheld', async () => {
  for (const search of ['', '?lti_frame=0', '?cm_reader=1', '?lti_item=page']) {
    const plain = await load(search);
    expect(plain.frameResize, search).toBeNull();
    expect(plain.launchItem, search).toBe(false);
  }
  expect((await load('?lti_frame=1', null)).frameResize).toBeNull();
});
