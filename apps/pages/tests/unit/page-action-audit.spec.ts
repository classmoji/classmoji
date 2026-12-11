/**
 * The page editor's action and the audit rows it leaves: the REAL route
 * (`$classroomSlug.$pageId/route.server.ts`) and the real modules it calls
 * (the content wrappers, the live accept, the cover rows, the audit funnel,
 * `auditActor`), with only their I/O faked (`importTreeWithStubs`): the
 * database and services, the collab server's internal API, git's branch
 * compare. The fake `audit.record` is the real rule (`recordWith`) over a
 * fake `create`, so every row is checked as the audit service checks it.
 *
 * - preview-accept: a live merge is the route's one row, and its branch is
 *   discarded with `actor: null`; a git merge is the service's row, for the
 *   actor `auditActor` built, and the route writes none; a conflict, none.
 * - covers: the same cover writes no row; an upload is the service's file row
 *   and the route's cover row; an outside address is recorded as outside only.
 * - save: a git save that made a commit is one row with its sha; a refused
 *   save, none.
 * - a lexicon term mark the save service refuses (the save, the cover, the
 *   cover upload): another classroom's term writes one ACCESS_DENIED row
 *   (`other_classroom`), an id of no term none; both answer the same 422.
 */
import { test, expect } from '@playwright/test';
import { ContentService } from '@classmoji/services';
import { recordForActorWith, recordWith } from '@classmoji/services/audit';
import { rememberSessionImpersonator } from '@classmoji/auth/request-impersonator';

import { importTreeWithStubs, stubModule } from '../helpers/dataRequest.helpers.ts';

type Row = { user_id: string; role: string; resource_type: string; action: string } & {
  resource_id: string;
  classroom_id: string;
  data: Record<string, unknown>;
};

class PreviewResolutionError extends Error {
  code = 'X';
  ids: string[] = [];
}
class PageOpsBaseMismatchError extends Error {}
/** The service's term refusal: the same sentence whichever id it names. */
class PageTermNotInClassroomError extends Error {
  readonly status = 422;
  readonly code = 'UNKNOWN_TERM';
  readonly otherClassroom?: true;
  constructor(options?: { otherClassroom?: boolean }) {
    super("This page names a term that isn't in this class's lexicon.");
    if (options?.otherClassroom) this.otherClassroom = true;
  }
}

interface Fakes {
  live: boolean;
  impersonatedBy: string | null;
  rows: Row[];
  /** The ACCESS_DENIED rows `recordRefusal` was asked for. */
  refusals: Array<{ caller: unknown; row: unknown }>;
  calls: Array<{ name: string; args: unknown[] }>;
  /** The cover content.json holds before the change. */
  storedCover: { url: string; position: number } | null;
  /** What the git accept answers. */
  accept: Record<string, unknown>;
  /** What the live merge answers: applied, or a conflict. */
  liveMerge: 'applied' | 'conflict';
  /** What a plain save (and a cover write) does. */
  save: 'commits' | 'conflicts' | 'foreign-term' | 'unknown-term';
}

const fakes: Fakes = {
  live: false,
  impersonatedBy: null,
  rows: [],
  refusals: [],
  calls: [],
  storedCover: null,
  accept: {},
  liveMerge: 'applied',
  save: 'commits',
};

/** The save service's refusal for a term mark, as the fakes are set. */
const termRefusal = () =>
  fakes.save === 'foreign-term'
    ? new PageTermNotInClassroomError({ otherClassroom: true })
    : fakes.save === 'unknown-term'
      ? new PageTermNotInClassroomError()
      : null;

const BLOCKS = [
  { id: 'a', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'One', styles: {} }] },
];

const page = () => ({
  id: 'page-1',
  title: 'Syllabus',
  slug: 'syllabus',
  width: 2,
  is_draft: false,
  content_path: 'pages/syllabus',
  classroom_id: 'class-1',
  classroom: {
    id: 'class-1',
    slug: 'cs1',
    status: 'ACTIVE',
    collab_enabled: fakes.live,
    content_repo: 'content-cs1',
    content_key_version: 0,
    git_organization: { provider: 'GITHUB', login: 'org' },
  },
});

