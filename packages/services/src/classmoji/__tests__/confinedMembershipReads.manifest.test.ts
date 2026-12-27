/**
 * Every direct read of classroom membership rows in the server code a
 * confined launch session (an LMS learner's, held to one classroom as
 * STUDENT) can reach, sorted by what such a session gets there. Read from
 * disk, comments left out, grouped by file: a new file with a membership read
 * that is in no list fails here, and so does a listed file that no longer
 * reads memberships.
 *
 *   - CONFINED: the read applies the confined rule (`confinedRoles` and its
 *     copies, `confinedMembershipWhere`, `sessionInClassroom`, …), or runs only
 *     after a gate that does (`assertClassroomAccess`, `assertSlideAccess`,
 *     the MCP's `resolveClassroomContext`).
 *   - STAFF_ONLY: reachable only past an OWNER, TEACHER or ASSISTANT gate,
 *     which a confined session never passes.
 *   - NO_SESSION: runs where no session exists yet.
 *   - SIGNED_OUT_FOR_CONFINED: the surface reads the session without
 *     `allowConfined` (a confined session is no session there), or refuses a
 *     confined session before the read (`checkAuth`, `accountSession`,
 *     `requireAccountSession`, a full-session-only check).
 *   - UNSURE: the read neither applies the rule nor sits behind one of the
 *     above, and the reason says what was checked.
 *
 * A read is one of: `.classroomMembership.<findFirst|findMany|findUnique|
 * count|aggregate|groupBy>(`; the `classroom_memberships` table in SQL; the
 * User relation `classroom_memberships: {…}` in an include, select or where;
 * the Classroom relation `memberships: {…}` filtered or selected by a
 * membership column (`role`, `has_accepted_invite`, `is_test_student`): the
 * bare name `memberships` is also Team's relation to TeamMembership, which has
 * none of those columns, so a Classroom relation read without one is not
 * detected;
 * a reader of `classroomMembership.service.ts` (every export there is sorted
 * into READERS or NOT_READERS below, so a new one fails until sorted);
 * `classroom.findByUserId(` (classrooms through the user's memberships);
 * `findClassroomRole(` and `resolveHighestMembership(` (role reads over the
 * rows); and any import of the membership service or the role-read module.
 *
 * Each category also checks for its marker in the file (or in every `via`
 * file it is reached through, for a helper that holds no gate itself): a CONFINED entry names
 * the rule or a confining gate, a STAFF_ONLY entry a staff gate, a
 * SIGNED_OUT_FOR_CONFINED entry a session read that drops a confined session.
 * A check of the text: the gates' own tests pin what they answer.
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, stripComments } from '@classmoji/utils/testing/route-actions';

/** The server code scanned (directories, and single server entry files). */
const SCOPES = [
  'apps/webapp/app',
  'apps/webapp/server',
  'apps/webapp/server.ts',
  'apps/pages/app',
  'apps/pages/server.ts',
  'apps/slides/app',
  'apps/slides/server',
  'apps/slides/server.ts',
  'apps/collab/src',
  'apps/mcp/src',
  'packages/auth/src',
];
const SKIP_DIRS = new Set(['__tests__', 'tests', 'node_modules', 'build', 'dist', '.react-router']);

const SERVICE_FILE = 'packages/services/src/classmoji/classroomMembership.service.ts';

/** The membership service's exports that read rows. */
const READERS = [
  'findByClassroomAndUser',
  'findStudentByLoginInClassroom',
  'findStudentsWithGitLogin',
  'countStudentsWithoutGitLogin',
  'findByUserId',
  'findByClassroomId',
  'findStudents',
  'findStaff',
  'findGraders',
  'findUserIdInClassroom',
  'isTestStudent',
  'countUserMembershipsInGitOrg',
  'shouldRemoveFromGitOrg',
  'enrolledByLaunchAlone',
  'findUsersByRole',
  'findUsersByRoles',
  'countByRole',
  'isMember',
  'rolesInClassroom',
  'studentsInClassroomByIds',
  'hasRole',
];
/** Its other exports: writes, a constant and a pure helper. */
const NOT_READERS = [
  'create',
  'upsert',
  'update',
  'acceptPendingInvite',
  'updateById',
  'updateInClassroom',
  'grantOwnerCompanions',
  'OWNER_COMPANION_ROWS',
  'rolesLeavingWith',
  'remove',
  'removeById',
  'createMany',
  'clearLaunchEnrolment',
];

