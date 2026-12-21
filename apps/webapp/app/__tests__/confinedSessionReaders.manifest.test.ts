/**
 * Every place in the webapp that reads the session directly, sorted by what a
 * confined launch session (an LMS learner's, held to one classroom as STUDENT)
 * gets there. Read from disk, comments left out: a new reader that is in
 * neither list fails here, so whoever adds one decides on purpose.
 *
 *   - CONFINED: reads it on purpose (`getAuthSession(…, { allowConfined: true })`,
 *     `embedSession`, which reads it so, or better-auth's own read followed by
 *     `confinedMarkerOf`), and answers it as this file says.
 *   - REFUSED: an account feature (create and import, the example classroom,
 *     the join link, user settings, notifications, pins, feedback board
 *     writes). It reads through `accountSession`, `requireAccountSession` or
 *     `checkAuth` (utils/confinedSession.server.ts), which answer a confined
 *     session 403 "Open this class from your LMS, or sign in." and anyone else
 *     as a bare read would. A bare read in the same file is allowed only where
 *     ALSO_BARE says why.
 *   - SIGNED_OUT: a bare `getAuthSession` or `requireAuth`, which reads a
 *     confined session as no session at all (a redirect to sign in, an empty
 *     answer, or 401).
 *   - LINK_FLOW: the LTI link screen, which reads only its own link state's
 *     link session (`linkScreen`) and answers View as with its notice.
 *
 * The link flow's endpoints in packages/auth (the code send and verify, the
 * confirm, an email sign-up or sign-in naming the link screen) and
 * `linkScreen` refuse a browser viewing as someone: pinned below from their
 * source, and by packages/auth's link suite.
 *
 * View as is refused by better-auth's own hook before any route runs
 * (packages/auth/src/lti/confinedHooks.ts). Classroom gates
 * (`assertClassroomAccess` and the `require*` helpers) are not direct readers:
 * they admit a confined session in its own classroom as STUDENT only, and are
 * pinned in packages/auth.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { stripComments } from './support/webActions.ts';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const READERS =
  /(?<![\w$.])(getAuthSession|requireAuth|checkAuth|readBetterAuthSession|accountSession|requireAccountSession|linkScreen|embedSession)\s*\(|auth\.api\.getSession\s*\(/;
const REFUSING = /(?<![\w$.])(accountSession|requireAccountSession|checkAuth)\s*\(/;
const BARE = /(?<![\w$.])(getAuthSession|requireAuth)\s*\(/;
const OPTS_IN = /allowConfined\s*:\s*true|confinedMarkerOf\s*\(|(?<![\w$.])embedSession\s*\(/;

/** Reads a confined session on purpose; what it answers. */
const CONFINED: Record<string, string> = {
  'root.tsx':
    'its own classroom’s student pages and the LTI screens only; / and the picker go to its classroom; every other page answers "Open this class from your LMS, or sign in."',
  'routes/_index/route.tsx': 'sends it to its own classroom',
  'routes/oauth.consent/route.tsx': 'refuses it with "Open this class from your LMS, or sign in."',
  'routes/lti.continue-as/route.tsx':
    'an LTI screen: the name of the full session a launch asks about (a launch session sent beside it still gives a name)',
  'routes/lti.deep-link/gate.server.ts':
    'the deep linking picker and its response: an OWNER or TEACHER with a whole session picks; a launch session reads as signed out, marked so the picker’s "Sign in" signs it out first',
  'routes/lti.report/route.ts':
    'the learner’s "This isn’t my account": its own launch session’s pairing only, then signed out',
  'routes/lti.embed/route.ts':
    'a Coursera plugin item’s frame (`embedSession`): a launch session of the course link it names goes to the item in its own classroom, setting the frame’s copy of it when read through first-party cookies; any other session gets the card',
  'utils/betterAuthSession.server.ts':
    'better-auth’s read; each caller checks `confinedMarkerOf` itself',
  'utils/confinedSession.server.ts': 'the account-feature refusal itself',
};

