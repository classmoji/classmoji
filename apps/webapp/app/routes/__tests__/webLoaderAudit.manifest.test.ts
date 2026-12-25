/**
 * Every staff loader is classified for the audit log, so a new staff screen
 * that shows other people's data cannot ship without a VIEW row or a reason:
 * the loader counterpart of webActionAudit.manifest.test.ts, and the web side
 * of the MCP's readAudit.manifest.test.ts.
 *
 * Read from disk: every route module under app/routes whose id is the owner,
 * teacher or assistant namespace (`admin`, `teacher`, `assistant` and their
 * children) or an API route (`api.*`) and that exports a `loader`, the
 * loader followed to its source (`@classmoji/utils/testing/route-actions`),
 * so a /teacher or /assistant re-export shares its source's entry. Each source
 * appears in LOADERS with one class:
 *
 *   view:<tool> — writes a VIEW row for the screen (`recordView`, or the
 *                 funnel with action 'VIEW'), naming `<tool>`.
 *   own:<why>   — shows the caller's own data only: not recorded.
 *   none:<why>  — shows no other people's data (settings, course content, a
 *                 redirect), or is left unrecorded for the reason given.
 *
 * The checks read the loader's code (the local functions it calls, and the
 * functions VIEW_WRITER_IN names in a helper file), comments left out: a
 * check of the text, not of a run. staffViewAudit.test.ts runs the rows.
 */

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  ROUTES_DIR,
  declarationText,
  exportsLoader,
  loaderSource,
  matchingClose,
  reachableText,
  routeModules,
  stripComments,
} from '../../__tests__/support/webActions.ts';

type Entry = `view:${string}` | `own:${string}` | `none:${string}`;

const SETTINGS = 'none:classroom settings';
const STRUCTURE = 'none:course structure (modules, assignments, repositories, content)';
const MODAL = 'none:one record for a modal (titles and ids)';
const REDIRECT = 'none:a redirect';
const PRESENCE =
  "none:content lists with the page's recent viewers (presence, shown to every member on every page)";
const GITHUB = "none:the caller's own Github account listings";

