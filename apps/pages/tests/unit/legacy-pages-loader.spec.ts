/**
 * Who gets which legacy-page notice, from the REAL page loader and the REAL
 * class-site page loader, with only their I/O swapped for fakes
 * (`importWithStubs`): the database and services, git reads, the collab
 * server. The pure rules (`utils/legacyPage.ts`, the reader rules in
 * `pageSections.server.ts`, the live gates) run as they do in production.
 *
 * A legacy page here: git holds `index.html` and no `content.json`. Collab
 * refuses its live room (`legacy-html`), so in a live classroom the loader
 * must not hand out a room for it: no snapshot is asked when the probe says
 * legacy, and a refused snapshot falls back to git, which decides.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

import { restoreRunner, withRunner } from '../helpers/codeExerciseEnv.helpers.ts';
import { importWithStubs, routerArgs, stubModule } from '../helpers/dataRequest.helpers.ts';

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

interface Fakes {
  userId: string | null;
  role: Role | null;
  collabEnabled: boolean;
  isPublic: boolean;
  /** What git holds for the page. */
  gitFormat: 'html' | 'json';
  /**
   * The live room's snapshot: the page's blocks, collab's refusal of a legacy
   * page (422 `legacy-html`), or no answer.
   */
  snapshot: 'answers' | 'refused' | 'fails';
  /** What the asset-map/git probe answers, and how often it was asked. */
  probe: boolean;
  probeCalls: number;
  snapshotCalls: number;
  gitReads: number;
  writes: number;
  /** A confined launch session's classroom (an LMS learner's), or null. */
  confinedTo?: string | null;
  sessionOptions?: unknown[];
  viewerCalls?: unknown[];
}

const fakes: Fakes = {
  userId: null,
  role: null,
  collabEnabled: true,
  isPublic: true,
  gitFormat: 'html',
  snapshot: 'answers',
  probe: true,
  probeCalls: 0,
  snapshotCalls: 0,
  gitReads: 0,
  writes: 0,
};
(globalThis as unknown as { __legacyFakes: Fakes }).__legacyFakes = fakes;

const CONVERTED = [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text: 'Old body' }] }];
(globalThis as unknown as { __legacyConverted: unknown }).__legacyConverted = CONVERTED;

const F = 'const f = () => globalThis.__legacyFakes;';

