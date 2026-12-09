/**
 * The templates phase survives a retry: a copy an earlier attempt made is not
 * made again.
 *
 * `import-templates` runs the real `duplicateImportedTemplates` against a small
 * in-memory world: the job row, the imported Repository rows, and the source
 * and target organizations' repositories behind a stub git provider. A worker
 * that dies is a run whose next git call never answers; it is abandoned, its
 * pending timers are dropped (a killed process writes nothing more), and the
 * retry runs the task again on whatever reached the job row, as the web
 * banner's retry and `import_job_retry` do (they keep `id_maps` and only move
 * the failed or stalled phase back to pending).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

type Row = Record<string, unknown>;
type RepoRow = { id: string; classroom_id: string; template: string | null };

const SOURCE_ID = 'source';
const TARGET_ID = 'target';

let jobRow: Row | null = null;
let repoRows: RepoRow[] = [];
/** How many copies the job row recorded, at each write. */
let recordedSizes: number[] = [];

const db = {
  importJob: {
    findUnique: vi.fn(async () => (jobRow ? structuredClone(jobRow) : null)),
    update: vi.fn(async ({ data }: { data: Row }) => {
      jobRow = { ...(jobRow ?? {}), ...structuredClone(data) };
      const templates = (data.progress as { id_maps?: { templates?: object } } | undefined)?.id_maps
        ?.templates;
      if (templates) recordedSizes.push(Object.keys(templates).length);
      return { ...jobRow };
    }),
  },
  classroom: {
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
      const org = (login: string) => ({
        id: `org-${login}`,
        provider: 'GITHUB',
        login,
        github_installation_id: '1',
      });
      return where.id === SOURCE_ID
        ? { id: SOURCE_ID, slug: 'cs10-25f', git_organization: org('source-org') }
        : {
            id: TARGET_ID,
            slug: 'cs10-26w',
            content_namespace: 'cs10-26w',
            git_organization: org('target-org'),
          };
    }),
  },
  repository: {
    findMany: vi.fn(
      async ({
        where,
        orderBy,
      }: {
        where: { id: { in: string[] }; classroom_id: string };
        orderBy?: { id: 'asc' };
      }) => {
        const rows = repoRows
          .filter(row => where.id.in.includes(row.id) && row.classroom_id === where.classroom_id)
          .map(row => ({ id: row.id, template: row.template }));
        if (orderBy?.id === 'asc') rows.sort((a, b) => a.id.localeCompare(b.id));
        return rows;
      }
    ),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { id: { in: string[] }; template: string };
        data: { template: string };
      }) => {
        await gate('relink');
        let count = 0;
        for (const row of repoRows) {
          if (where.id.in.includes(row.id) && row.template === where.template) {
            row.template = data.template;
            count++;
          }
        }
        return { count };
      }
    ),
  },
};
vi.mock('@classmoji/database', () => ({ default: () => db }));

// ── The git world ───────────────────────────────────────────────────────────

/** Every repository that exists, `owner/name` lowercased. */
let repos: Set<string>;
/** Repositories created in the target org, in order. */
let created: string[];

/**
 * Where the worker dies: the step named here, from its `after`-th call on,
 * never answers. `null` = the worker lives.
 */
let killAt: { step: 'read-source' | 'upload' | 'relink'; after: number } | null = null;
/** A step whose `call`-th call throws (the worker lives on). */
let failAt: { step: 'relink'; call: number } | null = null;
const calls: Record<string, number> = {};
const hang = () => new Promise<never>(() => {});
/** The job row's recorded copies at each step's first call, before it runs. */
const recordedAt: Record<string, Record<string, string> | undefined> = {};
async function gate(step: 'read-source' | 'upload' | 'relink') {
  calls[step] = (calls[step] ?? 0) + 1;
  if (calls[step] === 1) {
    recordedAt[step] = structuredClone(
      (jobRow?.progress as { id_maps?: { templates?: Record<string, string> } } | undefined)
        ?.id_maps?.templates
    );
  }
  if (killAt && killAt.step === step && (calls[step] ?? 0) > killAt.after) await hang();
  if (failAt && failAt.step === step && calls[step] === failAt.call) {
    throw new Error('database unavailable');
  }
}

const key = (owner: string, name: string) => `${owner}/${name}`.toLowerCase();