/** Every staff and API loader, by its source (`<route id>#<name>`, or a package file). */
const LOADERS: Record<string, Entry> = {
  // ── layouts ──
  'admin#loader':
    'none:layout: the caller’s classrooms and the recent viewers of the page (presence)',
  'teacher#loader':
    'none:layout: the caller’s classrooms and the recent viewers of the page (presence)',
  'assistant#loader':
    'none:layout: the caller’s classrooms and the recent viewers of the page (presence)',
  'admin.$class#loader': 'none:the owner namespace gate',
  'teacher.$class._index#loader': REDIRECT,
  'assistant.$class._index#loader': REDIRECT,

  // ── people ──
  'admin.$class.students#loader': 'view:web:students.view',
  'admin.$class.students.add#loader':
    'none:the add-students modal, nested under the Students page whose own load records the roster',
  'admin.$class.students_.$login#loader': 'view:web:student.view',
  // For an owner with invitations open, whose addresses it shows; the rest of
  // the teaching team is not recorded.
  'admin.$class.staff#loader': 'view:web:staff.invitations',
  'admin.$class.staff_.$login#loader': 'view:web:staff.view',
  'admin.$class.teams#loader': 'view:web:teams.view',
  'admin.$class.teams.$slug.edit#loader': 'view:web:team.view',
  'admin.$class.teams.new#loader': 'none:the classroom’s tags, for a new team',
  'admin.$class.tokens#loader': 'view:web:tokens.view',
  'admin.$class.tokens.new#loader':
    'none:the grant form’s student picker (identities), nested under the token ledger whose own load records',

  // ── grading ──
  'admin.$class.grades#loader': 'view:web:grades.view',
  'admin.$class.grades.export#loader': 'view:web:grades.export_csv',
  // The LMS roster (`web:grades.lms.roster`, LTI_ROSTER) or the grade sync
  // state (`web:grades.lms.sync_state`, LTI_GRADE): one VIEW row for the view shown.
  'admin.$class.grades_.lms#loader': 'view:web:grades.lms.roster',
  'admin.$class.grades.submissions.$submissionId#loader': 'view:web:grades.submission_panel',
  'assistant.$class_.grading#loader': 'view:web:grading.view',
  'admin.$class.assignments_.$id#loader': 'view:web:assignment.submissions',
  'admin.$class.assignments_.$id.assign-graders#loader': MODAL,
  'admin.$class.submissions.$id#loader': 'view:web:submission.view',
  'api.repos.$id.analytics#loader': 'view:web:submission.analytics',
  // A hand-in assignment's grading screen: every student's hand-in (and one opened, `web:handins.submission`).
  'admin.$class.handins.$id#loader': 'view:web:handins.view',
  // A hand-in's file: a staff download of another student's file is recorded; a student's own is not.
  'api.handin-file.$class.$fileId#loader': 'view:web:handins.file',
  // A hand-in's comment thread: a staff read of a student's thread is recorded; a person's own is not.
  'api.handin-comments.$class.$assignmentId#loader': 'view:web:handins.comments',
  'api.submission-panel.$class.$submissionId#loader': 'view:web:grading.submission_detail',
  'admin.$class.regrade-requests#loader': 'view:web:regrade_requests.view',
  'assistant.$class_.regrade-requests#loader': 'view:web:regrade_requests.view',
  'admin.$class.repos_.$title#loader': 'view:web:repository.submissions',
  'assistant.$class_.repos_.$title#loader': 'view:web:repository.submissions',
  'admin.$class.repos_.$title.contributions-csv#loader': 'view:web:repos.contributions.export_csv',
  'admin.$class.dashboard#loader': 'view:web:dashboard.view',
  'assistant.$class_.dashboard#loader': 'view:web:dashboard.grading',

  // ── quizzes and Ask Moji ──
  'admin.$class.quizzes#loader':
    'none:the quiz list, with per-quiz counts and averages (attempts are read on the quiz page, which records them)',
  'admin.$class.quizzes.form#loader': 'none:the quiz editor (content)',
  'admin.$class.quizzes_.$quizId#loader': 'view:web:quiz.view',
  'admin.$class.quizzes_.$quizId.attempt.$attemptId#loader': 'view:web:quiz_attempt.view',
  'admin.$class.quizzes_.$quizId.preview.$attemptId#loader': "own:the caller's own preview attempt",
  'admin.$class.ask-moji#loader': 'view:web:ask_moji.insights',
  'admin.$class.ask-moji.$feedbackId#loader': 'view:web:ask_moji.exchange',

  // ── course structure and content ──
  'admin.$class.assignments#loader': STRUCTURE,
  'admin.$class.modules#loader': STRUCTURE,
  'admin.$class.modules_.$module#loader': STRUCTURE,
  'assistant.$class_.modules#loader': STRUCTURE,
  'student.$class.modules#loader': STRUCTURE,
  'admin.$class.repos#loader': STRUCTURE,
  'assistant.$class_.repos#loader': STRUCTURE,
  'admin.$class.repos.update#loader': MODAL,
  'admin.$class.repos_.$title.update#loader': MODAL,
  'admin.$class.repos_.$title.assign-graders#loader': MODAL,
  'admin.$class.repos_.form#loader': 'none:the repository editor',
  'admin.$class.pages#loader': PRESENCE,
  'assistant.$class_.pages#loader': PRESENCE,
  'admin.$class.pages.new#loader': 'none:the new-page form',
  'admin.$class.pages_.$pageId#loader': 'none:the page editor window (the page’s own header)',
  'student.$class.pages_.$pageId#loader': 'none:a page’s content',
  'admin.$class.slides#loader': PRESENCE,
  'student.$class.slides#loader': 'none:the slides list',
  'admin.$class.calendar#loader': 'none:the class calendar',
  'assistant.$class_.calendar#loader': 'none:the class calendar',
  'admin.$class.forms#loader':
    'none:the forms list, with response counts (responses are read in the pages app, which records them)',
  'admin.$class.forms_.$#loader': 'none:a redirect into the pages app’s forms',

  // ── settings ──
  'admin.$class.settings.ai#loader': SETTINGS,
  'admin.$class.settings.content#loader': SETTINGS,
  'admin.$class.settings.danger-zone#loader': SETTINGS,
  'admin.$class.settings.extension#loader': SETTINGS,
  'admin.$class.settings.general#loader': SETTINGS,
  'admin.$class.settings.grades#loader': SETTINGS,
  'admin.$class.settings.media#loader': SETTINGS,
  'admin.$class.settings.quizzes#loader': SETTINGS,
  'admin.$class.settings.repos#loader': SETTINGS,
  'admin.$class.settings.team#loader': SETTINGS,
  'admin.$class.settings.website#loader': SETTINGS,
  'admin.$class.settings#loader':
    'none:the settings tabs (whether LTI setup is open to the caller)',
  // The caller's own installs and the classroom's course links; under View as
  // the owner's, read by a platform admin: a VIEW row.
  'admin.$class.settings.lti#loader': 'view:web:settings.lti.view',
  // The Coursera plugin's zip: this webapp's origin and a course link id the
  // screen shows already; refused under View as.
  'admin.$class.settings.lti.plugin#loader': SETTINGS,
  'student.$class.settings#loader': "own:the caller's own settings",

  // ── API ──
  'api.$operation#loader':
    'none:the classroom’s plan, or one user’s public identity (id, name, login)',
  'api.account-merge#loader':
    "own:what merging the caller's own old account would do (shown only after their Github sign-in)",
  'api.auth.$#loader': 'none:the auth handler',
  'api.calendar.$slug.$signature[.ics]#loader': 'none:the class calendar feed',
  'api.classrooms.availability#loader': 'none:whether a slug is free',
  'api.content.token#loader': 'own:a content token for the caller',
  'api.feedback#loader': 'none:the feedback board writes no audit rows (decided for #739)',
  'api.github-repo-issues#loader':
    "none:the open issues of a repository the classroom's Github App can read, to prefill assignment titles (no student data)",
  'api.github-repos#loader': GITHUB,
  'api.github.projects.$class#loader': GITHUB,
  'api.gitlab-instances.lookup#loader': 'none:whether a Gitlab host is known',
  'api.import-jobs.$jobId#loader': "own:the caller's own import job",
  '../../../../packages/auth/src/mediaHttp.ts#mediaListLoader':
    'none:the classroom’s media library (files)',
  'api.site.availability#loader': 'none:whether a site name is free',
  'api.unsplash#loader': 'none:an image search',
};