const STUBS = {
  '/app/utils/db.server.ts': stubModule(`${F}
const teaching = ['OWNER', 'TEACHER', 'ASSISTANT'];
export const getAuthSession = async (_request, options) => {
  (f().sessionOptions ??= []).push(options ?? null);
  if (!f().userId) return null;
  if (f().confinedTo && !options?.allowConfined) return null;
  return {
    userId: f().userId,
    userLogin: 'u',
    confined: f().confinedTo ? { classroomId: f().confinedTo, embedded: false } : null,
  };
};
export const ClassmojiService = {
  page: {
    findById: async () => ({
      id: 'page-1', title: 'Week 1', slug: 'week-1', width: 2, is_draft: false,
      is_public: f().isPublic, content_path: 'pages/week-1', classroom_id: 'class-1',
      header_image_url: null, header_image_position: null,
      classroom: { id: 'class-1', slug: 'cs1', name: 'CS1', status: 'ACTIVE',
        collab_enabled: f().collabEnabled, code_exercises_enabled: true, content_repo: 'content-cs1',
        git_organization: { provider: 'GITHUB', login: 'org' } },
    }),
  },
  pageSections: {
    sectionViewer: async args => {
      (f().viewerCalls ??= []).push(args);
      const role = f().role;
      const editor = role === 'OWNER' || role === 'TEACHER';
      return { role, acceptedRole: null, teachingTeam: teaching.includes(role),
        student: role === 'STUDENT', canEditAnyState: editor, revealAll: teaching.includes(role),
        canUnlock: role === 'STUDENT', canSeeActivity: false, canViewDrafts: teaching.includes(role) };
    },
    readerState: async () => null,
  },
  pageContent: {
    getPreviewStatus: async () => ({ exists: false }),
    previewBranchName: path => 'preview/' + path,
  },
  contentDelivery: { tierFor: () => 'week' },
  media: { uploadCapabilityFor: async () => null },
  lexicon: { listCards: async () => [] },
};
`),
  '@classmoji/services': stubModule('export const uploadRefusalStatus = () => null;'),
  '/app/utils/auth.server.ts': stubModule('export const pageMutationBlocked = () => null;'),
  '/app/utils/classroomRole.server.ts': stubModule(
    'export const findClassroomRole = async () => globalThis.__legacyFakes.role;'
  ),
  '/app/utils/content.server.ts': stubModule(`${F}
export const loadPageContent = async () => {
  f().gitReads += 1;
  return f().gitFormat === 'html'
    ? { format: 'html', content: '<p>Old body</p>', coverImage: null, sha: 'html-sha' }
    : { format: 'json', content: globalThis.__legacyConverted, coverImage: null, sha: 'json-sha' };
};
export const savePageContent = async () => { f().writes += 1; return { sha: 'x', commit: 'y' }; };
export const savePageCoverImage = async () => { throw new Error('no writes here'); };
export const uploadPageAsset = async () => { throw new Error('no writes here'); };
`),
  '/app/utils/legacyPage.server.ts': stubModule(`${F}
export const pageIsLegacyInGit = async () => { f().probeCalls += 1; return f().probe; };
`),
  '/app/utils/mediaDownloads.server.ts': stubModule(
    'export const loadMediaDownloads = async () => ({});'
  ),
  '/app/utils/pageComments.server.ts': stubModule(
    'export const readerCommentsFor = () => undefined;'
  ),
  '/app/utils/assetRefs.server.ts': stubModule(`
export const assetResolveContext = () => null;
export const resolveDocumentAssets = async () => ({ assets: {}, srcSets: {} });
export const canonicalizeAssetRef = async x => x;
export const canonicalizeDocumentAssets = async x => x;
export const canonicalizeOpsAssets = async x => x;
`),
  '/app/utils/collab.server.ts': stubModule(`${F}
export const liveEditingEnv = classroom => (classroom.collab_enabled ? { httpUrl: 'http://collab', wsUrl: 'ws://collab', secret: 's' } : null);
export const collabEditorData = async () => ({ room: 'page:page-1:1', token: 't' });
export const fetchLiveSnapshot = async () => {
  f().snapshotCalls += 1;
  if (f().snapshot === 'fails') throw new Error('timeout');
  if (f().snapshot === 'refused') throw Object.assign(new Error('HTTP 422'), { status: 422, body: { error: 'legacy-html' } });
  return { epoch: 1, version: 3, live: false, content: { blocks: globalThis.__legacyConverted, coverImage: null } };
};
export const readPageBookkeeping = async () => null;
export const liveEditingBlockedFor = async () => false;
export const notifyPageMeta = async () => {};
export const notifyPreviewChanged = async () => {};
export const readEditorName = async () => 'u';
export const requestCheckpoint = async () => ({});
`),
  '/app/utils/readerDeps.server.ts': stubModule(`
export const readerPayloadDeps = {
  assetContext: () => null,
  resolveAssets: async () => ({ assets: {}, srcSets: {} }),
  loadMediaDownloads: async () => ({}),
  linkedPages: async () => [],
  readerComments: async () => undefined,
};
export const appScheduleHref = async () => null;
`),
  '/app/utils/collabPreview.server.ts': stubModule(`
export const acceptPreviewLive = async () => ({});
export const normalizePageBlocks = x => x;
export const previewBaseContent = async () => null;
`),
  '/app/utils/saveOps.server.ts': stubModule(
    'export const OPS_MALFORMED_ANSWER = {}; export const readCanonicalSaveOps = async () => null;'
  ),
};

interface LoaderData {
  /** The document the page shows: the reader's on a read-only path, else the editors'. */
  content: unknown;
  reader?: { content: unknown } | null;
  /** Which document shipped: the reader payload's, or the editors' `content`. */
  shipped: 'reader' | 'editor';
  /** The top-level (editors') `content` exactly as the loader sent it. */
  editorContent: unknown;
  collab: unknown;
  canEdit: boolean;
  legacyNotice: boolean;
  legacyReadOnly: boolean;
  codeExercises: unknown;
}

let loader: (args: unknown) => Promise<LoaderData>;
let action: (args: unknown) => Promise<Response>;

test.beforeAll(async () => {
  ({ loader, action } = await importWithStubs<{ loader: typeof loader; action: typeof action }>(
    new URL('../../app/routes/$classroomSlug.$pageId/route.server.ts?legacy', import.meta.url),
    STUBS
  ));
});

