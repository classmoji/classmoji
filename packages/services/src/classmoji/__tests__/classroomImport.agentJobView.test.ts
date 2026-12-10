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
  AGENT_JOB_LABEL_MAX_CHARS,
  AGENT_JOB_PARTS_MAX,
  AGENT_JOB_TEXT_MAX_CHARS,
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
      media: { status: 'pending', done: 0, total: 5, source_ids: [SOURCE_ID] },
      modules: { status: 'pending' },
      links: { status: 'pending' },
    },
    parts: ['2 repositories'],
    counts: { repositories: 2, settings: true, media_files: 4, secret_ids: SOURCE_ID },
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
      { key: 'media', label: 'Media files', state: 'pending', done: 0, total: 5 },
      { key: 'modules', label: 'Modules', state: 'pending' },
      { key: 'links', label: 'Linked materials', state: 'pending' },
    ]);
  });

  it('keeps only the named counts, and the parts as strings', () => {
    const view = toAgentJobView(row());
    expect(view.counts).toEqual({ repositories: 2, settings: true, media_files: 4 });
    expect(view.parts).toEqual(['2 repositories']);
  });

  it("gives the lexicon's count, never its term id map (both named lexicon_terms)", () => {
    const SOURCE_TERM = '11111111-1111-4111-8111-111111111111';
    const TARGET_TERM = '22222222-2222-4222-8222-222222222222';
    const base = row();
    const view = toAgentJobView(
      row({
        progress: {
          ...base.progress,
          phases: { ...base.progress.phases, lexicon: { status: 'done', summary: '2 terms' } },
          counts: { lexicon_terms: 2 },
          id_maps: { lexicon_terms: { [SOURCE_TERM]: TARGET_TERM } },
        },
      })
    );
    expect(view.counts).toEqual({ lexicon_terms: 2 });
    expect(view.phases).toContainEqual({
      key: 'lexicon',
      label: 'Lexicon',
      state: 'done',
      summary: '2 terms',
    });
    const wire = JSON.stringify(view);
    expect(wire).not.toContain(SOURCE_TERM);
    expect(wire).not.toContain(TARGET_TERM);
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

describe('toAgentJobView: every string bounded and clean', () => {
  const LONG = 'x'.repeat(5000);

  it(`cuts the error and the line to ${AGENT_JOB_TEXT_MAX_CHARS} characters, without control characters`, () => {
    const view = toAgentJobView(
      row({ status: 'FAILED', error: `Prisma failed:\n\tquery\u0000${LONG}` })
    );
    expect(view.error).toHaveLength(AGENT_JOB_TEXT_MAX_CHARS);
    expect(view.error?.startsWith('Prisma failed: query x')).toBe(true);
    expect(view.summary).toBe(view.error);
    expect(JSON.stringify(view)).not.toMatch(/\\[ntu]/);
  });

  it(`cuts each phase's summary and note to ${AGENT_JOB_TEXT_MAX_CHARS}, and each part to ${AGENT_JOB_LABEL_MAX_CHARS}`, () => {
    const view = toAgentJobView(
      row({
        status: 'COMPLETED',
        progress: {
          phases: {
            config: { status: 'done', summary: `a\r\n${LONG}` },
            pages: { status: 'done', done: 1, total: 1, note: `b\u2028${LONG}` },
          },
          parts: [`c\n${LONG}`],
        },
      })
    );
    const [config, pages] = view.phases;
    expect(config.summary).toHaveLength(AGENT_JOB_TEXT_MAX_CHARS);
    expect(config.summary?.startsWith('a x')).toBe(true);
    expect(pages.note).toHaveLength(AGENT_JOB_TEXT_MAX_CHARS);
    expect(pages.note?.startsWith('b x')).toBe(true);
    expect(view.parts).toEqual([`c ${'x'.repeat(AGENT_JOB_LABEL_MAX_CHARS - 2)}`]);
    // Built from the cut parts, and itself never past the text bound.
    expect(view.summary).toBe(`Imported ${view.parts[0]}.`);
    expect(view.summary.length).toBeLessThanOrEqual(AGENT_JOB_TEXT_MAX_CHARS);
    for (const phase of view.phases) {
      expect(phase.label.length).toBeLessThanOrEqual(AGENT_JOB_LABEL_MAX_CHARS);
    }
  });

  it(`cuts the line itself to ${AGENT_JOB_TEXT_MAX_CHARS} when its parts add up past it`, () => {
    const view = toAgentJobView(
      row({ status: 'COMPLETED', progress: { phases: {}, parts: Array(5).fill(LONG) } })
    );
    expect(view.summary).toHaveLength(AGENT_JOB_TEXT_MAX_CHARS);
  });

  it('cuts the phase column, and strips control characters from warnings', () => {
    const view = toAgentJobView(row({ phase: `content\n${LONG}`, warnings: ['one\ntwo'] }));
    expect(view.phase).toHaveLength(AGENT_JOB_LABEL_MAX_CHARS);
    expect(view.warnings).toEqual(['one two']);
  });

  it('reads the percent from the phases it kept: never NaN, and a dropped phase is not counted', () => {
    const percentOf = (phases: Record<string, unknown>) =>
      toAgentJobView(row({ progress: { phases } })).summary;

    // A phase whose numbers are not numbers keeps its state, and no NaN.
    expect(percentOf({ pages: { status: 'running', done: 'one', total: Number.NaN } })).toBe(
      '0% done.'
    );
    // A phase in no state the view knows is dropped, not counted as unfinished.
    expect(percentOf({ config: { status: 'done' }, repositories: { status: 'bogus' } })).toBe(
      '100% done.'
    );
    expect(
      toAgentJobView(row({ progress: { phases: { repositories: { status: 'bogus' } } } })).phases
    ).toEqual([]);
  });

  it('keeps only finite counts', () => {
    const view = toAgentJobView(
      row({ progress: { phases: {}, counts: { pages: Number.POSITIVE_INFINITY, forms: 2 } } })
    );
    expect(view.counts).toEqual({ forms: 2 });
  });
});

describe('toAgentJobView: cut by code point, invisible characters removed', () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('never splits a surrogate pair where it cuts', () => {
    const view = toAgentJobView(
      row({
        status: 'FAILED',
        error: `a${'😀'.repeat(600)}`,
        warnings: [`b${'😀'.repeat(400)}`],
        progress: { phases: {}, parts: [`c${'😀'.repeat(300)}`] },
      })
    );
    expect(Array.from(view.error ?? '')).toHaveLength(AGENT_JOB_TEXT_MAX_CHARS);
    expect(Array.from(view.warnings[0])).toHaveLength(AGENT_JOB_WARNING_MAX_CHARS);
    expect(Array.from(view.parts[0])).toHaveLength(AGENT_JOB_LABEL_MAX_CHARS);
    for (const text of [view.error ?? '', view.warnings[0], view.parts[0], view.summary]) {
      expect(text).not.toMatch(LONE_SURROGATE);
    }
    expect(view.warnings_total).toBe(1);
  });

  it('removes bidi controls, zero-width characters and the byte order mark', () => {
    const view = toAgentJobView(
      row({
        status: 'FAILED',
        error: '\ufeffabc\u202edef\u2066g\u2069\u200bh\u200ci\u200dj',
        warnings: ['x\u202ay\u202cz'],
      })
    );
    expect(view.error).toBe('abcdefghij');
    expect(view.warnings).toEqual(['xyz']);
  });

  it('never reads a percent below 0', () => {
    const view = toAgentJobView(
      row({ progress: { phases: { pages: { status: 'running', done: -5, total: 4 } } } })
    );
    expect(view.summary).toBe('0% done.');
  });

  it(`keeps at most ${AGENT_JOB_PARTS_MAX} parts`, () => {
    const view = toAgentJobView(
      row({
        status: 'COMPLETED',
        progress: { phases: {}, parts: Array.from({ length: 30 }, (_, i) => `${i} pages`) },
      })
    );
    expect(view.parts).toHaveLength(AGENT_JOB_PARTS_MAX);
    expect(view.parts[0]).toBe('0 pages');
  });
});

describe('toAgentJobView: every invisible character group is removed', () => {
  const errorOf = (text: string) => toAgentJobView(row({ status: 'FAILED', error: text })).error;

  it.each([
    ['directional marks', '\u200e\u200f'],
    ['the Arabic letter mark', '\u061c'],
    ['the word joiner and invisible operators', '\u2060\u2061\u2062\u2063\u2064'],
    ['the soft hyphen', '\u00ad'],
    ['the Mongolian vowel separator', '\u180e'],
    ['variation selectors', '\ufe00\ufe0f'],
    ['tag characters (astral)', '\u{e0000}\u{e0041}\u{e007f}'],
  ])('%s', (_group, hidden) => {
    expect(errorOf(`ab${hidden}cd`)).toBe('abcd');
  });

  it('removes tag characters whole, then cuts by code point', () => {
    const tags = '\u{e0041}'.repeat(10);
    const view = toAgentJobView(
      row({ status: 'FAILED', error: `${tags}${'😀'.repeat(600)}${tags}` })
    );
    expect(view.error).toBe('😀'.repeat(AGENT_JOB_TEXT_MAX_CHARS));
  });
});

describe("toAgentJobView: the media library's warnings", () => {
  it('are kept within the same bounds as every warning', () => {
    const library = Array.from(
      { length: 60 },
      (_, i) => `media library: ${i} files could not be copied: ${'x'.repeat(400)}`
    );
    const view = toAgentJobView(row({ warnings: ['pages: one page skipped', ...library] }));
    expect(view.warnings).toHaveLength(AGENT_JOB_WARNINGS_MAX);
    expect(view.warnings[1].startsWith('media library: 0 files')).toBe(true);
    expect(view.warnings.every(w => Array.from(w).length <= AGENT_JOB_WARNING_MAX_CHARS)).toBe(
      true
    );
    expect(view.warnings_total).toBe(61);
  });
});