const create = async (row: Row) => {
  fakes.rows.push(row);
  return { id: `row-${fakes.rows.length}` };
};
const called =
  (name: string) =>
  async (...args: unknown[]) => {
    fakes.calls.push({ name, args });
  };
const callsOf = (name: string) => fakes.calls.filter(call => call.name === name);

const services = {
  audit: { create, record: (row: unknown) => recordWith(create, row as never) },
  page: {
    findById: async () => page(),
    quickUpdate: called('page.quickUpdate'),
  },
  contentDelivery: { canonicalizeAssetRef: async (_ctx: unknown, ref: string) => ref },
  media: { mediaRoutingResponse: () => null },
  pageContent: {
    PreviewResolutionError,
    PageOpsBaseMismatchError,
    PageTermNotInClassroomError,
    previewBranchName: (path: string) => `preview/${path}`,
    ensureBlockIds: (blocks: unknown) => blocks,
    coverMediaRefAllowed: async () => true,
    loadPageContent: async (_page: unknown, options: { ref?: string } = {}) => ({
      format: 'json',
      blocks: BLOCKS,
      coverImage: options.ref ? null : fakes.storedCover,
      sha: 'accepted-sha',
    }),
    savePageContent: async (...args: unknown[]) => {
      fakes.calls.push({ name: 'savePageContent', args });
      if (fakes.save === 'conflicts') throw Object.assign(new Error('stale'), { status: 409 });
      const refused = termRefusal();
      if (refused) throw refused;
      return { sha: 'saved-sha', commit: 'saved-commit', coverImage: null };
    },
    savePageContentWithMerge: async (...args: unknown[]) => {
      fakes.calls.push({ name: 'savePageContentWithMerge', args });
      return { merged: false, conflict: true, units: [], auto_merged: 0, ours_sha: 'ours' };
    },
    acceptPreview: async (...args: unknown[]) => {
      fakes.calls.push({ name: 'acceptPreview', args });
      return fakes.accept;
    },
    discardPreview: async (...args: unknown[]) => {
      fakes.calls.push({ name: 'discardPreview', args });
      return { discarded: true, existed: true, audit: { written: 0, missed: 0 } };
    },
    // As the service does: the committed file's row, for the actor it is handed.
    uploadPageAsset: async (...args: unknown[]) => {
      fakes.calls.push({ name: 'uploadPageAsset', args });
      const [target, buffer, filename, { actor }] = args as [
        { id: string; classroom_id: string; content_path: string },
        Buffer,
        string,
        { actor: Parameters<typeof recordForActorWith>[1] },
      ];
      const path = `${target.content_path}/assets/1700000000000-${filename}`;
      const audit = await recordForActorWith(create as never, actor, {
        classroomId: target.classroom_id,
        resourceType: 'PAGES',
        resourceId: target.id,
        action: 'UPDATE',
        data: { path, sha: 'asset-sha', size: buffer.length },
      });
      return { url: path, path, sha: 'asset-sha', displayUrl: 'https://cdn/x?sig=1', audit };
    },
  },
};

const shared = globalThis as unknown as {
  __pageActionFakes: Fakes;
  __pageActionServices: typeof services;
  __pageActionSession: () => unknown;
};
shared.__pageActionFakes = fakes;
shared.__pageActionServices = services;
const session = () => ({
  userId: 'teacher-1',
  userLogin: 'ada',
  session: { session: fakes.impersonatedBy ? { impersonatedBy: fakes.impersonatedBy } : {} },
});
shared.__pageActionSession = session;

const F = 'const f = () => globalThis.__pageActionFakes;';