const EMPTY = [{ type: 'paragraph', content: [] }];

async function view(over: Partial<Fakes>): Promise<LoaderData> {
  Object.assign(fakes, {
    userId: null,
    role: null,
    collabEnabled: true,
    isPublic: true,
    gitFormat: 'html',
    snapshot: 'refused',
    probe: true,
    probeCalls: 0,
    snapshotCalls: 0,
    gitReads: 0,
    writes: 0,
    confinedTo: null,
    sessionOptions: [],
    viewerCalls: [],
    ...over,
  });
  const data = await loader({
    ...routerArgs('http://localhost:6100/cs1/page-1'),
    params: { classroomSlug: 'cs1', pageId: 'page-1' },
  });
  // A read-only path ships its document in the reader payload, an editor in `content`.
  return {
    ...data,
    content: data.reader ? data.reader.content : data.content,
    shipped: data.reader ? 'reader' : 'editor',
    editorContent: data.content,
  };
}

/** The shape of a legacy page's view for staff who could edit: the reader, empty, the notice, no room. */
function expectLegacyReader(data: LoaderData) {
  expect(data.collab).toBeNull();
  expect(data.shipped).toBe('reader');
  expect(data.editorContent).toBeNull();
  expect(data.content).toEqual(EMPTY);
  expect(data.legacyNotice).toBe(true);
  expect(data.legacyReadOnly).toBe(true);
}

test.describe('in-app page loader, a page git holds as legacy HTML', () => {
  for (const role of ['OWNER', 'TEACHER'] as const) {
    test(`${role.toLowerCase()} in a live classroom: the "can't be shown" reader, no live room, no snapshot asked`, async () => {
      const data = await view({ userId: 'u', role });
      expectLegacyReader(data);
      // The probe said legacy: the room was never asked, git decided.
      expect(fakes.probeCalls).toBe(1);
      expect(fakes.snapshotCalls).toBe(0);
      expect(fakes.gitReads).toBe(1);
      expect(fakes.writes).toBe(0);
    });
  }

  test('owner in a live classroom, the probe misses it: collab refuses the snapshot, git decides the same', async () => {
    const data = await view({ userId: 'owner', role: 'OWNER', probe: false });
    expectLegacyReader(data);
    expect(fakes.snapshotCalls).toBe(1);
    expect(fakes.gitReads).toBe(1);
  });

  test('owner in a live classroom, the room does not answer: git decides the same', async () => {
    const data = await view({ userId: 'owner', role: 'OWNER', probe: false, snapshot: 'fails' });
    expectLegacyReader(data);
  });

  test('the probe alone never withholds the live editor: git with content.json keeps it', async () => {
    const data = await view({ userId: 'owner', role: 'OWNER', gitFormat: 'json', probe: true });
    expect(data.collab).not.toBeNull();
    expect(data.shipped).toBe('editor');
    expect(data.editorContent).toEqual(CONVERTED);
    expect(data.legacyNotice).toBe(false);
    expect(data.legacyReadOnly).toBe(false);
  });

  test('owner in a classroom without live editing: empty, "can\'t be shown", no git editor', async () => {
    const data = await view({ userId: 'owner', role: 'OWNER', collabEnabled: false });
    expectLegacyReader(data);
    expect(fakes.probeCalls).toBe(0);
    expect(fakes.snapshotCalls).toBe(0);
  });

  test('assistant: empty with "can\'t be shown"', async () => {
    const data = await view({ userId: 'ta', role: 'ASSISTANT' });
    expect(data.collab).toBeNull();
    expect(data.content).toEqual(EMPTY);
    expect(data.legacyNotice).toBe(true);
    expect(data.legacyReadOnly).toBe(false);
    expect(fakes.snapshotCalls).toBe(0);
  });

  test('student: empty, no notice', async () => {
    const data = await view({ userId: 'stu', role: 'STUDENT' });
    expect(data.content).toEqual(EMPTY);
    expect(data.legacyNotice).toBe(false);
    expect(fakes.probeCalls).toBe(0);
    expect(fakes.snapshotCalls).toBe(0);
  });

  test('anonymous visitor on a public page: empty, no notice', async () => {
    const data = await view({});
    expect(data.content).toEqual(EMPTY);
    expect(data.legacyNotice).toBe(false);
    expect(data.legacyReadOnly).toBe(false);
  });

  test('a page with content.json: no notice for anyone; the live editor reads the room', async () => {
    const live = await view({
      userId: 'owner',
      role: 'OWNER',
      gitFormat: 'json',
      probe: false,
      snapshot: 'answers',
    });
    expect(live.legacyNotice).toBe(false);
    expect(live.collab).not.toBeNull();
    expect(live.editorContent).toEqual(CONVERTED);
    expect(fakes.snapshotCalls).toBe(1);
    expect(fakes.gitReads).toBe(0);
    const ta = await view({ userId: 'ta', role: 'ASSISTANT', gitFormat: 'json' });
    expect(ta.legacyNotice).toBe(false);
    expect(ta.content).toEqual(CONVERTED);
  });
});