/**
 * A VIEW row written outside the loader's own file: the file (from
 * app/routes) and the functions of it whose text counts as the loader's.
 */
const VIEW_WRITER_IN: Record<string, { file: string; names: string[] }> = {
  'admin.$class.repos_.$title#loader': {
    file: 'admin.$class.repos_.$title/loader.server.ts',
    names: ['buildLoader'],
  },
  'assistant.$class_.repos_.$title#loader': {
    file: 'admin.$class.repos_.$title/loader.server.ts',
    names: ['buildLoader'],
  },
  'admin.$class.regrade-requests#loader': {
    file: '../utils/regradeRequestRows.server.ts',
    names: ['loadStaffRegradeRows'],
  },
  'assistant.$class_.regrade-requests#loader': {
    file: '../utils/regradeRequestRows.server.ts',
    names: ['loadStaffRegradeRows'],
  },
  'admin.$class.ask-moji#loader': {
    file: 'admin.$class.ask-moji/insights.server.ts',
    names: ['requireAskMojiInsights', 'INSIGHT_AUDIT_TOOLS'],
  },
  'admin.$class.ask-moji.$feedbackId#loader': {
    file: 'admin.$class.ask-moji/insights.server.ts',
    names: ['requireAskMojiInsights', 'INSIGHT_AUDIT_TOOLS'],
  },
};

/** The route ids this manifest covers. */
const IN_SCOPE = /^(?:(?:admin|teacher|assistant)(?:\.|$)|api\.)/;

