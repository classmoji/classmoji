/**
 * Every action of the pages app is classified for the audit log, so a new one
 * cannot ship without someone deciding who writes its row: the counterpart of
 * the webapp's webActionAudit.manifest.test.ts and the MCP's
 * writeAudit.manifest.test.ts.
 *
 * Read from disk: every route module that exports an `action` — the
 * `app/routes/**` modules `flatRoutes()` builds and the files `app/routes.ts`
 * names besides them (the forms and class-site trees, the render route) — and
 * every intent that action handles (`@classmoji/utils/testing/route-actions`
 * says how they are found; the checks are `@classmoji/utils/testing/action-audit`).
 * Each (route, intent) appears in ACTIONS with one class: `service:` (a shared
 * service writes the row for the actor the route passes, built by
 * `auditActor(…)`), `route:` (the route writes it through the funnel,
 * `recordAudit` / `createAudit` in app/utils/audit.server.ts, and names its
 * tool), `both:` (a service row and a route row, on separate paths or for separate facts) or `exempt:` (no row, for the reason given).
 *
 * The checks read the code, comments left out: a check of the text, not of a
 * run. An action that hands its whole request to a handler module
 * (HANDLED_IN: page comments, page sections, team sets) is read with that
 * module, whose own intents dispatch there: its entry's writer and tool must
 * be in the module. Handlers outside the route modules (the Express server and
 * its middleware) are listed by hand in SERVER_HANDLERS and checked against
 * the files, by the methods they register; a handler registered another way
 * is not seen.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import {
  ENTRY_CLASS,
  createActionAuditChecker,
  type ActionAuditEntry,
} from '@classmoji/utils/testing/action-audit';
import {
  REPO_ROOT,
  actionIntents,
  actionSource,
  configRouteModules,
  exportsAction,
  reachableText,
  routeModules,
  stripComments,
  webActionIntents,
  type RouteModule,
  type WebActionIntent,
} from '@classmoji/utils/testing/route-actions';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../app');
const ROUTES_DIR = join(APP_DIR, 'routes');
const MODULES: RouteModule[] = [
  ...routeModules(ROUTES_DIR),
  ...configRouteModules(join(APP_DIR, 'routes.ts')),
];

const REFUSES = 'exempt:refuses an intent it does not know';
const OWN_ANSWERS =
  "exempt:a respondent's own answers (a draft, a submission, an address check), kept in the response row; staff reads and changes of responses are recorded";

/** Every (route, intent) the pages app handles, classified. Keys: `<route id>#<intent>`. */
const ACTIONS: Record<string, ActionAuditEntry> = {
  // ── the page list ──
  '$classroomSlug#create': 'route:pages.list.create',
  '$classroomSlug#delete': 'route:pages.list.delete',
  '$classroomSlug#toggle-menu': 'route:pages.list.toggle-menu',
  '$classroomSlug#update-status': 'route:pages.list.update-status',
  '$classroomSlug#*': REFUSES,

  // ── the page editor ──
  // The checkpoint run records the commit; this row records the request.
  '$classroomSlug.$pageId#save-version': 'route:pages:page.save_version',
  // A live page merges through collab (the route's row); a git page into
  // main through the page content service (its row).
  '$classroomSlug.$pageId#preview-accept':
    'both:pageContent.acceptPreview|pages:page.preview_accept',
  // A git save's commit (a live page records what reaches git at each checkpoint).
  '$classroomSlug.$pageId#save': 'route:pages:page.save',
  '$classroomSlug.$pageId#preview-discard': 'service:pageContent.discardPreview',
  '$classroomSlug.$pageId#update-title': 'route:pages:page.title',
  '$classroomSlug.$pageId#update-width': 'route:pages:page.width',
  '$classroomSlug.$pageId#set-header-image': 'route:pages:page.cover_set',
  // One request, two facts: the uploaded file is the service's row, the
  // cover the route's.
  '$classroomSlug.$pageId#upload-header-image':
    'both:pageContent.uploadPageAsset|pages:page.cover_set',
  '$classroomSlug.$pageId#*': REFUSES,
  'api.upload#*': 'service:pageContent.uploadPageAsset',
  'api.asset-urls#*': 'exempt:signs display addresses for an editor; stores nothing',

  // ── reader state and comments: their handler modules write the rows ──
  'api.page-sections#*': 'route:page_section_check',
  'api.page-comments#*': 'route:page_comment',

  // ── the class lexicon: the lexicon service writes each change's row for the
  // actor its handler builds (lexiconApi.server.ts dispatches create, update
  // and delete, each bound in lexiconApiDeps.server.ts; pinned below) ──
  'api.lexicon#*': 'service:lexicon.createTerm',
  'api.lexicon-know#*': 'service:lexicon.setKnown',

  // ── media: the shared handlers (@classmoji/auth/media-http) ──
  'api.media.$mediaId#*': 'service:media.deleteMedia',
  'api.media.uploads_.$mediaId.complete#*': 'service:media.completeUpload',
  'api.media.uploads_.$mediaId.abort#*': 'service:media.abortUpload',
  'api.media.uploads#*':
    'exempt:reserves an upload that is not yet a file; the completed upload is recorded',
  'api.media.uploads_.$mediaId.parts#*':
    'exempt:signs part URLs for an open upload (one past its window is cancelled); no file changes',

  // ── forms ──
  'forms/admin/new#*': 'route:forms.new.create',
  'forms/admin/list#update-status': 'route:forms.list.update-status',
  'forms/admin/list#delete': 'route:forms.list.delete',
  'forms/admin/list#*': REFUSES,
  'forms/admin/builder#save-fields': 'route:forms.builder.save-fields',
  'forms/admin/builder#publish': 'route:forms.builder.publish',
  'forms/admin/builder#new-version': 'route:forms.builder.new-version',
  'forms/admin/builder#save-meta': 'route:forms.builder.save-meta',
  'forms/admin/responses#set-status': 'route:forms.responses.staff_update',
  'forms/admin/responses#set-note': 'route:forms.responses.staff_update',
  'forms/admin/responses#delete': 'route:forms.responses.delete',
  // Revealing a response's identity answers: a VIEW row before they are sent.
  'forms/admin/responses#*': 'route:forms.responses.view',
  'forms/admin/responsesExport#*': 'route:forms.responses.export',
  'forms/admin/teams/list#*': 'route:teams.list.new_set',
  'forms/admin/teams/set#*': 'route:teams.set.run',
  'forms/fill/fill#verify-email': OWN_ANSWERS,
  'forms/fill/fill#resend': OWN_ANSWERS,
  'forms/fill/fill#check-domain': 'exempt:checks an address against the form; stores nothing',
  'forms/fill/fill#*': OWN_ANSWERS,
  'forms/fill/verify#*': OWN_ANSWERS,
};