const READS: Record<string, RegExp> = {
  prisma:
    /\.classroomMembership\s*\.\s*(?:findFirst|findFirstOrThrow|findMany|findUnique|findUniqueOrThrow|count|aggregate|groupBy)\s*\(/,
  sql: /\b(?:FROM|JOIN)\s+"?classroom_memberships\b/i,
  relation: /\bclassroom_memberships\s*:\s*(?:true\b|\{)/,
  classroomRelation:
    /(?<![\w$.])memberships\s*:\s*\{\s*(?:some|every|none|where|select|include)\s*:\s*\{[^{}]*\b(?:role|has_accepted_invite|is_test_student)\s*:/,
  service: new RegExp(`classroomMembership(?:Service)?\\s*\\.\\s*(?:${READERS.join('|')})\\s*\\(`),
  classroomsOfUser: /classroom(?:Service)?\s*\.\s*findByUserId\s*\(/,
  roleRead: /(?<![\w$.])(?:findClassroomRole|resolveHighestMembership)\s*\(/,
  moduleImport:
    /from\s+['"](?:@classmoji\/services\/classroom-membership|@classmoji\/auth\/classroom-role)['"]/,
};

/** Markers each category's file (or its `via` file) must show. */
const MARKERS = {
  CONFINED:
    /allowConfined|\bconfinedRoles?\b|\bconfinedRole\s*\(|confinedMembershipWhere|sessionInClassroom|confineMemberships|socketSessionUser|visibleMemberships|\bconfinedTo\b|\.confined\b|ReaderConfinement|assertSlideAccess\s*\(|assertClassroomAccess\s*\(/,
  STAFF_ONLY:
    /requireClassroom(?:Admin|Staff|TeachingTeam)\b|allowedRoles\s*:\s*\[\s*['"](?:OWNER|TEACHER|ASSISTANT)['"](?:\s*,\s*['"](?:OWNER|TEACHER|ASSISTANT)['"])*\s*\]|roles\s*:\s*(?:TEACHING_TEAM|OWNER_ONLY|OWNER_TEACHER|QUIZ_STAFF|QUIZ_AUTHORS)\b/,
  SIGNED_OUT_FOR_CONFINED:
    /getAuthSession\(\s*request\s*\)|(?<![\w$.])(?:checkAuth|accountSession|requireAccountSession|requireAuth)\s*\(|current\.confined|refusedToConfined\s*\(/,
  NO_SESSION: null,
  UNSURE: null,
} as const satisfies Record<string, RegExp | null>;

type Category = keyof typeof MARKERS;
type Entry = string | { reason: string; via: string[] };

const CONFINED: Record<string, Entry> = {
  'apps/webapp/app/root.tsx':
    'a confined session gets only its STUDENT row in its own classroom (loadConfinedRoot), which returns before the full-session user read',
  'apps/webapp/app/types.ts': {
    reason:
      'the root loader’s full-session user include; root.tsx answers a confined session from loadConfinedRoot before reading it',
    via: ['apps/webapp/app/root.tsx'],
  },
  'apps/webapp/app/routes/student.$class.quizzes/route.tsx':
    'after assertClassroomAccess (a confined session resolves as STUDENT in its own classroom); the extra read asks for STUDENT only',
  'apps/pages/app/forms/fill/classroomForm.server.ts':
    'sessionInClassroom, then the role read with the session’s confinement',
  'apps/pages/app/root.tsx':
    'a confined session’s user read takes its STUDENT rows in its own classroom only (findRootUser)',
  'apps/pages/app/routes/$classroomSlug/route.tsx':
    'the loader: sessionInClassroom and the confined role read; the staff action reads the session without allowConfined',
  'apps/pages/app/site/apiBinding.server.ts': 'confinedMembershipWhere on the site’s classroom',
  'apps/pages/app/site/tenant.server.ts': 'confinedMembershipWhere on the site’s classroom',
  'apps/pages/app/utils/askMoji.server.ts': 'the role read with the caller’s confinement',
  'apps/pages/app/utils/auth.server.ts':
    'assertPageAccess: sessionInClassroom, then the role read with the session’s confinement',
  'apps/pages/app/utils/classroomRole.server.ts':
    'the pages role read: confinedRole on the highest role read, and no read of another classroom',
  'apps/slides/app/root.server.ts':
    'a confined session is dropped off its own classroom’s slides, and its user read takes its STUDENT rows there only (findConfinedUser)',
  'apps/slides/app/routes/content.$org.$repo.$/route.tsx':
    'confineMemberships on the cached rows before any match',
  'apps/slides/app/utils/askMoji.server.ts': {
    reason:
      'after assertSlideAccess, which drops a confined session outside its own classroom; the role read only asks whether an accepted row exists, which a live confined session has',
    via: [
      'apps/slides/app/routes/$slideId/route.tsx',
      'apps/slides/app/routes/$slideId_.speaker/route.tsx',
    ],
  },
  'apps/slides/server.ts':
    'the socket’s user read; socketSessionUser cuts its rows to STUDENT in its own classroom',
  'apps/collab/src/adapters/deck.ts': 'confinedRole on the role read',
  'apps/collab/src/adapters/page.ts': 'confinedRole on the role read',
  'apps/mcp/src/authz/classroomContext.ts':
    'resolveClassroomContext looks a confined viewer up only under confinedRoles',
  'apps/mcp/src/mcp/registry.ts': 'resource listing through visibleMemberships',
  'apps/mcp/src/resources/me.ts': 'visibleMemberships',
  'apps/mcp/src/tools/whoami.ts': 'visibleMemberships',
  'packages/auth/src/server.ts':
    'the gates: confinedRoles decides the lookup before resolveHighestMembership; the student-view row read skips a confined session; assertAskMojiAccess answers a confined session before its role read',
  'packages/auth/src/classroomRole.ts': {
    reason:
      'the shared role read; the pages wrapper and the collab adapters pass its answer through confinedRole',
    via: [
      'apps/pages/app/utils/classroomRole.server.ts',
      'apps/collab/src/adapters/deck.ts',
      'apps/collab/src/adapters/page.ts',
    ],
  },
};

const STAFF_ONLY: Record<string, Entry> = {
  'apps/webapp/app/routes/admin.$class.assignments_.$id/route.tsx': 'requireClassroomTeachingTeam',
  'apps/webapp/app/routes/admin.$class.grades/route.tsx':
    'requireClassroomStaff (loader), requireClassroomAdmin and requireClassroomStaff (actions)',
  'apps/webapp/app/routes/admin.$class.quizzes_.$quizId.attempt.$attemptId/route.tsx':
    'assertClassroomAccess for the teaching team, requireClassroomTeachingTeam',
  'apps/webapp/app/routes/admin.$class.quizzes_.$quizId.tsx':
    'assertClassroomAccess for the teaching team',
  'apps/webapp/app/routes/admin.$class.repos/helpers.ts': {
    reason: 'called from the repositories action, behind requireClassroomAdmin',
    via: ['apps/webapp/app/routes/admin.$class.repos/action.ts'],
  },
  'apps/webapp/app/routes/admin.$class.repos_.$title/loader.server.ts':
    'requireClassroomAdmin or requireClassroomTeachingTeam',
  'apps/webapp/app/routes/admin.$class.staff/route.tsx': 'requireClassroomTeachingTeam',
  'apps/webapp/app/routes/admin.$class.staff_.$login/route.tsx': 'requireClassroomAdmin',
  'apps/webapp/app/routes/admin.$class.students/route.tsx':
    'requireClassroomTeachingTeam (loader), requireClassroomAdmin (action)',
  'apps/webapp/app/routes/admin.$class.students.add/route.tsx': 'requireClassroomAdmin',
  'apps/webapp/app/routes/admin.$class.students_.$login/route.tsx': 'requireClassroomStaff',
  'apps/webapp/app/routes/admin.$class.submissions.$id/route.tsx': 'requireClassroomTeachingTeam',
  'apps/webapp/app/routes/admin.$class.teams.$slug.edit/action.ts': 'requireClassroomAdmin',
  'apps/webapp/app/routes/admin.$class.teams.$slug.edit/route.tsx': 'requireClassroomAdmin',
  'apps/webapp/app/routes/admin.$class.tokens/route.tsx': 'requireClassroomAdmin',
  'apps/webapp/app/routes/admin.$class.tokens.new/route.tsx': 'requireClassroomAdmin',
  'apps/webapp/app/routes/api.repos.$id.analytics/route.ts':
    'assertClassroomAccess for the teaching team',
  'apps/webapp/app/utils/repoContributions.server.ts': {
    reason: 'called from the repository and assignment grading loaders, behind teaching-team gates',
    via: [
      'apps/webapp/app/routes/admin.$class.repos_.$title/loader.server.ts',
      'apps/webapp/app/routes/admin.$class.assignments_.$id/route.tsx',
    ],
  },
  'apps/mcp/src/resources/roster.ts': 'the roster resource: roles TEACHING_TEAM',
  'apps/mcp/src/tools/quizAttemptDetail.ts': 'get_quiz_attempt: roles QUIZ_STAFF',
  'apps/mcp/src/tools/quizAttempts.ts': 'list_quiz_attempts: roles QUIZ_STAFF',
  'apps/mcp/src/tools/reads.ts': 'list_teaching_team: roles TEACHING_TEAM',
  'apps/mcp/src/tools/repoContributions.ts': 'repo_contributions: roles TEACHING_TEAM',
  'apps/mcp/src/tools/repos.ts': 'repo_publish: roles OWNER_ONLY',
  'apps/mcp/src/tools/roster.ts': 'roster_remove_student: roles OWNER_ONLY',
  'apps/mcp/src/tools/shared.ts': {
    reason:
      'holdsRole, the in-handler sub-gate (also through assertSlideEditable); every tool that calls it admits only the teaching team',
    via: [
      'apps/mcp/src/tools/assignments.ts',
      'apps/mcp/src/tools/calendar.ts',
      'apps/mcp/src/tools/deck.ts',
      'apps/mcp/src/tools/liveCursor.ts',
      'apps/mcp/src/tools/media.ts',
      'apps/mcp/src/tools/quizzes.ts',
      'apps/mcp/src/tools/slides.ts',
    ],
  },
  'apps/mcp/src/tools/studentGrade.ts': 'student_grade_update: roles OWNER_TEACHER',
  'apps/mcp/src/tools/teams.ts': 'team_members_add and team_member_remove: roles OWNER_ONLY',
  'apps/mcp/src/tools/tokens.ts': 'token_grant: roles OWNER_ONLY',
};

const NO_SESSION: Record<string, Entry> = {
  'apps/webapp/app/routes/test-login/route.tsx':
    'development sign-in (NODE_ENV development and ENABLE_TEST_LOGIN only); makes the session',
};

const SIGNED_OUT_FOR_CONFINED: Record<string, Entry> = {
  'apps/webapp/app/routes/_user/route.tsx':
    'the account layout reads the session without allowConfined',
  'apps/webapp/app/routes/_user.settings.notifications/route.tsx':
    'account settings: `requireAccountSession` refuses a confined session before the read',
  'apps/webapp/app/routes/_user.select-organization/route.tsx':
    'the picker: its loader reads the session without allowConfined, its action is behind checkAuth',
  'apps/webapp/app/routes/_user.select-organization/autoGithubInvites.server.ts': {
    reason: 'called from the picker’s loader, after a session read without allowConfined',
    via: ['apps/webapp/app/routes/_user.select-organization/route.tsx'],
  },
  'apps/webapp/app/routes/api.$operation/route.ts':
    'behind checkAuth, which refuses a confined session',
  'apps/webapp/app/routes/api.classrooms.$id.pin/route.ts':
    'behind requireAccountSession, which refuses a confined session',
  'apps/webapp/app/routes/join.$code/route.tsx':
    'behind accountSession, which refuses a confined session',
  'apps/webapp/app/utils/helpers.ts':
    'addAuditLog reads the session without allowConfined, and returns before the role read when there is none',
  'apps/webapp/app/utils/studentRouteRedirect.server.ts': 'reads the session without allowConfined',
  'apps/webapp/app/routes/lti.deep-link/gate.server.ts':
    'the deep linking picker’s gate answers a confined session as signed out (`current.confined`, marked so the picker’s "Sign in" signs it out first); the frame’s finish passes the user the picks row names, whom that same gate admitted with a full session',
  'apps/pages/app/routes/$classroomSlug.$pageId/route.server.ts':
    'the role read is in the save action, after a session read without allowConfined',
  'apps/pages/app/routes/_index/route.tsx': 'reads the session without allowConfined',
  'apps/pages/app/routes/api.pages.$classroomSlug/route.ts':
    'reads the session without allowConfined',
  'apps/slides/app/routes/_index/route.tsx': 'reads the session without allowConfined',
  'apps/mcp/src/tools/classroomCreateGuard.ts': {
    reason:
      'classroom_create’s duplicate guard; the tool names no classroom (roles: null) and is not in CONFINED_UNBOUND_SURFACES, so the registry refuses it to a confined viewer before the handler',
    via: ['apps/mcp/src/mcp/registry.ts'],
  },
  'packages/auth/src/lti/plugin.ts':
    'the course bind refuses a confined session before its role read',
};

const UNSURE: Record<string, Entry> = {
  'apps/mcp/src/mcp/refusalAudit.ts':
    'refusal-path audit read of the caller’s roles, with no confinement argument; it grants nothing. A confined viewer’s refusals from resolveClassroomContext arrive with a role already marked, or as NOT_A_MEMBER, so this read is not expected to run for one; that is not pinned here',
};

const LISTS: Record<Category, Record<string, Entry>> = {
  CONFINED,
  STAFF_ONLY,
  NO_SESSION,
  SIGNED_OUT_FOR_CONFINED,
  UNSURE,
};

function sourceFiles(path: string): string[] {
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path).flatMap(name => {
    if (SKIP_DIRS.has(name)) return [];
    const full = join(path, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(tsx?|jsx?|mjs)$/.test(name) && !/\.(test|spec)\./.test(name) ? [full] : [];
  });
}

const text = (file: string) => stripComments(readFileSync(join(REPO_ROOT, file), 'utf8'));

/** File (from the repo root) → the kinds of membership read in it. */
const readers = new Map(
  SCOPES.flatMap(scope => sourceFiles(join(REPO_ROOT, scope))).flatMap(full => {
    const file = relative(REPO_ROOT, full);
    const source = text(file);
    const kinds = Object.entries(READS)
      .filter(([, pattern]) => pattern.test(source))
      .map(([kind]) => kind);
    return kinds.length ? [[file, kinds] as const] : [];
  })
);

describe('membership reads a confined session can reach', () => {
  it('sorts every export of the membership service into READERS or NOT_READERS', () => {
    const source = stripComments(readFileSync(join(REPO_ROOT, SERVICE_FILE), 'utf8'));
    const exported = [
      ...source.matchAll(/^export\s+(?:const|let|async\s+function|function)\s+(\w+)/gm),
    ].map(m => m[1]);
    expect(exported.length).toBeGreaterThan(20);
    const sorted = new Set([...READERS, ...NOT_READERS]);
    expect(exported.filter(name => !sorted.has(name))).toEqual([]);
    expect([...sorted].filter(name => !exported.includes(name))).toEqual([]);
    expect(READERS.filter(name => NOT_READERS.includes(name))).toEqual([]);
  });

  it('finds the reads, so this file cannot pass by finding nothing', () => {
    expect(readers.size).toBeGreaterThanOrEqual(60);
    for (const kind of ['prisma', 'relation', 'service', 'classroomsOfUser', 'roleRead']) {
      expect(
        [...readers.values()].some(kinds => kinds.includes(kind)),
        kind
      ).toBe(true);
    }
  });

  it('lists every file with a membership read in exactly one category', () => {
    const wrong = [...readers].flatMap(([file, kinds]) => {
      const lists = Object.entries(LISTS).filter(([, list]) => file in list);
      return lists.length === 1
        ? []
        : [
            `${file} (${kinds.join(', ')}): in ${lists.map(([name]) => name).join(', ') || 'no list'}`,
          ];
    });
    expect(wrong).toEqual([]);
  });

  it('lists no file that no longer reads memberships', () => {
    const listed = Object.values(LISTS).flatMap(list => Object.keys(list));
    expect(listed.filter(file => !readers.has(file))).toEqual([]);
  });

  it('shows each category’s marker in the file or the file holding its gate', () => {
    const wrong = Object.entries(LISTS).flatMap(([category, list]) =>
      Object.entries(list).flatMap(([file, entry]) => {
        const via = typeof entry === 'string' ? [] : entry.via;
        const missing = via.filter(path => !existsSync(join(REPO_ROOT, path)));
        if (missing.length) return [`${file}: via ${missing.join(', ')} does not exist`];
        const marker: RegExp | null = MARKERS[category as Category];
        if (!marker) return [];
        // The file shows it, or every file it is reached through does.
        return marker.test(text(file)) ||
          (via.length > 0 && via.every(path => marker.test(text(path))))
          ? []
          : [`${file}: no ${category} marker`];
      })
    );
    expect(wrong).toEqual([]);
  });

  it('lists every caller of the MCP sub-gate holdsRole among its via files', () => {
    const shared = 'apps/mcp/src/tools/shared.ts';
    const entry = STAFF_ONLY[shared];
    const via = typeof entry === 'string' ? [] : entry.via;
    const callers = sourceFiles(join(REPO_ROOT, 'apps/mcp/src'))
      .map(full => relative(REPO_ROOT, full))
      .filter(
        file =>
          file !== shared && /(?<![\w$.])(?:holdsRole|assertSlideEditable)\s*\(/.test(text(file))
      );
    expect(callers.sort()).toEqual([...via].sort());
  });

  it('gives every entry a reason', () => {
    for (const list of Object.values(LISTS)) {
      for (const [file, entry] of Object.entries(list)) {
        const reason = typeof entry === 'string' ? entry : entry.reason;
        expect(reason.trim().length, file).toBeGreaterThan(10);
      }
    }
  });
});