/** An account feature: a confined session is refused with the message. */
const REFUSED: Record<string, string> = {
  'routes/_user.create-classroom/action.ts': 'create a classroom',
  'routes/_user.create-classroom/route.tsx': 'create a classroom',
  'routes/_user.import-classroom/action.ts': 'import a classroom',
  'routes/_user.import-classroom/route.tsx': 'import a classroom',
  'routes/_user.select-organization/route.tsx': 'the class picker’s actions',
  'routes/_user.settings.appearance/route.tsx': 'user settings',
  'routes/_user.settings.billing/route.tsx': 'user settings: billing',
  'routes/_user.settings.connections/route.tsx': 'user settings: connected accounts',
  'routes/_user.settings.general/route.tsx': 'user settings: address, password, school id',
  'routes/_user.settings.notifications/route.tsx': 'user settings: notifications',
  'routes/api.$operation/route.ts': 'staff operations',
  'routes/api.classrooms.$id.pin/route.ts': 'pins',
  'routes/api.classrooms.availability/route.ts': 'create a classroom',
  'routes/api.classrooms.reorder-pins/route.ts': 'pins',
  'routes/api.example-classroom/route.ts': 'the example classroom',
  'routes/api.feedback/route.ts': 'feedback board writes',
  'routes/api.notifications.dismiss/route.ts': 'notifications',
  'routes/api.notifications.read/route.ts': 'notifications',
  'routes/connect.gitlab/route.ts': 'user settings: connecting a Gitlab account',
  'routes/connect.gitlab_.callback/route.ts': 'user settings: connecting a Gitlab account',
  'routes/join.$code/route.tsx': 'the class invite link',
  'utils/helpers.ts': 'checkAuth',
};

/** A REFUSED file's bare read, and why it is safe. */
const ALSO_BARE: Record<string, string> = {
  'routes/_user.create-classroom/action.ts': 'inside checkAuth, which has already refused',
  'routes/api.$operation/route.ts': 'inside checkAuth, which has already refused',
  'routes/_user.select-organization/route.tsx':
    'the loader, which redirects a session it reads as signed out to / before reading anything',
  'utils/helpers.ts': 'addAuditLog, whose callers are all owner or staff routes',
};

/** Reads a confined session as signed out. */
const SIGNED_OUT: Record<string, string> = {
  'routes/_user/route.tsx': 'the account layout: an empty bell when signed out',
  'routes/admin.$class.settings.danger-zone/route.tsx': 'owner settings',
  'routes/admin.$class.settings.repos/route.tsx': 'owner settings',
  'routes/api.classroom-tour.complete/route.ts': 'the classroom tour (not shown to it)',
  'routes/api.onboarding.complete/route.ts': 'the onboarding tour (not shown to it)',
  'routes/api.quiz/route.ts':
    'the View as and staff preview token read; its classroom gate admits the launch session itself',
  'routes/api.quiz-chat.session/route.ts':
    'the web session and View as read; its classroom gate admits the launch session itself',
  'routes/api.survey.answer/route.ts': 'account surveys',
  'routes/api.unsplash/route.ts': 'staff image search',
  'routes/feedback/route.tsx': 'the public feedback board, read as signed out',
  'routes/lti.bind/route.tsx': 'an LTI screen that needs a whole session',
  'routes/registration/route.tsx': 'a first address (refused for a launch-only account too)',
  'routes/site-return/route.tsx': 'the class-site return',
  'utils/feedbackViewer.server.ts': 'the public feedback board, read as signed out',
  'utils/studentRouteRedirect.server.ts': 'the staff redirect after a student gate refusal',
};

/** Reads the link state's own link session only (`linkScreen`); answers View as with its notice. */
const LINK_FLOW: Record<string, string> = {
  'routes/lti.link/route.tsx': 'the link screen: its state’s link session, or signed out',
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' ? [] : files(full);
    return /\.(tsx?|jsx?)$/.test(entry) && !/\.test\./.test(entry) ? [full] : [];
  });
}

const readers = new Map(
  files(APP_DIR).flatMap(file => {
    const text = stripComments(readFileSync(file, 'utf8'));
    return READERS.test(text) ? [[relative(APP_DIR, file), text] as const] : [];
  })
);