/** Services that take the caller in their own shape rather than an `auditActor`. */
const OWN_ACTOR = new Set<string>();

/** Intents whose writer is in a helper file of their own, read with them. */
const WRITER_IN: Record<string, string> = {
  // The editor's upload wrapper hands the actor to the page content service.
  '$classroomSlug.$pageId#upload-header-image': 'apps/pages/app/utils/content.server.ts',
  'api.upload#*': 'apps/pages/app/utils/content.server.ts',
  // The lexicon routes hand the service calls and the actor in as deps.
  'api.lexicon#*': 'apps/pages/app/utils/lexiconApiDeps.server.ts',
  'api.lexicon-know#*': 'apps/pages/app/utils/lexiconApiDeps.server.ts',
  'forms/admin/responses#set-status': 'apps/pages/app/forms/admin/responsesData.server.ts',
  'forms/admin/responses#set-note': 'apps/pages/app/forms/admin/responsesData.server.ts',
  'forms/admin/responses#delete': 'apps/pages/app/forms/admin/responsesData.server.ts',
  'forms/admin/responses#*': 'apps/pages/app/forms/admin/responsesData.server.ts',
  'forms/admin/responsesExport#*': 'apps/pages/app/forms/admin/responsesData.server.ts',
};

/**
 * Actions that hand their request to a handler module: the function the
 * route calls, the module, whose own code dispatches the intents and writes
 * their rows (through the audit dep its route wires to the audit service, or
 * the funnel), and the intents the reader finds in that function (a new one
 * fails until it is listed here, with its row decided in the module).
 */
