/**
 * The rows the deck editor's action writes itself, run for real with its
 * imports replaced by recording stubs (`importRouteWithStubs`): what reaches
 * the funnel is the `recordAudit` call the stubs record. Kept real: React
 * Router, the classroom-status rule, the body readers and the bounded labels
 * (`@classmoji/services/audit-label`).
 *
 * Pinned:
 *   - a git save that made a commit is one SLIDES / UPDATE row
 *     (`slides:deck.save`: `fields`, `new_sha`, `commit_sha`, the token when
 *     it is a git sha), on both save shapes; a save refused before its commit,
 *     none;
 *   - a live accept is the route's row, its picks bounded; a live merge whose
 *     branch could not be deleted afterwards is still recorded
 *     (`preview_kept: true`) and answers 502 as before;
 *   - deleting images records the counts the delete reported.
 */
import { test, expect } from '@playwright/test';

import { callsTo, importRouteWithStubs, resetRouteStubs } from '../helpers/routeStubs.helpers.ts';

type Action = (args: {
  request: Request;
  params: Record<string, string | undefined>;
}) => Promise<unknown>;

const KEEP = [
  'react-router',
  '~/utils/classroomWrites',
  '~/utils/deckFiles',
  '@classmoji/utils',
  '@classmoji/utils/upload-limit',
  '@classmoji/utils/repo-limits',
  '@classmoji/utils/return-path',
  '@classmoji/services/audit-label',
  '~/utils/slideDocumentAccess',
  '~/utils/codeExerciseSaveCheck.server',
];

const DECK_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'b'.repeat(40);

let deck: Action;

test.beforeAll(async () => {
  deck = (
    await importRouteWithStubs<{ action: Action }>(
      // Its own instance: another spec in this worker may load the route
      // with a different set of real imports.
      new URL('../../app/routes/$slideId/route.tsx?audit-rows', import.meta.url),
      KEEP
    )
  ).action;
});

const slide = (live = false) => ({
  id: DECK_ID,
  title: 'Deck',
  kind: 'DECK',
  classroom_id: 'class-1',
  content_path: 'slides/deck-x',
  created_by: 'teacher-1',
  is_draft: false,
  is_public: false,
  allow_team_edit: false,
  show_speaker_notes: false,
  multiplex_id: null,
  classroom: {
    id: 'class-1',
    slug: 'class-x',
    status: 'ACTIVE',
    collab_enabled: live,
    content_repo: 'content',
    git_organization: { login: 'org', provider: 'GITHUB' },
  },
});

const setup = (returns: Record<string, unknown> = {}, live = false) => {
  const row = slide(live);
  return resetRouteStubs({
    'getPrisma().slide.findUnique': async () => row,
    assertSlideAccess: async () => ({
      slide: row,
      userId: 'teacher-1',
      membership: { role: 'TEACHER' },
    }),
    isDeckSlide: () => true,
    liveEditingEnv: () => (live ? { httpUrl: 'http://collab', secret: 's' } : null),
    readEditorName: async () => 'Ada',
    recordAudit: async () => ({ written: true }),
    loadDeck: async () => ({ deck: { version: 1, slides: [] } }),
    parseSlidesFragment: () => ({ theme: 'white', codeTheme: 'github', slides: [], warnings: [] }),
    'slideService.buildEditorDeck': () => ({ version: 1, slides: [] }),
    saveDeck: async () => ({ sha: 'deck-sha', commit: 'deck-commit', html: '<div></div>' }),
    'ContentService.findOrphanedImages': async () => [],
    resolveDeckMedia: async (html: string) => html,
    gitBlobSha: () => 'html-sha',
    isCommitTooLargeRefusal: () => false,
    ...returns,
  });
};

