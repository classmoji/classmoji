/**
 * Every action of the slides app is classified for the audit log, so a new one
 * cannot ship without someone deciding who writes its row: the counterpart of
 * the webapp's webActionAudit.manifest.test.ts and the MCP's
 * writeAudit.manifest.test.ts.
 *
 * Read from disk: every route module under app/routes that exports an
 * `action`, and every intent that action handles
 * (`@classmoji/utils/testing/route-actions` says how they are found; the checks
 * are `@classmoji/utils/testing/action-audit`). Each (route, intent) appears in
 * ACTIONS with one class: `service:` (a shared service writes the row for the
 * actor the route passes, built by `auditActor(…)`), `route:` (the route
 * writes it through the funnel, `recordAudit` in app/utils/audit.server.ts,
 * and names its tool), `both:` (a service row and a route row, on separate paths or for separate facts) or `exempt:` (no row, for the
 * reason given).
 *
 * The checks read the code, comments left out: a check of the text, not of a
 * run. An action that hands its request to a handler module with the services
 * as its deps (WIRED: the html blocks) is checked by those wires: the route
 * passes each service, and the module calls it. Handlers outside the route
 * modules (the Express server and its socket events) are listed by hand in
 * SERVER_HANDLERS and checked against the files, by the methods and events
 * they register; a handler registered another way is not seen.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import {
  ENTRY_CLASS,
  createActionAuditChecker,
  type ActionAuditEntry,
} from '@classmoji/utils/testing/action-audit';
import {
  REPO_ROOT,
  actionSource,
  exportsAction,
  routeModules,
  stripComments,
  webActionIntents,
  type WebActionIntent,
} from '@classmoji/utils/testing/route-actions';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../app');
const ROUTES_DIR = join(APP_DIR, 'routes');

const REFUSES = 'exempt:refuses an intent it does not know';
const READS = 'exempt:reads for the editor; stores nothing';

/** Every (route, intent) the slides app handles, classified. Keys: `<route id>#<intent>`. */
const ACTIONS: Record<string, ActionAuditEntry> = {
  // ── the deck editor ──
  // The checkpoint run records the commit; this row records the request.
  '$slideId#collab-save-version': 'route:slides:deck.save_version',
  '$slideId#collab-orphaned-images': READS,
  '$slideId#list-themes': READS,
  '$slideId#get-theme-content': READS,
  '$slideId#list-snippets': READS,
  '$slideId#fetch-latest': READS,
  '$slideId#upload-image': 'route:slides:deck.image_upload',
  '$slideId#save-snippet': 'route:slides:snippet.save',
  '$slideId#update-snippet': 'route:slides:snippet.update',
  '$slideId#delete-snippet': 'route:slides:snippet.delete',
  '$slideId#save-theme': 'route:slides:theme.save',
  '$slideId#update-theme': 'route:slides:theme.update',
  '$slideId#delete-theme': 'route:slides:theme.delete',
  '$slideId#delete-images': 'route:slides:deck.images_delete',
  '$slideId#update-visibility': 'route:slides:slide.visibility',
  // A live deck merges through collab (the route's row); a git deck into
  // main through the deck preview service (its row).
  '$slideId#preview-accept': 'both:acceptDeckPreview|slides:deck.preview_accept',
  '$slideId#preview-discard': 'service:discardDeckPreview',
  // A git save's commit (a live deck records what reaches git at each checkpoint).
  '$slideId#*': 'route:slides:deck.save',
  '$slideId_.present#*':
    'exempt:asks the live deck to be saved before presenting; the checkpoint run records the commit',

  // ── the deck list and the slide screens ──
  '_index#delete': 'service:slideService.deleteSlide',
  '_index#thumbnail': 'exempt:queues a picture of the deck; nothing a person entered changes',
  '_index#rename': 'route:slides:slide.rename',
  '_index#duplicate': 'route:slides:slide.duplicate',
  '_index#*': REFUSES,
  // A deck is the slide service's row; a file or a link slide the route's.
  '$classroomSlug.new#*': 'both:slideService.createSlide|slides:slide.create',
  '$classroomSlug.$slideId.delete#*': 'service:slideService.deleteSlide',
  '$classroomSlug.$slideId.replace#*': 'route:slides:slide.replace',
  '$classroomSlug.$slideId.link#*': 'route:slides:slide.link',

  // ── html blocks: the block-file services record each saved or deleted file ──
  'api.slides.$slideId.html-block#*': 'service:writeHtmlBlockFile',

  // ── media: the shared handlers (@classmoji/auth/media-http) ──
  'api.media.$mediaId#*': 'service:media.deleteMedia',
  'api.media.uploads_.$mediaId.complete#*': 'service:media.completeUpload',
  'api.media.uploads_.$mediaId.abort#*': 'service:media.abortUpload',
  'api.media.uploads#*':
    'exempt:reserves an upload that is not yet a file; the completed upload is recorded',
  'api.media.uploads_.$mediaId.parts#*':
    'exempt:signs part URLs for an open upload (one past its window is cancelled); no file changes',

  'api.test.update-visibility#*': 'exempt:a development-only endpoint for the end-to-end tests',
};

