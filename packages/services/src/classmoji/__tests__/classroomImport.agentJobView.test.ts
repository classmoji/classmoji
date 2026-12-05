import { describe, expect, it, vi } from 'vitest';

/**
 * `toAgentJobView`, an import job as an agent polling it reads it: built
 * field by field, an allow-list down to each phase and count, so the ids the
 * run keeps for itself (`progress.id_maps`, `start_page_source_id`), its own
 * markers (`modules_ordered`), the request (`selections`, `requested_by`,
 * `source_classroom_id`) and anything `progress` gains later never reach it.
 * Warnings as the web shows them, bounded; a stalled job reads FAILED, by the
 * web's rule.
 */

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));

const {
  AGENT_JOB_WARNING_MAX_CHARS,
  AGENT_JOB_WARNINGS_MAX,
  STALLED_AFTER_MS,
  toAgentJobView,
  viewOfJob,
} = await import('../classroomImport.service.ts');

const SOURCE_ID = 'source-page-11111111';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'job-1',
  status: 'RUNNING',
  phase: 'content',
  progress: {
    phases: {
      config: { status: 'done', summary: 'settings, 2 grade mappings', source_id: SOURCE_ID },
      repositories: { status: 'done', done: 2, total: 2, id_list: [SOURCE_ID] },
      forms: { status: 'skipped', done: 0, total: 0 },
      templates: { status: 'skipped', done: 0, total: 0 },
      pages: { status: 'running', done: 1, total: 4, note: 'Waiting on Github (rate limit)' },
      slides: { status: 'pending', done: 0, total: 3 },
      modules: { status: 'pending' },
      links: { status: 'pending' },
    },
    parts: ['2 repositories'],
    counts: { repositories: 2, settings: true, secret_ids: SOURCE_ID },
    id_maps: { pages: { [SOURCE_ID]: 'target-page' }, repositories: { r1: 'r2' } },
    start_page_source_id: SOURCE_ID,
    modules_ordered: true,
    // A key added to `progress` after this view was written.
    future_source_ids: [SOURCE_ID],
  },
  warnings: ['pages: one page skipped'],
  error: null,
  updated_at: new Date(),
  // The row's other columns, as a caller holding the whole row passes them.
  selections: { repositories: [{ id: SOURCE_ID }] },
  requested_by: 'user-source-owner',
  source_classroom_id: 'classroom-source',
  classroom_id: 'classroom-new',
  ...over,
});

describe('toAgentJobView: the allow-list', () => {
  it('has exactly its own fields, and none of the row or progress it was not given', () => {
    const view = toAgentJobView(row());

    expect(Object.keys(view).sort()).toEqual(
      [
        'id',
        'status',
        'phase',
        'retryable',
        'summary',
        'phases',
        'parts',
        'counts',
        'warnings',
        'error',
        'updated_at',
      ].sort()
    );
    const wire = JSON.stringify(view);
    for (const absent of [
      SOURCE_ID,
      'id_maps',
      'start_page_source_id',
      'modules_ordered',
      'future_source_ids',
      'selections',
      'requested_by',
      'user-source-owner',
      'source_classroom_id',
      'classroom-source',
      'classroom-new',
      'secret_ids',
      'target-page',
    ]) {
      expect(wire).not.toContain(absent);
    }
  });

  it('reads each phase field by field, in order, leaving out the skipped ones', () => {
    expect(toAgentJobView(row()).phases).toEqual([
      {
        key: 'config',
        label: 'Settings, scales & calendar',
        state: 'done',
        summary: 'settings, 2 grade mappings',
      },
      { key: 'repositories', label: 'Repositories', state: 'done', done: 2, total: 2 },
      {
        key: 'pages',
        label: 'Pages',
        state: 'running',
        done: 1,
        total: 4,
        note: 'Waiting on Github (rate limit)',
      },
      { key: 'slides', label: 'Slide decks', state: 'pending', done: 0, total: 3 },
      { key: 'modules', label: 'Modules', state: 'pending' },
      { key: 'links', label: 'Linked materials', state: 'pending' },
    ]);
  });

  it('keeps only the named counts, and the parts as strings', () => {
    const view = toAgentJobView(row());
    expect(view.counts).toEqual({ repositories: 2, settings: true });
    expect(view.parts).toEqual(['2 repositories']);
  });

  it('reads a row with no usable progress or warnings as empty, without throwing', () => {
    const view = toAgentJobView(row({ progress: null, warnings: { not: 'a list' } }));
    expect(view).toMatchObject({ phases: [], parts: [], counts: {}, warnings: [] });
    expect(toAgentJobView(row({ progress: { phases: 'x' }, warnings: [1, 'w'] }))).toMatchObject({
      phases: [],
      warnings: ['w'],
    });
  });
});

describe('toAgentJobView: warnings, bounded', () => {
  it('returns them as the web holds them when within the bounds, with no total', () => {
    const view = toAgentJobView(row({ warnings: ['a', 'b'] }));
    expect(view.warnings).toEqual(['a', 'b']);
    expect(view).not.toHaveProperty('warnings_total');
  });

  it(`keeps the first ${AGENT_JOB_WARNINGS_MAX}, each cut to ${AGENT_JOB_WARNING_MAX_CHARS} characters, and says how many there were`, () => {
    const many = Array.from({ length: 60 }, (_, i) => `${i}:${'x'.repeat(400)}`);
    const view = toAgentJobView(row({ warnings: many }));

    expect(view.warnings).toHaveLength(AGENT_JOB_WARNINGS_MAX);
    expect(view.warnings[0]).toBe(many[0].slice(0, AGENT_JOB_WARNING_MAX_CHARS));
    expect(view.warnings.every(w => w.length === AGENT_JOB_WARNING_MAX_CHARS)).toBe(true);
    expect(view.warnings_total).toBe(60);
  });

  it('says the total when only a warning was cut', () => {
    const view = toAgentJobView(row({ warnings: ['y'.repeat(301)] }));
    expect(view.warnings).toEqual(['y'.repeat(300)]);
    expect(view.warnings_total).toBe(1);
  });
});

describe('toAgentJobView: status, retry and the line', () => {
  it('a stalled job reads FAILED and retryable, by the web view’s rule', () => {
    const stalled = row({ updated_at: new Date(Date.now() - STALLED_AFTER_MS - 60_000) });
    const view = toAgentJobView(stalled);
    const web = viewOfJob(stalled);

    expect(web.status).toBe('FAILED');
    expect(view).toMatchObject({ status: 'FAILED', retryable: true, error: web.error });
    expect(view.summary).toBe(web.error);
  });

  it('a live job is not retryable, and says how far along it is', () => {
    const view = toAgentJobView(row());
    expect(view).toMatchObject({ status: 'RUNNING', retryable: false });
    expect(view.summary).toMatch(/^\d+% done\.$/);
  });

  it('a completed job says what was imported', () => {
    expect(toAgentJobView(row({ status: 'COMPLETED' }))).toMatchObject({
      retryable: false,
      summary: 'Imported 2 repositories.',
    });
  });

  it('a failed job is retryable and says why it stopped', () => {
    expect(toAgentJobView(row({ status: 'FAILED', error: 'boom' }))).toMatchObject({
      status: 'FAILED',
      retryable: true,
      summary: 'boom',
      error: 'boom',
    });
  });
});