vi.mock('../../../../services/src/git/index.ts', () => ({
  getGitProvider: () => ({
    getRepository: async (owner: string, name: string) => {
      if (owner === 'source-org') await gate('read-source');
      if (!repos.has(key(owner, name))) {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      }
      return { id: '7', name, url: `https://example.test/${owner}/${name}`, is_template: true };
    },
    repositoryExists: async (owner: string, name: string) => repos.has(key(owner, name)),
    createRepository: async (owner: string, name: string) => {
      repos.add(key(owner, name));
      created.push(name);
      return {};
    },
    deleteRepository: async (owner: string, name: string) => {
      repos.delete(key(owner, name));
    },
    markAsTemplate: async () => undefined,
  }),
}));
vi.mock('../../../../services/src/content/ContentService.ts', () => ({
  ContentService: {
    listFolder: async () => [
      { name: 'README.md', path: 'README.md', type: 'file', sha: 'a', size: 10 },
    ],
    getBlobContent: async () => ({ content: 'SGk=', sha: 'a' }),
    uploadBatch: async () => {
      await gate('upload');
    },
  },
}));
vi.mock('@classmoji/utils/error-report', () => ({ reportError: vi.fn() }));

vi.mock('@classmoji/services', async () => {
  const templateImport =
    await import('../../../../services/src/classmoji/templateImport.service.ts');
  return {
    ClassmojiService: { templateImport },
    describeTokenMintError: vi.fn(),
    getGitProvider: vi.fn(),
  };
});
vi.mock('@classmoji/services/import-progress', async importOriginal => importOriginal());
vi.mock('../../helpers/cloneContentRepo.ts', () => ({ cloneContentRepo: vi.fn() }));

const { buildInitialProgress, withIdMaps } = await import('@classmoji/services/import-progress');
const { importTemplatesTask } = await import('../classroomImport.ts');

const runTemplates = () =>
  (importTemplatesTask as unknown as { run: (p: unknown) => Promise<unknown> }).run({
    importJobId: 'job-1',
  });

/** Run the phase to its end, moving the clock past its 15s create pacing. */
async function runToEnd() {
  let finished = false;
  const run = runTemplates().finally(() => {
    finished = true;
  });
  while (!finished) await vi.advanceTimersByTimeAsync(1_000);
  return run;
}

/**
 * Run the phase until the worker dies (the gate stops answering), then drop
 * the run and every timer it left: nothing a killed process had pending is
 * written. The clock never moves here, so the writer's debounced writes never
 * land: only a write the phase awaited reaches the row, as in a real kill.
 * Every kill below comes before the second create, so no 15s pacing is due.
 */