test.describe('in-app page loader: the reader and the editors never share a document', () => {
  // The reader's document is link-redacted (a dropped link would be deleted by
  // a save), so it must never be the one an editor mounts.
  test('editors get `content` and no reader payload', async () => {
    for (const over of [
      { userId: 'owner', role: 'OWNER' as const, gitFormat: 'json' as const },
      { userId: 'owner', role: 'OWNER' as const, gitFormat: 'json' as const, collabEnabled: false },
    ]) {
      const data = await view(over);
      expect(data.shipped).toBe('editor');
      expect(data.reader).toBeNull();
      expect(data.editorContent).toEqual(CONVERTED);
    }
  });

  test('every read-only path gets the reader payload and no editor document', async () => {
    for (const over of [
      { userId: 'stu', role: 'STUDENT' as const, gitFormat: 'json' as const },
      { gitFormat: 'json' as const },
      { userId: 'ta', role: 'ASSISTANT' as const, gitFormat: 'json' as const },
      // A legacy page, with or without live editing: the owner reads it.
      { userId: 'owner', role: 'OWNER' as const, collabEnabled: false },
      { userId: 'owner', role: 'OWNER' as const },
    ]) {
      const data = await view(over);
      expect(data.shipped, JSON.stringify(over)).toBe('reader');
      expect(data.editorContent, JSON.stringify(over)).toBeNull();
    }
  });

  test('the route re-seeds its editor when the reader gives way to an editor on the same page', () => {
    const route = readFileSync(
      fileURLToPath(new URL('../../app/routes/$classroomSlug.$pageId/route.tsx', import.meta.url)),
      'utf8'
    );
    expect(route).toContain(
      'if (lastPageIdRef.current !== page.id || lastShownReaderRef.current !== Boolean(reader)) {'
    );
    const reset = route.slice(route.indexOf('lastShownReaderRef.current = Boolean(reader);'));
    expect(reset.slice(0, 400)).toContain('setEditorDoc(content);');
    expect(reset.slice(0, 400)).toContain('setContentToken(contentSha);');
  });
});

test.describe('in-app page action, a page git holds as legacy HTML', () => {
  test('a git-editor save (no live editing) is refused with 422 and writes nothing', async () => {
    Object.assign(fakes, {
      userId: 'owner',
      role: 'OWNER',
      collabEnabled: false,
      gitFormat: 'html',
      writes: 0,
    });
    const response = await action({
      params: { classroomSlug: 'cs1', pageId: 'page-1' },
      request: new Request('http://localhost:6100/cs1/page-1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ intent: 'save', content: JSON.stringify(EMPTY) }),
      }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error:
        "This page is in an old format and can't be changed here. The Classmoji team can convert it.",
    });
    expect(fakes.writes).toBe(0);
  });
});

// ─── The class site ──────────────────────────────────────────────────────────