/** A VIEW row: the screen helper, or a funnel call with action 'VIEW'. */
const writesView = (text: string) =>
  // Not `resourceView.recordView(`, the presence list's own record.
  /(?<![\w$.])recordView\s*\(/.test(text) ||
  (/'VIEW'/.test(text) && /(?<![\w$.])(?:addClassroomAuditLog|addAuditLog)\s*\(/.test(text));

interface LoaderRead {
  routeId: string;
  key: string;
  text: string;
}

function readLoaders(routesDir = ROUTES_DIR): { loaders: LoaderRead[]; unread: string[] } {
  const loaders: LoaderRead[] = [];
  const unread: string[] = [];
  for (const module of routeModules(routesDir)) {
    if (!IN_SCOPE.test(module.id) || !exportsLoader(module.file, routesDir)) continue;
    const source = loaderSource(module.file, routesDir);
    if (!source) {
      unread.push(`${module.id}: exports a loader this reader does not find`);
      continue;
    }
    const key = `${source.routeId ?? relative(routesDir, source.file)}#${source.name}`;
    const text = reachableText(stripComments(readFileSync(source.file, 'utf8')), source.name);
    loaders.push({ routeId: module.id, key, text });
  }
  return { loaders, unread };
}

function helperText(key: string, routesDir = ROUTES_DIR): string {
  const helper = VIEW_WRITER_IN[key];
  if (!helper) return '';
  const source = stripComments(readFileSync(join(routesDir, helper.file), 'utf8'));
  return helper.names.map(name => declarationText(source, name)).join('\n');
}

function problemsFor(loader: LoaderRead, entry: Entry, extra = ''): string[] {
  const [kind] = entry.split(':', 1);
  const text = `${loader.text}\n${extra}`;
  if (kind === 'view') {
    const tool = entry.slice('view:'.length);
    const problems: string[] = [];
    if (!writesView(text)) problems.push(`${loader.key}: should write a VIEW row`);
    if (!text.includes(`'${tool}'`)) problems.push(`${loader.key}: should name its tool '${tool}'`);
    return problems;
  }
  return writesView(loader.text)
    ? [`${loader.key}: writes a VIEW row but is classified ${kind}`]
    : [];
}

const { loaders, unread } = readLoaders();

describe('the loader manifest checks', () => {
  const loader = (text: string): LoaderRead => ({ routeId: 'x', key: 'x#loader', text });

  it('accepts a VIEW row through recordView or the funnel, under its tool', () => {
    expect(
      problemsFor(
        loader(`await recordView(request, gate, { tool: 'web:x.view' })`),
        'view:web:x.view'
      )
    ).toEqual([]);
    expect(
      problemsFor(
        loader(`await addClassroomAuditLog({ action: 'VIEW', metadata: { tool: 'web:x.view' } })`),
        'view:web:x.view'
      )
    ).toEqual([]);
  });

  it('refuses a view entry that writes no row, or names another tool', () => {
    expect(problemsFor(loader(`return { students }`), 'view:web:x.view')).toEqual([
      'x#loader: should write a VIEW row',
      "x#loader: should name its tool 'web:x.view'",
    ]);
    expect(
      problemsFor(
        loader(`await recordView(request, gate, { tool: 'web:y.view' })`),
        'view:web:x.view'
      )
    ).toEqual(["x#loader: should name its tool 'web:x.view'"]);
  });

  it('does not count a change row as a VIEW row', () => {
    expect(
      problemsFor(
        loader(
          `await addClassroomAuditLog({ action: 'UPDATE', metadata: { tool: 'web:x.view' } })`
        ),
        'view:web:x.view'
      )
    ).toEqual(['x#loader: should write a VIEW row']);
  });

  it('refuses a none or own entry that writes a VIEW row', () => {
    expect(problemsFor(loader(`await recordView(request, gate, row)`), 'none:settings')).toEqual([
      'x#loader: writes a VIEW row but is classified none',
    ]);
    expect(problemsFor(loader(`return { settings }`), 'own:the caller')).toEqual([]);
  });
});

describe('web loader audit manifest', () => {
  it('finds the loaders, so this file cannot pass by finding nothing', () => {
    expect(new Set(loaders.map(l => l.key)).size).toBeGreaterThanOrEqual(80);
  });

  it('reads the loader of every module that exports one', () => {
    expect(unread).toEqual([]);
  });

  it('classifies every loader, and nothing that no longer exists', () => {
    const found = [...new Set(loaders.map(l => l.key))].sort();
    expect(found).toEqual(Object.keys(LOADERS).sort());
  });

  it('gives every entry a known class and a reason', () => {
    const bad = Object.entries(LOADERS).filter(([, e]) => !/^(view|own|none):\S/.test(e));
    expect(bad).toEqual([]);
  });

  it('names a helper file only for a view entry', () => {
    expect(Object.keys(VIEW_WRITER_IN).filter(key => !LOADERS[key]?.startsWith('view:'))).toEqual(
      []
    );
  });

  it("each loader's code matches its entry", () => {
    const problems: string[] = [];
    const checked = new Set<string>();
    for (const l of loaders) {
      if (checked.has(l.key) || !LOADERS[l.key]) continue;
      checked.add(l.key);
      problems.push(...problemsFor(l, LOADERS[l.key], helperText(l.key)));
    }
    expect(problems).toEqual([]);
  });
});

/**
 * Loaders outside the staff and API namespaces that change data on a page
 * load, each named here: it writes one change row per change through the
 * funnel (`addClassroomAuditLog` / `addAuditLog`) under `tool`, and makes no
 * change for a HEAD request. A change the loader hands to a helper is named
 * in `via`: the loader's call of it passes `headRequest: request.method ===
 * 'HEAD'` among its arguments; the helper (a `function` of a file under the
 * routes) starts with `if (… || headRequest || …) return …`, its first
 * statement, so nothing runs before it on a HEAD request; and it names its
 * rows' tool.
 */
const CHANGING_LOADERS: Record<
  string,
  {
    tool: string;
    what: string;
    via?: { file: string; name: string; tool: string; what: string }[];
  }
> = {
  '_user.select-organization#loader': {
    tool: 'web:roster.gitlab_accept',
    what: "accepts a person's pending Gitlab-course memberships once Gitlab is connected",
    via: [
      {
        file: '_user.select-organization/autoGithubInvites.server.ts',
        name: 'autoSendGithubInvites',
        tool: 'select-organization:auto',
        what: "sends or finds the Github organization invite of each of a person's pending Github-class memberships, or accepts it when they are already in the organization",
      },
    ],
  },
};

/** The text between the parentheses of the first call of `name` in `text`, or null. */
const callArguments = (text: string, name: string): string | null => {
  const call = new RegExp(`(?<![\\w$.])${name}\\s*\\(`).exec(text);
  if (!call) return null;
  const open = call.index + call[0].length - 1;
  return text.slice(open + 1, matchingClose(text, open) - 1);
};

/**
 * Whether a function declaration's first statement is `if (cond) return`,
 * with `flag` one of `cond`'s `||` operands as it is (not negated).
 */
const startsWithReturnOn = (declaration: string, flag: string): boolean => {
  const params = declaration.indexOf('(');
  const brace = declaration.indexOf('{', matchingClose(declaration, params));
  const body = declaration.slice(brace + 1, matchingClose(declaration, brace) - 1).trimStart();
  const guard = /^if\s*\(/.exec(body);
  if (!guard) return false;
  const open = guard[0].length - 1;
  const close = matchingClose(body, open);
  const operands = body
    .slice(open + 1, close - 1)
    .split('||')
    .map(part => part.trim());
  return operands.includes(flag) && /^\s*return\b/.test(body.slice(close));
};

describe('loaders that change data', () => {
  const byKey = new Map<string, string>();
  for (const module of routeModules(ROUTES_DIR)) {
    if (!exportsLoader(module.file, ROUTES_DIR)) continue;
    const source = loaderSource(module.file, ROUTES_DIR);
    if (!source) continue;
    const key = `${source.routeId ?? relative(ROUTES_DIR, source.file)}#${source.name}`;
    if (!(key in CHANGING_LOADERS)) continue;
    byKey.set(key, reachableText(stripComments(readFileSync(source.file, 'utf8')), source.name));
  }

  for (const [key, entry] of Object.entries(CHANGING_LOADERS)) {
    it(`${key}: records its change under ${entry.tool}`, () => {
      const text = byKey.get(key);
      expect(text, `${key} is found`).toBeDefined();
      expect(/(?<![\w$.])(?:addClassroomAuditLog|addAuditLog)\s*\(/.test(text ?? '')).toBe(true);
      expect(text).toContain(`'${entry.tool}'`);
      expect(text).toMatch(/request\.method\s*===\s*'HEAD'/);
      expect(entry.what.length).toBeGreaterThan(0);
    });

    for (const via of entry.via ?? []) {
      it(`${key}: ${via.name} records its changes under ${via.tool}, and none for HEAD`, () => {
        const args = callArguments(byKey.get(key) ?? '', via.name);
        expect(args, `the loader calls ${via.name}`).not.toBeNull();
        expect(args, 'the call passes the HEAD flag').toMatch(
          /\bheadRequest:\s*request\.method\s*===\s*'HEAD'/
        );
        const helper = declarationText(
          stripComments(readFileSync(join(ROUTES_DIR, via.file), 'utf8')),
          via.name
        );
        expect(
          startsWithReturnOn(helper, 'headRequest'),
          `${via.name} returns on headRequest first`
        ).toBe(true);
        expect(helper).toContain(`'${via.tool}'`);
        expect(via.what.length).toBeGreaterThan(0);
      });
    }
  }
});