/**
 * Actions that hand their request to a handler module with the services as
 * its deps: the module, and each service the route wires in (`dep: service`)
 * and the module calls (`deps.<dep>(`). The services take the caller in their
 * own shape (the user and the viewing admin, which the route passes).
 */
const WIRED: Record<string, { file: string; services: Record<string, string> }> = {
  'api.slides.$slideId.html-block#*': {
    file: 'apps/slides/app/utils/htmlBlockApi.server.ts',
    services: { write: 'writeHtmlBlockFile', remove: 'deleteHtmlBlockFile' },
  },
};

/**
 * Handlers the Express server registers outside the route modules, by file
 * and `<method> <path>` (non-GET methods, and `all`/`use` with a path) or
 * `socket <event>`, each classified. GET handlers read; `use` without a path
 * is middleware.
 */
const PRESENTER_SYNC =
  'exempt:presenter sync: relayed to the deck room, held in memory, nothing stored';
const SERVER_HANDLERS: Record<string, ActionAuditEntry> = {
  'apps/slides/server.ts use /assets': 'exempt:serves the built files',
  'apps/slides/server.ts socket join': 'exempt:joins a deck room to follow a presentation',
  'apps/slides/server.ts socket slidechanged': PRESENTER_SYNC,
  'apps/slides/server.ts socket fragmentshown': PRESENTER_SYNC,
  'apps/slides/server.ts socket fragmenthidden': PRESENTER_SYNC,
  'apps/slides/server.ts socket showqr': PRESENTER_SYNC,
  'apps/slides/server.ts socket hideqr': PRESENTER_SYNC,
  'apps/slides/server.ts socket disconnect': PRESENTER_SYNC,
};
const SERVER_FILES = ['apps/slides/server.ts', ...serverDir('apps/slides/server')];