describe('confined session readers', () => {
  it('finds the readers, so this file cannot pass by finding nothing', () => {
    expect(readers.size).toBeGreaterThanOrEqual(35);
  });

  const LISTS = { CONFINED, REFUSED, SIGNED_OUT, LINK_FLOW };

  it('sorts every reader into exactly one list', () => {
    const wrong = [...readers.keys()].flatMap(file => {
      const lists = Object.entries(LISTS).filter(([, list]) => file in list);
      return lists.length === 1 ? [] : [`${file}: in ${lists.length} lists`];
    });
    expect(wrong).toEqual([]);
  });

  it('lists no file that no longer reads the session', () => {
    const listed = [...Object.values(LISTS).flatMap(Object.keys), ...Object.keys(ALSO_BARE)];
    expect(listed.filter(file => !readers.has(file))).toEqual([]);
    expect(Object.keys(ALSO_BARE).filter(file => !(file in REFUSED))).toEqual([]);
  });

  it('reads the session the way each list says', () => {
    const wrong = [...readers].flatMap(([file, text]) => {
      const optsIn = OPTS_IN.test(text);
      const refuses = REFUSING.test(text);
      const bare = BARE.test(text);
      if (file in CONFINED && !optsIn && file !== 'utils/betterAuthSession.server.ts') {
        return [`${file}: listed CONFINED but never opts in`];
      }
      if (file in REFUSED && !refuses) return [`${file}: listed REFUSED but never refuses`];
      if (file in REFUSED && bare && !(file in ALSO_BARE)) {
        return [`${file}: listed REFUSED but also reads bare`];
      }
      if (file in REFUSED && optsIn) return [`${file}: listed REFUSED but opts in`];
      if (file in SIGNED_OUT && (optsIn || refuses)) {
        return [`${file}: listed SIGNED_OUT but opts in or refuses`];
      }
      if (file in LINK_FLOW && (optsIn || refuses || bare || !/'viewing_as'/.test(text))) {
        return [`${file}: listed LINK_FLOW but reads another way, or lets View as through`];
      }
      return [];
    });
    expect(wrong).toEqual([]);
  });

  it('reads an unlisted reader as a failure', () => {
    const text = 'export const loader = async ({ request }) => getAuthSession(request);';
    expect(READERS.test(text)).toBe(true);
    for (const list of Object.values(LISTS)) {
      expect('routes/new-thing/route.tsx' in list).toBe(false);
    }
  });
});

describe('the link flow refuses View as', () => {
  const LTI_DIR = resolve(APP_DIR, '../../../packages/auth/src/lti');
  const source = (file: string) => stripComments(readFileSync(join(LTI_DIR, file), 'utf8'));
  /** The text of `name`'s body: from its declaration to the next top-level one. */
  const bodyOf = (text: string, start: RegExp) => {
    const at = text.search(start);
    expect(at).toBeGreaterThanOrEqual(0);
    const rest = text.slice(at + 1);
    const next = rest.search(
      /\n(?:export )?(?:async )?function |\n {6}lti\w+: createAuthEndpoint\(/
    );
    return next < 0 ? rest : rest.slice(0, next);
  };

  it.each(['ltiLinkSend', 'ltiLinkVerify', 'ltiLinkConfirm'])(
    '%s refuses it before reading the link',
    endpoint => {
      const body = bodyOf(source('plugin.ts'), new RegExp(`\\b${endpoint}: createAuthEndpoint\\(`));
      const refusal = body.indexOf('refuseViewingAs(');
      expect(refusal).toBeGreaterThanOrEqual(0);
      expect(refusal).toBeLessThan(body.indexOf('ltiLink.'));
    }
  );

  it('the sign-in and sign-up rule naming the link screen refuses it', () => {
    expect(bodyOf(source('linkHooks.ts'), /function linkSignInRule\(/)).toMatch(
      /requestViewingAs\(/
    );
  });

  it('the link screen’s read answers it before the state', () => {
    // `browserViewingAs` is `requestViewingAs` over the request's headers.
    expect(source('handlers.ts')).toMatch(
      /export const browserViewingAs = \(request: Request\) =>\s*requestViewingAs\(request\.headers, AUTH_SECRET\);/
    );
    const body = bodyOf(source('handlers.ts'), /function linkScreen\(/);
    expect(body.indexOf('browserViewingAs(')).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('browserViewingAs(')).toBeLessThan(body.indexOf('readLink('));
  });
});