const STUBS = {
  '.css': stubModule(''),
  '/app/utils/db.server.ts': stubModule(`
export const ClassmojiService = globalThis.__pageActionServices;
export const getAuthSession = async () => globalThis.__pageActionSession();
export const prisma = {
  user: { findUnique: async () => ({ name: 'Ada' }) },
  collabDoc: { findUnique: async () => null },
};
`),
  '/app/utils/auth.server.ts': stubModule('export const pageMutationBlocked = () => null;'),
  // The refusal recorders: the real ones write through the audit service's
  // database client; these keep what they were asked to record.
  '@classmoji/auth/refusal-audit': stubModule(`${F}
export const recordRefusal = async (_request, caller, row) => { f().refusals.push({ caller, row }); };
export const recordMemberOrNonMemberRefusal = async (_request, caller, row) => { f().refusals.push({ caller, row }); };
export const recordMutationRefusal = async () => {};
`),
  '/app/utils/classroomRole.server.ts': stubModule(
    "export const findClassroomRole = async () => 'TEACHER'; export const canEditPages = () => true;"
  ),
  // The collab server's internal API, by path.
  '/app/utils/collabEnv.server.ts': stubModule(`${F}
export class CollabRequestError extends Error {
  constructor(message, status, body = null) { super(message); this.name = 'CollabRequestError'; this.status = status; this.body = body; }
}
export const DEV_COLLAB_INTERNAL_SECRET = 'dev';
export const DEFAULT_COLLAB_PORT = 1;
export const collabEnv = () => ({ httpUrl: 'http://collab', wsUrl: 'ws://collab', secret: 's' });
export const buildCollabLoaderData = () => null;
export const pageInternalPath = (id, action) => '/internal/page/' + id + '/' + action;
export const collabInternalRequest = async (_env, method, path, body) => {
  f().calls.push({ name: 'collab ' + method + ' ' + path.split('/').pop(), args: [body] });
  if (path.endsWith('merge-preview') && f().liveMerge === 'conflict') {
    throw new CollabRequestError('HTTP 409', 409, { error: 'conflicts', conflicts: [{ id: 'a' }] });
  }
  return path.endsWith('merge-preview') ? { applied: true, version: 9 } : {};
};
`),
  '/app/utils/legacyPage.server.ts': stubModule(
    'export const pageIsLegacyInGit = async () => false;'
  ),
  '/app/utils/mediaDownloads.server.ts': stubModule(
    'export const loadMediaDownloads = async () => ({});'
  ),
  '/app/utils/pageComments.server.ts': stubModule(
    'export const readerCommentsFor = () => undefined;'
  ),
  '/app/utils/readerDeps.server.ts': stubModule(`
export const readerPayloadDeps = {};
export const appScheduleHref = async () => null;
`),
};

type Action = (args: { params: Record<string, string>; request: Request }) => Promise<Response>;
let action: Action;

const realCompare = ContentService.compareBranches;

test.beforeAll(async () => {
  ({ action } = await importTreeWithStubs<{ action: Action }>(
    new URL('../../app/routes/$classroomSlug.$pageId/route.server.ts', import.meta.url),
    STUBS,
    'page-action-audit'
  ));
  // The live accept's one git read: the preview branch and its merge-base.
  ContentService.compareBranches = (async () => ({
    merge_base_sha: 'fork-point',
    ahead_by: 1,
  })) as unknown as typeof ContentService.compareBranches;
});

test.afterAll(() => {
  ContentService.compareBranches = realCompare;
});

test.beforeEach(() => {
  Object.assign(fakes, {
    live: false,
    impersonatedBy: null,
    rows: [],
    refusals: [],
    calls: [],
    storedCover: null,
    accept: {},
    liveMerge: 'applied',
    save: 'commits',
  });
});