async function runUntilKilled() {
  let finished = false;
  void runTemplates().finally(() => {
    finished = true;
  });
  const step = killAt?.step ?? '';
  const due = (killAt?.after ?? 0) + 1;
  for (let i = 0; i < 500 && (calls[step] ?? 0) < due; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(calls[step]).toBe(due);
  expect(finished).toBe(false);
  vi.clearAllTimers();
  killAt = null;
}

const TEMPLATES = ['lab1', 'lab2', 'lab3'];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  repos = new Set(TEMPLATES.map(name => key('source-org', name)));
  created = [];
  killAt = null;
  failAt = null;
  for (const k of Object.keys(calls)) delete calls[k];
  for (const k of Object.keys(recordedAt)) delete recordedAt[k];
  recordedSizes = [];
  repoRows = TEMPLATES.map((name, i) => ({
    id: `repo-${i + 1}`,
    classroom_id: TARGET_ID,
    template: `source-org/${name}`,
  }));
  jobRow = {
    id: 'job-1',
    classroom_id: TARGET_ID,
    source_classroom_id: SOURCE_ID,
    requested_by: 'owner-1',
    status: 'RUNNING',
    phase: 'templates',
    selections: { content: { duplicateTemplates: true } },
    progress: withIdMaps(buildInitialProgress({ templates: true }, { templates: 3 }), {
      repositories: { 'src-1': 'repo-1', 'src-2': 'repo-2', 'src-3': 'repo-3' },
    }),
    warnings: [],
    error: null,
  };
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const progress = () =>
  jobRow?.progress as {
    phases: Record<string, { status: string }>;
    id_maps?: { templates?: Record<string, string> };
    counts?: Record<string, number>;
  };

const EVERY_COPY = {
  'source-org/lab1': 'lab1',
  'source-org/lab2': 'lab2',
  'source-org/lab3': 'lab3',
};

describe('import-templates on a retry', () => {
  it('does not copy a template again when the worker died after copying it', async () => {
    // Dies reading the second source template: lab1 is copied, committed,
    // relinked and marked by then.
    killAt = { step: 'read-source', after: 1 };
    await runUntilKilled();
    expect(created).toEqual(['lab1']);

    await runToEnd();

    expect(created).toEqual(['lab1', 'lab2', 'lab3']);
    expect(repoRows.map(row => row.template)).toEqual([
      'target-org/lab1',
      'target-org/lab2',
      'target-org/lab3',
    ]);
    expect(progress().id_maps?.templates).toEqual(EVERY_COPY);
    expect(progress().counts?.duplicated_templates).toBe(3);
    expect(progress().phases.templates?.status).toBe('done');
  });

  it('has the copy on the job row before any row is repointed at it', async () => {
    // Dies at the first relink: lab1 is copied and committed, its rows not
    // yet repointed.
    killAt = { step: 'relink', after: 0 };
    await runUntilKilled();

    expect(recordedAt.relink).toEqual({ 'source-org/lab1': 'lab1' });
    expect(repoRows[0]?.template).toBe('source-org/lab1');

    await runToEnd();

    // The retry repoints lab1's rows at the recorded copy and copies the rest.
    expect(created).toEqual(['lab1', 'lab2', 'lab3']);
    expect(repoRows.map(row => row.template)).toEqual([
      'target-org/lab1',
      'target-org/lab2',
      'target-org/lab3',
    ]);
    expect(progress().id_maps?.templates).toEqual(EVERY_COPY);
    expect(progress().counts?.duplicated_templates).toBe(3);
  });

  it('copies once more a copy not yet recorded when the worker died', async () => {
    // The worker dies while lab1's files are being committed.
    killAt = { step: 'upload', after: 0 };
    await runUntilKilled();
    expect(created).toEqual(['lab1']);
    expect(progress().id_maps?.templates).toBeUndefined();

    await runToEnd();

    expect(created).toEqual(['lab1', 'lab1-cs10-26w', 'lab2', 'lab3']);
    expect(progress().id_maps?.templates).toEqual({
      ...EVERY_COPY,
      'source-org/lab1': 'lab1-cs10-26w',
    });
    expect(repoRows[0]?.template).toBe('target-org/lab1-cs10-26w');
  });

  it('keeps one key for a copy whose rows spell its source two ways', async () => {
    repos.add(key('source-org', 'Lab1'));
    repoRows = [
      { id: 'repo-1', classroom_id: TARGET_ID, template: 'source-org/Lab1' },
      { id: 'repo-2', classroom_id: TARGET_ID, template: 'source-org/lab1' },
      { id: 'repo-3', classroom_id: TARGET_ID, template: 'source-org/lab2' },
    ];
    // Dies at the second relink: repo-1 points at the copy, repo-2 not yet.
    killAt = { step: 'relink', after: 1 };
    await runUntilKilled();
    expect(progress().id_maps?.templates).toEqual({ 'source-org/Lab1': 'Lab1' });

    await runToEnd();

    expect(created).toEqual(['Lab1', 'lab2']);
    expect(repoRows.map(row => row.template)).toEqual([
      'target-org/Lab1',
      'target-org/Lab1',
      'target-org/lab2',
    ]);
    expect(progress().id_maps?.templates).toEqual({
      'source-org/Lab1': 'Lab1',
      'source-org/lab2': 'lab2',
    });
    expect(progress().counts?.duplicated_templates).toBe(2);
  });
});

describe('import-templates without a retry', () => {
  it('records each copy as it is made, and every copy at the end', async () => {
    const summary = await runToEnd();

    expect(summary).toEqual({ duplicated: 3, relinked: 3 });
    expect(created).toEqual(['lab1', 'lab2', 'lab3']);
    // The pairs reach the row one copy at a time, not all at the end.
    expect([...new Set(recordedSizes)]).toEqual([1, 2, 3]);
    expect(progress().id_maps?.templates).toEqual(EVERY_COPY);
    expect(progress().counts?.duplicated_templates).toBe(3);
    expect(progress().phases.templates?.status).toBe('done');
    expect(repoRows.map(row => row.template)).toEqual([
      'target-org/lab1',
      'target-org/lab2',
      'target-org/lab3',
    ]);
  });

  it('counts a copy whose relink failed, and says its rows kept the original', async () => {
    // lab2 is copied and recorded; repointing its row fails.
    failAt = { step: 'relink', call: 2 };

    await runToEnd();

    expect(created).toEqual(['lab1', 'lab2', 'lab3']);
    expect(repoRows[1]?.template).toBe('source-org/lab2');
    expect(progress().id_maps?.templates).toEqual(EVERY_COPY);
    expect(progress().counts?.duplicated_templates).toBe(3);
    expect(jobRow?.warnings).toEqual([
      "template source-org/lab2: copied as lab2, but this class's repositories still use " +
        'the original template; choose target-org/lab2 as their template to use the copy',
    ]);
  });

  it('does nothing when run again after the phase finished', async () => {
    await runToEnd();
    const before = { progress: structuredClone(progress()), rows: structuredClone(repoRows) };
    for (const k of Object.keys(calls)) delete calls[k];

    const summary = await runToEnd();

    expect(summary).toEqual({ duplicated: 0, relinked: 0 });
    expect(created).toEqual(['lab1', 'lab2', 'lab3']);
    expect(calls).toEqual({});
    expect(repoRows).toEqual(before.rows);
    expect(progress().id_maps).toEqual(before.progress.id_maps);
    expect(progress().counts).toEqual(before.progress.counts);
  });
});