const HANDLED_IN: Record<string, { handler: string; file: string; intents: string[] }> = {
  // A check or an unlock: one row each, a no-op none (pageSections.server.ts).
  'api.page-sections#*': {
    handler: 'handleSectionsPost',
    file: 'apps/pages/app/utils/pageSections.server.ts',
    intents: ['unlock', 'check', '*'],
  },
  // Every write's row is built by the service (`commentAuditRow`), none for a no-op.
  'api.page-comments#*': {
    handler: 'handleCommentsPost',
    file: 'apps/pages/app/utils/pageComments.server.ts',
    intents: ['create', 'reply', 'edit', 'delete', 'react', 'resolve'],
  },
  'forms/admin/teams/list#*': {
    handler: 'listAction',
    file: 'apps/pages/app/forms/admin/teams/teamsData.server.ts',
    intents: ['*'],
  },
  // Each change writes a TEAM_SETS row and a reveal a VIEW row; a create's preview none.
  'forms/admin/teams/set#*': {
    handler: 'setAction',
    file: 'apps/pages/app/forms/admin/teams/teamsData.server.ts',
    intents: [
      'patch',
      'run',
      'retry-create',
      'discard',
      'preview-create',
      'reveal-identity',
      'create',
      'new-set-from-setup',
    ],
  },
};

/**
 * Where the comments' rows are named: the page comments service builds every
 * row (`commentAuditRow`, the `tool` of each event) that its handler writes.
 */
const TOOL_NAMED_IN: Record<string, string> = {
  'api.page-comments#*': 'packages/services/src/classmoji/pageComments.service.ts',
};

/**
 * Handlers the Express server registers outside the route modules, by file
 * and `<method> <path>` (non-GET methods, and `all`/`use` with a path), each
 * classified. GET handlers read; `use` without a path is middleware.
 */
const SERVER_HANDLERS: Record<string, ActionAuditEntry> = {
  'apps/pages/server.ts use /assets': 'exempt:serves the built files',
};
const SERVER_FILES = ['apps/pages/server.ts', ...serverDir('apps/pages/server')];

