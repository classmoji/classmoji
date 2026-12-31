/**
 * Every place outside the webapp that reads a session, sorted by what a
 * confined launch session (an LMS learner's, held to one classroom as STUDENT)
 * gets there. `getAuthSession` answers one only when asked with
 * `allowConfined`; `auth.api.getSession` and a session row answer it always.
 * Read from disk, comments left out: a new reader in no list fails here, so
 * whoever adds one decides on purpose. The webapp has its own
 * (`apps/webapp/app/__tests__/confinedSessionReaders.manifest.test.ts`).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stripComments } from '@classmoji/utils/testing/route-actions';

const APPS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../apps');
const DIRS = [
  'pages/app',
  'pages/server.ts',
  'slides/app',
  'slides/server',
  'slides/server.ts',
  'collab/src',
  'admin/app',
  'mcp/src',
  'hook-station/src',
];

const READERS =
  /(?<![\w$.])(getAuthSession|requireAuth|embedSession)\s*\(|\bapi\.getSession\s*\(|\bsession\.find\w+\s*\(/;
/** Answers a confined session: asks for one, or reads the mark itself. */
const OPTS_IN = /allowConfined(?!\s*:\s*false)|\bconfinedMarkerOf\b|\blti_classroom_id\b/;

/** Reads a confined session on purpose; what it answers. */
const CONFINED: Record<string, string> = {
  'pages/app/root.tsx': 'its own classroom’s pages and forms; elsewhere no session',
  'pages/app/forms/fill/classroomForm.server.ts': 'its own classroom’s forms',
  'pages/app/routes/$classroomSlug/route.tsx':
    'its own classroom’s page index; the staff action reads it as signed out',
  'pages/app/routes/$classroomSlug.$pageId/route.server.ts':
    'its own classroom’s pages; the staff action reads it as signed out',
  'pages/app/routes/$classroomSlug.lexicon/lexiconPageDeps.server.ts':
    'its own classroom’s Lexicon page (`lexiconViewer`)',
  'pages/app/routes/api.code-exercise-token/route.ts': 'refuses it a token, on any page',
  'pages/app/routes/code-exercises.signed-out/route.tsx':
    'whose saved code to keep on the device: only the user id of the caller',
  'pages/app/routes/api.page-comments/route.ts': 'its own classroom’s page comments',
  'pages/app/routes/api.page-sections/route.ts': 'its own ticks and unlocks',
  'pages/app/site/tenant.server.ts': 'a member of its own classroom’s site only',
  'pages/app/utils/auth.server.ts':
    '`assertPageAccess`: signed out unless its caller passes `allowConfined`, then its own classroom only',
  'pages/app/utils/lexiconApiDeps.server.ts': 'its own classroom’s lexicon (`lexiconViewer`)',
  'slides/app/root.server.ts': 'its own classroom’s decks; elsewhere no session',
  'slides/app/routes/api.slides.$slideId.code-exercise-token/route.ts':
    'refuses it a token, on any deck',
  'slides/app/routes/code-exercises.signed-out/route.tsx':
    'whose saved code to keep on the device: only the user id of the caller',
  'slides/app/utils/codeExercises.server.ts': 'no runner: a deck’s exercises show their code only',
  'slides/app/routes/content.$org.$repo.$/route.tsx':
    'its own classroom’s content, as STUDENT (`confineMemberships`)',
  'slides/server.ts': 'its own classroom’s decks, from our own pages only (`socketSessionUser`)',
  'collab/src/session.ts': 'checked live and held to its own classroom (`resolveConfinement`)',
  'mcp/src/auth/jwtAccessToken.ts': 'refuses an app’s token whose session is one',
};

/** Reads a confined session as signed out. */
const SIGNED_OUT: Record<string, string> = {
  'pages/app/routes/_index/route.tsx': 'the class list',
  'pages/app/routes/api.pages.$classroomSlug/route.ts': 'the staff page list',
  'slides/app/routes/_index/route.tsx': 'the deck list and its staff action',
  'slides/app/routes/api.test.update-visibility/route.tsx': 'a test route',
};

/** Reads a session row that is not the caller's way in. */
const OTHER: Record<string, string> = {
  'admin/app/routes/_shell.people_.$id/route.server.ts':
    'counts the open sessions of the person on screen, for a platform admin',
  'mcp/src/auth/internalToken.ts':
    'a turn’s View as session, which must name its admin; a confined one is read by `liveConfinedSession`',
};

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap(entry => {
    if (entry === '__tests__' || /\.(test|spec)\.\w+$/.test(entry)) return [];
    const full = join(path, entry);
    return statSync(full).isDirectory() || /\.(tsx?|jsx?)$/.test(entry) ? files(full) : [];
  });
}

const readers = new Map(
  DIRS.flatMap(dir => files(join(APPS_DIR, dir))).flatMap(file => {
    const text = stripComments(readFileSync(file, 'utf8'));
    return READERS.test(text) ? [[relative(APPS_DIR, file), text] as const] : [];
  })
);

describe('session readers outside the webapp', () => {
  it('sorts every reader into exactly one list, and lists nothing else', () => {
    const listed = [CONFINED, SIGNED_OUT, OTHER].flatMap(Object.keys);
    expect(listed.sort()).toEqual([...readers.keys()].sort());
  });

  it('reads the session the way its list says', () => {
    const optIn = [...readers].filter(([, text]) => OPTS_IN.test(text)).map(([file]) => file);
    expect(optIn.sort()).toEqual(Object.keys(CONFINED).sort());
  });

  it('a session read any way is a reader', () => {
    for (const text of [
      'await getAuthSession(request)',
      'await auth.api.getSession({ headers })',
      'await getPrisma().session.findUnique({ where: { token } })',
    ]) {
      expect(READERS.test(text)).toBe(true);
    }
  });
});