/** The audit funnel a route writes its own row through. */
const FUNNEL = /(?<![\w$.])recordAudit\s*\(|\baudit\.(?:record|create)\s*\(/;

const { problemsFor } = createActionAuditChecker({ funnel: FUNNEL });

const read = (path: string) => stripComments(readFileSync(resolve(REPO_ROOT, path), 'utf8'));
const keyOf = (i: { routeId: string; intent: string }) => `${i.routeId}#${i.intent}`;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function serverDir(dir: string): string[] {
  return readdirSync(resolve(REPO_ROOT, dir))
    .filter(name => /\.ts$/.test(name))
    .map(name => `${dir}/${name}`);
}

/** The handlers a server file registers that are not reads. */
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

/** What is wrong with a wired entry: [] when every service is passed and called. */
function wiredProblems(intent: WebActionIntent, entry: ActionAuditEntry): string[] {
  const key = keyOf(intent);
  const { file, services } = WIRED[key];
  const module = read(file);
  const problems: string[] = [];
  if (!entry.startsWith('service:') || !Object.values(services).includes(entry.slice(8))) {
    problems.push(`${key}: a wired entry names one of its services`);
  }
  for (const [dep, service] of Object.entries(services)) {
    if (!new RegExp(`\\b${escape(dep)}\\s*:\\s*${escape(service)}\\b`).test(intent.text)) {
      problems.push(`${key}: should wire ${service} in as ${dep}`);
    }
    if (!new RegExp(`\\bdeps\\.${escape(dep)}\\s*\\(`).test(module)) {
      problems.push(`${key}: ${file} should call deps.${dep}`);
    }
  }
  if (!/\bimpersonatedBy\b/.test(intent.text)) {
    problems.push(`${key}: should pass the viewing admin to the services`);
  }
  if (FUNNEL.test(intent.text)) problems.push(`${key}: the services write the rows; so does it`);
  return problems;
}

const intents = webActionIntents(ROUTES_DIR);

test.describe('slides action audit manifest', () => {
  test('finds the actions, so this file cannot pass by finding nothing', () => {
    expect(new Set(intents.map(i => i.routeId)).size).toBeGreaterThanOrEqual(14);
    expect(intents.length).toBeGreaterThanOrEqual(33);
  });

  test('reads an action and at least one intent from every module that exports one', () => {
    const unread: string[] = [];
    for (const module of routeModules(ROUTES_DIR)) {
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

  test('names wired handler modules only for intents that exist', () => {
    expect(Object.keys(WIRED).filter(key => !ACTIONS[key])).toEqual([]);
  });

  test("each intent's code reaches the writer its entry names", () => {
    const problems: string[] = [];
    for (const intent of intents) {
      const key = keyOf(intent);
      const entry = ACTIONS[key];
      if (!entry) continue;
      problems.push(...(WIRED[key] ? wiredProblems(intent, entry) : problemsFor(intent, entry)));
    }
    expect(problems).toEqual([]);
  });

  test('classifies every handler the Express server registers outside the routes', () => {
    const found = SERVER_FILES.flatMap(serverHandlers).sort();
    expect(found).toEqual(Object.keys(SERVER_HANDLERS).sort());
  });

  test('names every row of the slides funnel with a slides: tool', () => {
    // The funnel's type requires it; the rows the route writes name theirs.
    for (const intent of intents) {
      const entry = ACTIONS[keyOf(intent)];
      if (!entry?.startsWith('route:') && !entry?.startsWith('both:')) continue;
      const tool = entry.startsWith('route:') ? entry.slice(6) : entry.split('|')[1];
      expect(tool.startsWith('slides:'), `${keyOf(intent)} names ${tool}`).toBe(true);
    }
  });
});

test.describe('the manifest checks', () => {
  const FILE = 'apps/slides/app/routes/_index/route.tsx';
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

  test('a service: entry needs the service call and an actor built by auditActor', () => {
    const entry = 'service:slideService.deleteSlide';
    const passed = `await slideService.deleteSlide({
      slideId,
      actor: await auditActor(request, access, 'slides:slide.delete'),
    });`;
    expect(problemsFor(intentOf(passed), entry)).toEqual([]);
    expect(
      problemsFor(intentOf('await slideService.deleteSlide({ slideId, actor: null });'), entry)
    ).toEqual(['fixture#x: should pass auditActor(…) to slideService.deleteSlide']);
  });

  test('a route: entry needs the funnel and the tool it names', () => {
    const entry = 'route:slides:slide.rename';
    expect(
      problemsFor(
        intentOf("await recordAudit(request, { data: { tool: 'slides:slide.rename' } });"),
        entry
      )
    ).toEqual([]);
    expect(problemsFor(intentOf("const tool = 'slides:slide.rename';"), entry)).toEqual([
      'fixture#x: should write its row through the audit funnel',
    ]);
    expect(
      problemsFor(
        intentOf("await recordAudit(request, { data: { tool: 'slides:other' } });"),
        entry
      )
    ).toEqual(["fixture#x: should name its tool 'slides:slide.rename'"]);
  });

  test('a wired entry needs each service passed in and called by its module', () => {
    const [key] = Object.keys(WIRED);
    const intent = intents.find(i => keyOf(i) === key);
    expect(intent).toBeDefined();
    expect(wiredProblems(intent!, ACTIONS[key])).toEqual([]);
    const unwired = { ...intent!, text: intent!.text.replace(/\bremove\s*:/, 'drop:') };
    expect(wiredProblems(unwired, ACTIONS[key])).toEqual([
      `${key}: should wire deleteHtmlBlockFile in as remove`,
    ]);
  });

  test('an action or an intent the manifest does not know is not classified', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slides-actions-'));
    dirs.push(dir);
    const file = join(dir, 'routes/new.thing/route.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `export const action = async ({ request }) => {
        const intent = (await request.formData()).get('intent');
        if (intent === 'archive') return archive();
      };`
    );
    const keys = webActionIntents(join(dir, 'routes')).map(keyOf);
    expect(keys).toEqual(['new.thing#archive', 'new.thing#*']);
    expect(keys.filter(key => !ACTIONS[key])).toEqual(keys);
  });
});