/** The audit funnel a route writes its own row through. */
const FUNNEL =
  /(?<![\w$.])(?:recordAudit|createAudit)\s*\(|\baudit\.(?:record|create)\s*\(|\bdeps\.audit\s*\(/;

const { problemsFor } = createActionAuditChecker({ funnel: FUNNEL, ownActor: OWN_ACTOR });

const read = (path: string) => stripComments(readFileSync(resolve(REPO_ROOT, path), 'utf8'));
const helperText = (key: string) => (WRITER_IN[key] ? read(WRITER_IN[key]) : '');
const keyOf = (i: { routeId: string; intent: string }) => `${i.routeId}#${i.intent}`;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function serverDir(dir: string): string[] {
  return readdirSync(resolve(REPO_ROOT, dir))
    .filter(name => /\.ts$/.test(name))
    .map(name => `${dir}/${name}`);
}

/** The `<method> <path>` handlers a server file registers that are not reads. */
function serverHandlers(file: string): string[] {
  const text = read(file);
  const found: string[] = [];
  for (const m of text.matchAll(
    /\b(?:app|router)\.(post|put|patch|delete|all|use)\s*\(\s*(['"`])([^'"`]+)\2/g
  )) {
    found.push(`${file} ${m[1]} ${m[3]}`);
  }
  for (const m of text.matchAll(/\bsocket\.on\s*\(\s*(['"`])([^'"`]+)\1/g)) {
    found.push(`${file} socket ${m[2]}`);
  }
  return found;
}

/** What is wrong with a handled-in entry: [] when its module holds the writer and the tool. */
function handledProblems(intent: WebActionIntent, entry: ActionAuditEntry): string[] {
  const key = keyOf(intent);
  const { handler, file } = HANDLED_IN[key];
  const problems: string[] = [];
  const [kind, ...rest] = entry.split(':');
  const tool = rest.join(':');
  const module = read(file);
  const named = TOOL_NAMED_IN[key] ? `${module}\n${read(TOOL_NAMED_IN[key])}` : module;
  if (!new RegExp(`(?<![\\w$.])${escape(handler)}\\s*\\(`).test(intent.text)) {
    problems.push(`${key}: should hand its request to ${handler}`);
  }
  if (!new RegExp(`(?:function|const)\\s+${escape(handler)}\\b`).test(module)) {
    problems.push(`${key}: ${file} should declare ${handler}`);
  }
  if (kind !== 'route') problems.push(`${key}: a handled-in entry is route:`);
  if (!FUNNEL.test(module)) problems.push(`${key}: ${file} should write its rows`);
  if (!new RegExp(`['"\`]${escape(tool)}['"\`]`).test(named)) {
    problems.push(`${key}: should name its tool '${tool}'`);
  }
  return problems;
}

const intents = webActionIntents(ROUTES_DIR, MODULES);

test.describe('pages action audit manifest', () => {
  test('finds the actions, so this file cannot pass by finding nothing', () => {
    expect(new Set(intents.map(i => i.routeId)).size).toBeGreaterThanOrEqual(20);
    expect(intents.length).toBeGreaterThanOrEqual(40);
  });

  test('reads an action and at least one intent from every module that exports one', () => {
    const unread: string[] = [];
    for (const module of MODULES) {
      if (!exportsAction(module.file, ROUTES_DIR)) continue;
      const source = actionSource(module.file, 'action', ROUTES_DIR);
      if (!source) {
        unread.push(`${module.id}: exports an action this reader does not find`);
        continue;
      }
      const routeId = source.routeId && source.routeId !== module.id ? source.routeId : module.id;
      if (!intents.some(i => i.routeId === routeId)) unread.push(`${module.id}: no intent read`);
    }
    expect(unread).toEqual([]);
  });

  test('classifies every (route, intent), and nothing that no longer exists', () => {
    expect([...new Set(intents.map(keyOf))].sort()).toEqual(Object.keys(ACTIONS).sort());
  });

  test('gives every entry a known class and a reason', () => {
    const entries = [...Object.entries(ACTIONS), ...Object.entries(SERVER_HANDLERS)];
    expect(entries.filter(([, entry]) => !ENTRY_CLASS.test(entry))).toEqual([]);
  });

  test('names helper files and handler modules only for intents that exist', () => {
    for (const map of [WRITER_IN, HANDLED_IN, TOOL_NAMED_IN]) {
      expect(Object.keys(map).filter(key => !ACTIONS[key])).toEqual([]);
    }
  });

  test("each intent's code reaches the writer its entry names", () => {
    const problems: string[] = [];
    for (const intent of intents) {
      const key = keyOf(intent);
      const entry = ACTIONS[key];
      if (!entry) continue;
      problems.push(
        ...(HANDLED_IN[key]
          ? handledProblems(intent, entry)
          : problemsFor(intent, entry, helperText(key)))
      );
    }
    expect(problems).toEqual([]);
  });

  test('pins the intents each handler module dispatches', () => {
    for (const [key, { handler, file, intents: listed }] of Object.entries(HANDLED_IN)) {
      const module = read(file);
      const found = actionIntents(reachableText(module, handler), module).map(i => i.intent);
      expect(found, key).toEqual(listed);
    }
  });

  test('the lexicon handler dispatches create, update and delete, each to its own service write and tool', () => {
    const module = read('apps/pages/app/utils/lexiconApi.server.ts');
    const found = actionIntents(reachableText(module, 'handleLexiconPost'), module).map(
      i => i.intent
    );
    expect([...found].sort()).toEqual(['*', 'create', 'delete', 'update']);
    for (const tool of [
      "create: 'pages:lexicon.create'",
      "update: 'pages:lexicon.update'",
      "delete: 'pages:lexicon.delete'",
      "'pages:lexicon.know'",
    ]) {
      expect(module).toContain(tool);
    }
    expect(module).toContain('WRITE_TOOLS[intent as WriteIntent]');
    for (const call of [
      'deps.createTerm(',
      'deps.updateTerm(',
      'deps.deleteTerm(',
      'deps.setKnown(',
      'deps.auditActor(',
    ]) {
      expect(module).toContain(call);
    }
    const deps = read('apps/pages/app/utils/lexiconApiDeps.server.ts');
    for (const call of [
      'ClassmojiService.lexicon.createTerm(',
      'ClassmojiService.lexicon.updateTerm(',
      'ClassmojiService.lexicon.deleteTerm(',
      'ClassmojiService.lexicon.setKnown(',
    ]) {
      expect(deps).toContain(call);
    }
    // The handler writes no row of its own: every row is the service's.
    expect(FUNNEL.test(module)).toBe(false);
  });

  test('classifies every handler the Express server registers outside the routes', () => {
    const found = SERVER_FILES.flatMap(serverHandlers).sort();
    expect(found).toEqual(Object.keys(SERVER_HANDLERS).sort());
  });

  test('reads its intents from the files they are in', () => {
    // A re-export to a package (the media handlers) is read where it is written.
    const files = new Set(intents.map(i => relative(REPO_ROOT, resolve(REPO_ROOT, i.file))));
    expect([...files].some(file => file.startsWith('apps/pages/app/'))).toBe(true);
    expect(files.has('packages/auth/src/mediaHttp.ts')).toBe(true);
  });
});

test.describe('the manifest checks', () => {
  const FILE = 'apps/pages/app/routes/api.upload/route.ts';
  const intentOf = (text: string): WebActionIntent => ({
    routeId: 'fixture',
    intent: 'x',
    text: stripComments(text),
    shared: '',
    action: text,
    file: FILE,
  });
  const dirs: string[] = [];
  test.afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const fixtureApp = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'pages-actions-'));
    dirs.push(dir);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return dir;
  };

  test('a service: entry needs the service call and an actor built by auditActor', () => {
    const entry = 'service:pageContent.discardPreview';
    const passed = `await ClassmojiService.pageContent.discardPreview(page, {
      actor: await auditActor(request, gate, 'pages:page.preview_discard'),
    });`;
    expect(problemsFor(intentOf(passed), entry)).toEqual([]);
    expect(
      problemsFor(
        intentOf('await ClassmojiService.pageContent.discardPreview(page, { actor: null });'),
        entry
      )
    ).toEqual(['fixture#x: should pass auditActor(…) to pageContent.discardPreview']);
    expect(problemsFor(intentOf(`${passed}\nawait recordAudit(row, viewer);`), entry)).toEqual([
      'fixture#x: pageContent.discardPreview writes the row; the route writes one too',
    ]);
  });

  test('a route: entry needs the funnel and the tool it names', () => {
    const entry = 'route:pages:page.title';
    expect(
      problemsFor(
        intentOf("await recordAudit({ data: { tool: 'pages:page.title' } }, viewer);"),
        entry
      )
    ).toEqual([]);
    expect(problemsFor(intentOf("const tool = 'pages:page.title';"), entry)).toEqual([
      'fixture#x: should write its row through the audit funnel',
    ]);
    expect(
      problemsFor(
        intentOf("await recordAudit({ data: { tool: 'pages:page.width' } }, viewer);"),
        entry
      )
    ).toEqual(["fixture#x: should name its tool 'pages:page.title'"]);
  });

  test('a both: entry needs the service with an actor and its own row', () => {
    const entry = 'both:pageContent.acceptPreview|pages:page.preview_accept';
    const service = `await ClassmojiService.pageContent.acceptPreview(page, {
      actor: await auditActor(request, gate, 'pages:page.preview_accept'),
    });`;
    expect(
      problemsFor(
        intentOf(
          `${service}\nawait audit('pages:page.preview_accept');\nconst audit = t => recordAudit(t);`
        ),
        entry
      )
    ).toEqual([]);
    expect(problemsFor(intentOf(service), entry)).toEqual([
      'fixture#x: should write its row through the audit funnel',
    ]);
  });

  test('an action or an intent the manifest does not know is not classified', () => {
    const app = fixtureApp({
      'routes/new.thing/route.ts': `export const action = async ({ request }) => {
        const { intent } = await request.json();
        if (intent === 'create') return create();
        if (intent === 'archive') return archive();
      };`,
      'routes.ts': "export default [route('x/:id', 'forms/extra.tsx')];",
      'forms/extra.tsx': 'export async function action() { return null; }',
    });
    const modules = [
      ...routeModules(join(app, 'routes')),
      ...configRouteModules(join(app, 'routes.ts')),
    ];
    const keys = webActionIntents(join(app, 'routes'), modules).map(keyOf);
    expect(keys).toEqual(['new.thing#create', 'new.thing#archive', 'new.thing#*', 'forms/extra#*']);
    expect(keys.filter(key => !ACTIONS[key])).toEqual(keys);
  });

  test('a handled-in entry needs its module to hold the writer and the tool', () => {
    const [key] = Object.keys(HANDLED_IN);
    const intent = intents.find(i => keyOf(i) === key);
    expect(intent).toBeDefined();
    expect(handledProblems(intent!, 'route:not_a_tool_here')).toEqual([
      `${key}: should name its tool 'not_a_tool_here'`,
    ]);
    expect(handledProblems({ ...intent!, text: 'return null;' }, ACTIONS[key])).toEqual([
      `${key}: should hand its request to ${HANDLED_IN[key].handler}`,
    ]);
  });
});