/** The request, its session read as the gate leaves it for `auditActor`. */
function withSession(request: Request) {
  rememberSessionImpersonator(request, session());
  return { params: { classroomSlug: 'cs1', pageId: 'page-1' }, request };
}
const postJson = (body: unknown) =>
  withSession(
    new Request('http://pages/cs1/page-1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );

const ROW = {
  user_id: 'teacher-1',
  classroom_id: 'class-1',
  role: 'TEACHER',
  resource_type: 'PAGES',
  resource_id: 'page-1',
  action: 'UPDATE',
};

test.describe('preview-accept', () => {
  test('a live merge is the route’s one row; the branch goes with actor: null', async () => {
    fakes.live = true;
    fakes.impersonatedBy = 'admin-1';

    const response = await action(
      postJson({ intent: 'preview-accept', resolutions: [{ id: 'a', choose: 'theirs' }] })
    );

    expect(response.status).toBe(302);
    expect(callsOf('collab POST merge-preview')).toHaveLength(1);
    const [discard] = callsOf('discardPreview');
    expect(discard.args[1]).toEqual({ actor: null });
    expect(callsOf('acceptPreview')).toEqual([]);
    expect(fakes.rows).toEqual([
      {
        ...ROW,
        resource_id: 'page-1',
        data: {
          tool: 'pages:page.preview_accept',
          outcome: 'merged',
          committed_to: 'live',
          semantic: true,
          new_version: 9,
          resolutions: [{ id: 'a', choose: 'theirs' }],
          resolutions_count: 1,
          impersonated_by: 'admin-1',
        },
      },
    ]);
  });

  test('a live conflict writes no row and keeps the branch', async () => {
    fakes.live = true;
    fakes.liveMerge = 'conflict';

    const response = await action(postJson({ intent: 'preview-accept' }));

    expect(response.status).toBe(409);
    expect(callsOf('discardPreview')).toEqual([]);
    expect(fakes.rows).toEqual([]);
  });

  test('a git merge is the service’s row, for the actor auditActor built; the route writes none', async () => {
    fakes.impersonatedBy = 'admin-1';
    fakes.accept = { merged: true, sha: 'accepted-sha', audit: { written: 1, missed: 0 } };

    const response = await action(postJson({ intent: 'preview-accept' }));

    expect(response.status).toBe(302);
    const [accept] = callsOf('acceptPreview');
    expect(accept.args[1]).toEqual({
      actor: {
        userId: 'teacher-1',
        role: 'TEACHER',
        tool: 'pages:page.preview_accept',
        impersonatedBy: 'admin-1',
      },
    });
    expect(fakes.rows).toEqual([]);
  });

  test('a git conflict writes no row', async () => {
    fakes.accept = {
      merged: false,
      conflict: true,
      units: [{ id: 'a' }],
      auto_merged: 0,
      ours_sha: 'o',
      theirs_sha: 't',
      audit: { written: 0, missed: 0 },
    };

    const response = await action(postJson({ intent: 'preview-accept' }));

    expect(response.status).toBe(409);
    expect(fakes.rows).toEqual([]);
  });
});

test.describe('the cover', () => {
  test('the same cover at the same position writes no row', async () => {
    fakes.storedCover = { url: 'pages/syllabus/assets/hero.png', position: 30 };

    const response = await action(
      postJson({ intent: 'set-header-image', url: 'pages/syllabus/assets/hero.png', position: 30 })
    );

    expect(response.status).toBe(200);
    expect(callsOf('savePageContent')).toHaveLength(1);
    expect(fakes.rows).toEqual([]);
  });

  test('an outside address is recorded as outside only', async () => {
    fakes.storedCover = { url: 'pages/syllabus/assets/hero.png', position: 30 };

    await action(
      postJson({
        intent: 'set-header-image',
        url: 'https://images.example/photo.jpg?token=secret',
        position: 40,
      })
    );

    expect(fakes.rows).toEqual([
      {
        ...ROW,
        data: {
          tool: 'pages:page.cover_set',
          external: true,
          position: 40,
          prior_url: 'pages/syllabus/assets/hero.png',
          prior_position: 30,
          new_sha: 'saved-sha',
        },
      },
    ]);
    expect(JSON.stringify(fakes.rows)).not.toContain('secret');
  });

  test('an upload is the service’s file row and the route’s cover row', async () => {
    const form = new FormData();
    form.set('intent', 'upload-header-image');
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'hero.png', { type: 'image/png' }));

    const response = await action(
      withSession(new Request('http://pages/cs1/page-1', { method: 'POST', body: form }))
    );

    expect(response.status).toBe(200);
    const path = 'pages/syllabus/assets/1700000000000-hero.png';
    expect(fakes.rows).toEqual([
      {
        ...ROW,
        data: { tool: 'pages:page.cover_upload', path, sha: 'asset-sha', size: 3 },
      },
      {
        ...ROW,
        data: { tool: 'pages:page.cover_set', url: path, position: 50, new_sha: 'saved-sha' },
      },
    ]);
  });
});