const SITE_STUBS = (role: Role | null) => ({
  './tenant.server.ts': stubModule(`
const STAFF = new Set(['OWNER', 'TEACHER']);
export const resolveSiteContext = async () => ({
  site: { classroom_id: 'class-1', home_page_id: null, classroom: { name: 'CS1', slug: 'cs1' } },
  viewer: { userId: ${role ? "'u'" : 'null'}, role: ${role ? `'${role}'` : 'null'}, login: 'u', name: 'U' },
  memberLinkOrigin: '', seoOrigin: null,
});
export const isStaff = viewer => viewer.role !== null && STAFF.has(viewer.role);
export const isMember = viewer => viewer.role !== null;
export const siteReadRole = viewer => viewer.role ?? viewer.pendingRole ?? null;
export const publicPathOf = pathname => pathname;
`),
  './pageRender.server.ts': stubModule(`
export const loadSitePageView = async () => ({ title: 'Week 1', coverImage: null, description: null, legacyFormat: true, island: { payload: { content: [], assets: {}, srcSets: {} } }, assets: {} });
export const siteReaderPolicy = () => ({ assetsOrigin: null, connect: true });
`),
  './headers.server.ts': stubModule(
    'export const siteHeaders = () => ({}); export const routeSiteHeaders = () => new Headers();'
  ),
  './env.server.ts': stubModule("export const pagesUrl = () => 'http://pages';"),
  './pageLookup.server.ts': stubModule(`
export const findSitePage = async () => ({ id: 'page-1', title: 'Week 1', slug: 'week-1', content_path: 'pages/week-1', is_public: true, is_draft: false });
export const mayReadOnSite = () => true;
`),
  '/app/utils/db.server.ts': stubModule(`
export const ClassmojiService = { site: {
  isPageVisibleOnSite: () => true,
} };
`),
});

async function siteView(role: Role | null): Promise<{ legacyNotice: boolean }> {
  const { loader: siteLoader } = await importWithStubs<{
    loader: (args: unknown) => Promise<{ data: { legacyNotice: boolean } }>;
  }>(
    new URL(`../../app/site/page.tsx?legacy-${role ?? 'anon'}`, import.meta.url),
    SITE_STUBS(role)
  );
  const result = await siteLoader({
    ...routerArgs('http://cs1.classmoji.test/week-1'),
    params: { subdomain: 'cs1', pageSlug: 'week-1' },
  });
  return result.data;
}

test.describe('class site, a page git holds as legacy HTML', () => {
  test('staff get the notice; members who are not staff and anonymous visitors do not', async () => {
    expect((await siteView('OWNER')).legacyNotice).toBe(true);
    expect((await siteView('TEACHER')).legacyNotice).toBe(true);
    expect((await siteView('STUDENT')).legacyNotice).toBe(false);
    expect((await siteView(null)).legacyNotice).toBe(false);
  });
});

/**
 * A confined launch session (an LMS learner's) on the in-app page: read with
 * `allowConfined`; on its own classroom's page its confinement reaches the
 * reader rule (which holds it to STUDENT); on another classroom's page it is
 * no session at all, so a public page reads as it does to anyone.
 */
test.describe('in-app page loader, a confined session', () => {
  test('its own classroom: the confinement reaches the reader rule', async () => {
    await view({ userId: 'u', role: 'STUDENT', confinedTo: 'class-1', gitFormat: 'json' });
    expect(fakes.sessionOptions).toEqual([{ allowConfined: true }]);
    expect(fakes.viewerCalls).toEqual([
      expect.objectContaining({
        userId: 'u',
        classroomId: 'class-1',
        confined: {
          classroomId: 'class-1',
          embedded: false,
          frameOrigins: [],
          linksStayInFrame: false,
        },
      }),
    ]);
  });

  test('another classroom’s public page: anonymous, the viewer never read', async () => {
    const data = await view({
      userId: 'u',
      role: 'OWNER',
      confinedTo: 'class-2',
      gitFormat: 'json',
    });
    expect(fakes.viewerCalls).toEqual([]);
    expect(data.canEdit).toBe(false);
    expect(data.shipped).toBe('reader');
  });

  test('its code exercises show their code only, on its own and another class’s page', async () => {
    withRunner();
    try {
      const student = { userId: 'u', role: 'STUDENT' as const, gitFormat: 'json' as const };
      expect((await view(student)).codeExercises).toMatchObject({ pageId: 'page-1' });
      expect((await view({ ...student, confinedTo: 'class-1' })).codeExercises).toBeNull();
      expect((await view({ ...student, confinedTo: 'class-2' })).codeExercises).toBeNull();
    } finally {
      restoreRunner();
    }
  });

  test('a full session passes no confinement', async () => {
    await view({ userId: 'u', role: 'STUDENT', gitFormat: 'json' });
    expect(fakes.viewerCalls).toEqual([expect.objectContaining({ confined: null })]);
  });
});