const post = (fields: Record<string, string>) =>
  deck({
    request: new Request(`http://localhost/${DECK_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    }),
    params: { slideId: DECK_ID },
  });

/** The rows the action handed the funnel. */
const rows = () =>
  callsTo('recordAudit').map(
    call => call.args[1] as { action: string; data: Record<string, unknown> }
  );

/** Run `fn` with the route's failure log line silenced. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

const statusOf = (result: unknown): number =>
  result instanceof Response
    ? result.status
    : ((result as { init?: { status?: number } } | null)?.init?.status ?? 200);

const ROW = {
  user_id: 'teacher-1',
  classroom_id: 'class-1',
  role: 'TEACHER',
  resource_type: 'SLIDES',
  resource_id: DECK_ID,
  action: 'UPDATE',
};

test.describe('a git save', () => {
  test('a whole-deck save that made a commit is one row', async () => {
    setup();
    const result = await post({
      content: '<div class="slides"></div>',
      content_sha: TOKEN,
      sha_source: 'deck',
    });

    expect(statusOf(result)).toBe(200);
    expect(callsTo('recordAudit').map(call => call.args[1])).toEqual([
      {
        ...ROW,
        data: {
          tool: 'slides:deck.save',
          fields: ['content'],
          expected_sha: TOKEN,
          new_sha: 'deck-sha',
          commit_sha: 'deck-commit',
          committed_to: 'main',
        },
      },
    ]);
  });

  test('an ops save records the base it was made against and what it folded in', async () => {
    setup({
      'deckOpsPayloadSchema.parse': (ops: unknown) => ops,
      saveDeckFromOps: async () => ({
        merged: true,
        sha: 'ops-sha',
        commit: 'ops-commit',
        html: '<div></div>',
        auto_merged: 3,
        concurrent: 2,
        adoption_required: false,
      }),
    });
    const result = await post({
      ops: JSON.stringify([{ op: 'delete', id: 'a' }]),
      base_sha: TOKEN,
      sha_source: 'deck',
      resolutions: JSON.stringify([{ id: 'a', choose: 'ours' }, { id: 7 }]),
    });

    expect(statusOf(result)).toBe(200);
    expect(rows().map(row => row.data)).toEqual([
      {
        tool: 'slides:deck.save',
        fields: ['content'],
        expected_sha: TOKEN,
        new_sha: 'ops-sha',
        commit_sha: 'ops-commit',
        committed_to: 'main',
        concurrent: 2,
        resolutions: [{ id: 'a', choose: 'ours' }],
        resolutions_count: 1,
      },
    ]);
  });

  test('a token that is not a git sha is not recorded', async () => {
    setup();
    await post({ content: '<div class="slides"></div>', content_sha: 'nope', sha_source: 'deck' });
    expect(rows().map(row => row.data.expected_sha)).toEqual([undefined]);
  });

  test('a save refused before its commit writes no row', async () => {
    setup({
      saveDeck: async () => {
        throw Object.assign(new Error('Deck changed'), { name: 'DeckConflictError' });
      },
    });
    const result = await post({
      content: '<div class="slides"></div>',
      content_sha: TOKEN,
      sha_source: 'legacy_html',
    });

    expect(statusOf(result)).toBe(409);
    expect(rows()).toEqual([]);
  });

  type Committed = (committed: { sha: string; commit: string; concurrent?: number }) => void;
  const recordingFails = new Error('Database is down');

  test('a save whose recording fails after its commit is still one row, and answers as before', async () => {
    setup({
      saveDeck: async ({ onCommitted }: { onCommitted?: Committed }) => {
        onCommitted?.({ sha: 'deck-sha', commit: 'deck-commit' });
        throw recordingFails;
      },
    });
    const result = await quietly(() =>
      post({ content: '<div class="slides"></div>', content_sha: TOKEN, sha_source: 'deck' })
    );

    expect(result).toEqual({ error: 'Database is down' });
    expect(callsTo('recordAudit').map(call => call.args[1])).toEqual([
      {
        ...ROW,
        data: {
          tool: 'slides:deck.save',
          fields: ['content'],
          expected_sha: TOKEN,
          new_sha: 'deck-sha',
          commit_sha: 'deck-commit',
          committed_to: 'main',
          step_failed: 'record_commit',
        },
      },
    ]);
  });

  test('a merged save whose recording fails after its commit records what it folded in', async () => {
    setup({
      saveDeckWithMerge: async ({ onCommitted }: { onCommitted?: Committed }) => {
        onCommitted?.({ sha: 'merged-sha', commit: 'merged-commit', concurrent: 2 });
        throw recordingFails;
      },
    });
    // A chooser re-submit: straight to the merge.
    const result = await quietly(() =>
      post({
        content: '<div class="slides"></div>',
        content_sha: TOKEN,
        sha_source: 'deck',
        resolutions: JSON.stringify([{ id: 'a', choose: 'ours' }]),
      })
    );

    expect(result).toEqual({ error: 'Database is down' });
    expect(callsTo('saveDeck').map(call => call.path)).toEqual(['saveDeckWithMerge']);
    expect(rows().map(row => row.data)).toEqual([
      {
        tool: 'slides:deck.save',
        fields: ['content'],
        expected_sha: TOKEN,
        new_sha: 'merged-sha',
        commit_sha: 'merged-commit',
        committed_to: 'main',
        concurrent: 2,
        resolutions: [{ id: 'a', choose: 'ours' }],
        resolutions_count: 1,
        step_failed: 'record_commit',
      },
    ]);
  });

  test('an ops save whose recording fails after its commit is still one row', async () => {
    setup({
      'deckOpsPayloadSchema.parse': (ops: unknown) => ops,
      saveDeckFromOps: async ({ onCommitted }: { onCommitted?: Committed }) => {
        onCommitted?.({ sha: 'ops-sha', commit: 'ops-commit', concurrent: 0 });
        throw recordingFails;
      },
    });
    const result = await quietly(() =>
      post({
        ops: JSON.stringify([{ op: 'delete', id: 'a' }]),
        base_sha: TOKEN,
        sha_source: 'deck',
        resolutions: JSON.stringify([{ id: 'a', choose: 'theirs' }]),
      })
    );

    expect(result).toEqual({ error: 'Database is down' });
    expect(rows().map(row => row.data)).toEqual([
      {
        tool: 'slides:deck.save',
        fields: ['content'],
        expected_sha: TOKEN,
        new_sha: 'ops-sha',
        commit_sha: 'ops-commit',
        committed_to: 'main',
        resolutions: [{ id: 'a', choose: 'theirs' }],
        resolutions_count: 1,
        step_failed: 'record_commit',
      },
    ]);
  });

  test('a save that fails after its row was written writes no second row', async () => {
    setup({
      saveDeck: async ({ onCommitted }: { onCommitted?: Committed }) => {
        onCommitted?.({ sha: 'deck-sha', commit: 'deck-commit' });
        return { sha: 'deck-sha', commit: 'deck-commit', html: '<div></div>' };
      },
      resolveDeckMedia: async () => {
        throw new Error('Signing failed');
      },
    });
    const result = await quietly(() =>
      post({ content: '<div class="slides"></div>', content_sha: TOKEN, sha_source: 'deck' })
    );

    expect(result).toEqual({ error: 'Signing failed' });
    expect(rows().map(row => row.data.step_failed)).toEqual([undefined]);
  });
});

test.describe('a live accept', () => {
  const picks = Array.from({ length: 120 }, (_, i) => ({ id: `s-${i}`, choose: 'theirs' }));

  test('is the route’s row, its picks bounded', async () => {
    setup(
      {
        getDeckPreviewStatus: async () => ({ exists: true }),
        acceptDeckPreviewLive: async ({ onMerged }: { onMerged: (m: unknown) => void }) => {
          const merge = { version: 4, resolutions: picks };
          onMerged(merge);
          return { ok: true, ...merge };
        },
      },
      true
    );
    const result = await post({ intent: 'preview-accept', resolutions: JSON.stringify(picks) });

    expect(statusOf(result)).toBe(302);
    const [row] = rows();
    expect(row.data).toMatchObject({
      tool: 'slides:deck.preview_accept',
      outcome: 'merged',
      committed_to: 'live',
      new_version: 4,
      resolutions_count: 120,
    });
    expect(row.data.resolutions).toHaveLength(100);
    expect(row.data).not.toHaveProperty('preview_kept');
    expect(rows()).toHaveLength(1);
  });

  test('a merge whose branch could not be deleted is still recorded, and answers 502', async () => {
    setup(
      {
        getDeckPreviewStatus: async () => ({ exists: true }),
        acceptDeckPreviewLive: async ({ onMerged }: { onMerged: (m: unknown) => void }) => {
          onMerged({ version: 5, resolutions: [] });
          throw new Error('GitHub answered 500');
        },
      },
      true
    );
    const result = await quietly(() => post({ intent: 'preview-accept' }));

    expect(statusOf(result)).toBe(502);
    expect(rows().map(row => row.data)).toEqual([
      {
        tool: 'slides:deck.preview_accept',
        outcome: 'merged',
        committed_to: 'live',
        semantic: true,
        new_version: 5,
        preview_kept: true,
      },
    ]);
  });

  test('a failure before the merge writes no row', async () => {
    setup(
      {
        getDeckPreviewStatus: async () => ({ exists: true }),
        acceptDeckPreviewLive: async () => {
          throw new Error('collab unreachable');
        },
      },
      true
    );
    const result = await quietly(() => post({ intent: 'preview-accept' }));

    expect(statusOf(result)).toBe(502);
    expect(rows()).toEqual([]);
  });
});

test.describe('deleting images', () => {
  test('records the counts the delete reported', async () => {
    setup({
      'ContentService.deleteMultiple': async () => ({
        deleted: 1,
        errors: ['slides/deck-x/images/b.png: Not Found'],
      }),
    });
    await post({
      intent: 'delete-images',
      paths: JSON.stringify(['slides/deck-x/images/a.png', 'slides/deck-x/images/b.png']),
    });
    expect(rows().map(row => [row.action, row.data])).toEqual([
      ['DELETE', { tool: 'slides:deck.images_delete', deleted: 1, failed: 1 }],
    ]);
  });

  test('none when nothing was deleted', async () => {
    setup({
      'ContentService.deleteMultiple': async () => ({
        deleted: 0,
        errors: ['slides/deck-x/images/a.png: Not Found'],
      }),
    });
    await post({ intent: 'delete-images', paths: JSON.stringify(['slides/deck-x/images/a.png']) });
    expect(rows()).toEqual([]);
  });
});