test.describe('a git save', () => {
  const TOKEN = 'a'.repeat(40);

  test('a save that made a commit is one row with its sha', async () => {
    const response = await action(
      postJson({ intent: 'save', content: JSON.stringify(BLOCKS), content_sha: TOKEN })
    );

    expect(response.status).toBe(200);
    expect(fakes.rows).toEqual([
      {
        ...ROW,
        data: {
          tool: 'pages:page.save',
          fields: ['content'],
          expected_sha: TOKEN,
          new_sha: 'saved-sha',
          commit_sha: 'saved-commit',
          committed_to: 'main',
        },
      },
    ]);
  });

  test('a token that is not a git sha is not recorded', async () => {
    await action(
      postJson({ intent: 'save', content: JSON.stringify(BLOCKS), content_sha: 'not a sha' })
    );
    expect(fakes.rows.map(row => row.data)).toEqual([
      {
        tool: 'pages:page.save',
        fields: ['content'],
        new_sha: 'saved-sha',
        commit_sha: 'saved-commit',
        committed_to: 'main',
      },
    ]);
  });

  test('a save that committed nothing (a conflict report) writes no row', async () => {
    fakes.save = 'conflicts';

    const response = await action(
      postJson({ intent: 'save', content: JSON.stringify(BLOCKS), content_sha: TOKEN })
    );

    expect(response.status).toBe(409);
    expect(callsOf('savePageContentWithMerge')).toHaveLength(1);
    expect(fakes.rows).toEqual([]);
  });

  test('a live page’s save is refused and writes no row', async () => {
    fakes.live = true;

    const response = await action(
      postJson({ intent: 'save', content: JSON.stringify(BLOCKS), content_sha: TOKEN })
    );

    expect(response.status).toBe(409);
    expect(callsOf('savePageContent')).toEqual([]);
    expect(fakes.rows).toEqual([]);
  });
});

test.describe('a lexicon term mark the save service refuses', () => {
  const TOKEN = 'a'.repeat(40);
  const SENTENCE = "This page names a term that isn't in this class's lexicon.";
  const writes = {
    save: () => postJson({ intent: 'save', content: JSON.stringify(BLOCKS), content_sha: TOKEN }),
    cover: () =>
      postJson({ intent: 'set-header-image', url: 'pages/syllabus/assets/hero.png', position: 40 }),
    upload: () => {
      const form = new FormData();
      form.set('intent', 'upload-header-image');
      form.set('file', new File([new Uint8Array([1, 2, 3])], 'hero.png', { type: 'image/png' }));
      return withSession(new Request('http://pages/cs1/page-1', { method: 'POST', body: form }));
    },
  };

  for (const [name, write] of Object.entries(writes)) {
    test(`${name}: another classroom's term is recorded, an id of no term is not; one answer`, async () => {
      fakes.impersonatedBy = 'admin-1';
      fakes.save = 'foreign-term';
      const foreign = await action(write());
      expect(foreign.status).toBe(422);
      expect(await foreign.json()).toEqual({ error: SENTENCE, notWritable: true });
      expect(fakes.refusals).toEqual([
        {
          caller: {
            userId: 'teacher-1',
            classroom: { id: 'class-1' },
            role: 'TEACHER',
            impersonatedBy: 'admin-1',
          },
          row: { tool: 'pages.edit', reason: 'other_classroom' },
        },
      ]);

      fakes.refusals = [];
      fakes.save = 'unknown-term';
      const unknown = await action(write());
      expect(unknown.status).toBe(422);
      expect(await unknown.json()).toEqual({ error: SENTENCE, notWritable: true });
      expect(fakes.refusals).toEqual([]);
      // Nothing was written, so no change row either.
      expect(fakes.rows.filter(row => row.data.tool !== 'pages:page.cover_upload')).toEqual([]);
    });
  }
});
