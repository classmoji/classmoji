/**
 * importProgress pure helpers: buildInitialProgress, applyPhaseUpdate,
 * applyPhaseUpdates, withSummaryParts, overallPercent.
 *
 * The module has no imports at all (that is a load-bearing property — it ships
 * into the browser bundle), so nothing needs stubbing here.
 */

import { describe, it, expect } from 'vitest';
import { projectTemplateNote } from '@classmoji/utils';
import {
  buildInitialProgress,
  applyPhaseUpdate,
  applyPhaseUpdates,
  withSummaryParts,
  withIdMaps,
  importFinishedAuditData,
  API_KEYS_STRIPPED_NOTE,
  FREE_PLAN_COPY_NOTE,
  FREE_PLAN_COPY_NOTE_BEFORE_FORMS,
  FORM_SCOPE_WIDENED_NOTE,
  LEXICON_LEFT_NOTE,
  isImportNote,
  isMediaLibraryWarning,
  quizzesLeftBehindNote,
  withImportNote,
  withMediaLibraryWarnings,
  importedSourceIds,
  buildSummaryParts,
  overallPercent,
  IMPORT_PHASE_ORDER,
  IMPORT_PHASE_LABELS,
  COUNTED_PHASE_KEYS,
  SUMMARY_PHASE_KEYS,
  CONTENT_PHASE_KEYS,
  type ImportProgress,
} from '../importProgress.ts';

const allSelected = {
  config: true,
  repositories: true,
  templates: true,
  pages: true,
  slides: true,
  modules: true,
};

describe('quizzesLeftBehindNote', () => {
  it('says how many quizzes stay, and for each cause what brings them', () => {
    // Something copies quizzes: those placed in modules stay without the modules.
    expect(
      quizzesLeftBehindNote({ total: 14, ofRepositoriesWithout: 10, placed: 2, inNoModule: 0 })
    ).toBe(
      "Quizzes not copied: 12 of the source's 14: 10 on repositories picked without their " +
        'quizzes (include their quizzes); 2 placed in modules (copy the modules).'
    );
    // Nothing copies quizzes: every one outside the picked repositories comes
    // with the modules, placed or not.
    expect(
      quizzesLeftBehindNote({ total: 14, ofRepositoriesWithout: 10, placed: 2, inNoModule: 1 })
    ).toBe(
      "Quizzes not copied: 13 of the source's 14: 10 on repositories picked without their " +
        'quizzes (include their quizzes); 3 outside the picked repositories (copy the modules).'
    );
  });

  it("while the source's switch is copied off, says the other causes need it left out too", () => {
    const base = { total: 6, ofRepositoriesWithout: 3, placed: 0, inNoModule: 0 };
    expect(quizzesLeftBehindNote({ ...base, switchedOff: 3, sourceSwitchOff: true })).toBe(
      "Quizzes not copied: 6 of the source's 6: 3 kept off by the source's quizzes switch " +
        '(leave out its feature and appearance settings); 3 on repositories picked without ' +
        'their quizzes (also include their quizzes).'
    );
    // Nothing the rest would copy: the switch is still named, with no count.
    expect(
      quizzesLeftBehindNote({ ...base, placed: 1, inNoModule: 2, sourceSwitchOff: true })
    ).toBe(
      "Quizzes not copied: 6 of the source's 6: quizzes are off in the source (leave out its " +
        'feature and appearance settings); 3 on repositories picked without their quizzes ' +
        '(also include their quizzes); 3 outside the picked repositories (also copy the modules).'
    );
  });

  it("names the reason the rest of the selection's quizzes were kept out, in words true on the web and the MCP", () => {
    const base = { total: 6, ofRepositoriesWithout: 0, placed: 1, inNoModule: 0 };
    expect(quizzesLeftBehindNote({ ...base, switchedOff: 5, sourceSwitchOff: true })).toBe(
      "Quizzes not copied: 6 of the source's 6: 5 kept off by the source's quizzes switch " +
        '(leave out its feature and appearance settings); 1 placed in modules (also copy the ' +
        'modules).'
    );
    expect(quizzesLeftBehindNote({ ...base, classSwitchedOff: 5 })).toBe(
      "Quizzes not copied: 6 of the source's 6: 5 because this class has quizzes switched off; " +
        '1 placed in modules (copy the modules).'
    );
    expect(quizzesLeftBehindNote({ ...base, notCopied: 5 })).toBe(
      "Quizzes not copied: 6 of the source's 6: 5 that could not be copied; 1 placed in modules " +
        '(copy the modules).'
    );
  });

  it('names only the causes that leave a quiz', () => {
    expect(
      quizzesLeftBehindNote({ total: 3, ofRepositoriesWithout: 0, placed: 2, inNoModule: 0 })
    ).toBe("Quizzes not copied: 2 of the source's 3: 2 placed in modules (copy the modules).");
  });

  it('is none when nothing is left, or the import copies no quizzes', () => {
    expect(
      quizzesLeftBehindNote({ total: 3, ofRepositoriesWithout: 0, placed: 0, inNoModule: 0 })
    ).toBeNull();
    expect(quizzesLeftBehindNote(null)).toBeNull();
  });

  it("stays under the job view's 300-character cut in every reachable combination", () => {
    // In no module is left only when nothing copies quizzes, and a kept-out
    // reason only when something does: never the two together.
    const most = 9_999_999;
    const reachable = [
      { ofRepositoriesWithout: most, placed: most, inNoModule: most },
      { ofRepositoriesWithout: most, placed: most, inNoModule: 0, switchedOff: most },
      { ofRepositoriesWithout: most, placed: most, inNoModule: 0, classSwitchedOff: most },
      { ofRepositoriesWithout: most, placed: most, inNoModule: 0, notCopied: most },
    ];
    for (const causes of reachable) {
      const note = quizzesLeftBehindNote({ total: most, ...causes });
      expect(note?.length).toBeGreaterThan(150);
      expect(note?.length).toBeLessThanOrEqual(300);
    }
  });
});

describe('buildInitialProgress', () => {
  it('marks selected phases pending and unselected phases skipped', () => {
    const progress = buildInitialProgress({ config: true, pages: true });

    expect(progress.phases.config.status).toBe('pending');
    expect(progress.phases.pages.status).toBe('pending');
    expect(progress.phases.repositories.status).toBe('skipped');
    expect(progress.phases.templates.status).toBe('skipped');
    expect(progress.phases.slides.status).toBe('skipped');
    expect(progress.phases.modules.status).toBe('skipped');
  });

  it('skips everything when no selections are passed at all', () => {
    const progress = buildInitialProgress();
    for (const key of IMPORT_PHASE_ORDER) {
      expect(progress.phases[key]?.status).toBe('skipped');
    }
  });

  it('seeds counted phases with the totals the caller could count cheaply', () => {
    const progress = buildInitialProgress(allSelected, {
      repositories: 3,
      templates: 2,
      pages: 12,
      slides: 5,
    });

    expect(progress.phases.repositories).toEqual({ status: 'pending', done: 0, total: 3 });
    expect(progress.phases.pages).toEqual({ status: 'pending', done: 0, total: 12 });
    expect(progress.phases.slides).toEqual({ status: 'pending', done: 0, total: 5 });
    expect(progress.phases.templates).toEqual({ status: 'pending', done: 0, total: 2 });
  });

  it('defaults an uncounted total to 0 so the writer can fill it in later', () => {
    const progress = buildInitialProgress({ pages: true });
    expect(progress.phases.pages).toEqual({ status: 'pending', done: 0, total: 0 });
  });

  it('never carries a total on a skipped phase', () => {
    const progress = buildInitialProgress({ pages: false }, { pages: 40 });
    expect(progress.phases.pages).toEqual({ status: 'skipped', done: 0, total: 0 });
  });

  it('coerces a negative or fractional total to a sane whole number', () => {
    const progress = buildInitialProgress(allSelected, { pages: -4, slides: 2.7 });
    expect(progress.phases.pages.total).toBe(0);
    expect(progress.phases.slides.total).toBe(2);
  });
});

describe('a job created before forms were copied (no `forms` phase)', () => {
  // Rows written before this phase existed have no `phases.forms`; every
  // reader must take it as skipped rather than throw on it.
  const legacy = (): ImportProgress => {
    const progress = buildInitialProgress({ config: true, pages: true });
    const { forms: _forms, ...phases } = progress.phases;
    return { ...progress, phases } as ImportProgress;
  };

  it('overallPercent reads the missing phase as skipped', () => {
    const done = applyPhaseUpdates(legacy(), [
      { phase: 'config', status: 'done' },
      { phase: 'pages', status: 'done', done: 2, total: 2 },
    ]);
    expect(done.phases.forms).toBeUndefined();
    expect(overallPercent(done)).toBe(100);
    expect(overallPercent(legacy())).toBe(0);
  });

  it('a patch to the missing phase starts from a skipped one', () => {
    const patched = applyPhaseUpdate(legacy(), {
      phase: 'forms',
      status: 'done',
      done: 1,
      total: 1,
    });
    expect(patched.phases.forms).toEqual({ status: 'done', done: 1, total: 1 });
  });
});

describe('the forms phase', () => {
  it('is a counted phase, after the repositories, labelled Forms', () => {
    expect(COUNTED_PHASE_KEYS).toContain('forms');
    expect(IMPORT_PHASE_ORDER.indexOf('forms')).toBe(
      IMPORT_PHASE_ORDER.indexOf('repositories') + 1
    );
    expect(IMPORT_PHASE_LABELS.forms).toBe('Forms');
  });

  it('starts skipped unless selected, and carries its total when it is', () => {
    expect(buildInitialProgress({ config: true }).phases.forms).toEqual({
      status: 'skipped',
      done: 0,
      total: 0,
    });
    expect(buildInitialProgress({ forms: true }, { forms: 3 }).phases.forms).toEqual({
      status: 'pending',
      done: 0,
      total: 3,
    });
  });

  it('carries the forms id map through a merge', () => {
    const progress = withIdMaps(buildInitialProgress(), { forms: { a: 'b' } });
    expect(withIdMaps(progress, { pages: { p: 'q' } }).id_maps?.forms).toEqual({ a: 'b' });
    expect(importedSourceIds(progress, 'forms')).toEqual(new Set(['a']));
  });
});

describe('the links phase', () => {
  it('is a summary phase, the last one, labelled Linked materials', () => {
    expect(SUMMARY_PHASE_KEYS).toContain('links');
    expect(IMPORT_PHASE_ORDER[IMPORT_PHASE_ORDER.length - 1]).toBe('links');
    expect(IMPORT_PHASE_LABELS.links).toBe('Linked materials');
  });

  it('starts skipped unless selected', () => {
    expect(buildInitialProgress({ pages: true }).phases.links).toEqual({ status: 'skipped' });
    expect(buildInitialProgress({ pages: true, links: true }).phases.links).toEqual({
      status: 'pending',
    });
  });

  it('carries the calendar events id map through a merge', () => {
    const progress = withIdMaps(buildInitialProgress(), { calendar_events: { e: 'f' } });
    expect(withIdMaps(progress, { pages: { p: 'q' } }).id_maps?.calendar_events).toEqual({
      e: 'f',
    });
  });

  it('counts its links in the finished row, and names itself as the phase a failure stopped in', () => {
    const row = importFinishedAuditData({
      status: 'FAILED',
      phase: 'links',
      source_classroom_id: 'src',
      progress: { counts: { content_links: 4, calendar_links: 2 } },
      warnings: [],
    });
    expect(row).toMatchObject({
      failed_phase: 'links',
      counts: { content_links: 4, calendar_links: 2 },
    });
  });

  it('leaves the links out of the success line', () => {
    expect(buildSummaryParts({ pages: 1, content_links: 3, calendar_links: 2 })).toEqual([
      '1 page',
    ]);
  });
});

describe('the media phase', () => {
  it('is a counted phase, right after the slide decks, labelled Media files', () => {
    expect(COUNTED_PHASE_KEYS).toContain('media');
    expect(IMPORT_PHASE_ORDER.indexOf('media')).toBe(IMPORT_PHASE_ORDER.indexOf('slides') + 1);
    expect(IMPORT_PHASE_LABELS.media).toBe('Media files');
    // Not one of the content chips: the content phase never marks it done.
    expect(CONTENT_PHASE_KEYS).not.toContain('media');
  });

  it('starts skipped unless selected, and carries the library size when it is', () => {
    expect(buildInitialProgress({ pages: true }, { media: 9 }).phases.media).toEqual({
      status: 'skipped',
      done: 0,
      total: 0,
    });
    expect(buildInitialProgress({ pages: true, media: true }, { media: 9 }).phases.media).toEqual({
      status: 'pending',
      done: 0,
      total: 9,
    });
  });

  it('counts the media files in the finished row, and names itself as the phase a failure stopped in', () => {
    const row = importFinishedAuditData({
      status: 'FAILED',
      phase: 'media',
      source_classroom_id: 'src',
      progress: { counts: { pages: 2, media_files: 7 } },
      warnings: [],
    });
    expect(row).toMatchObject({ failed_phase: 'media', counts: { pages: 2, media_files: 7 } });
  });

  it('a finished row with no media counts zero media files', () => {
    const row = importFinishedAuditData({
      status: 'COMPLETED',
      phase: null,
      source_classroom_id: 'src',
      progress: { counts: { pages: 2 } },
      warnings: [],
    });
    expect(row).toMatchObject({ counts: { media_files: 0 } });
  });

  it('names the media files in the success line, after the decks', () => {
    expect(buildSummaryParts({ pages: 2, slides: 1, media_files: 1, modules: 3 })).toEqual([
      '2 pages',
      '1 slide deck',
      '1 media file',
      '3 modules',
    ]);
    expect(buildSummaryParts({ media_files: 12 })).toEqual(['12 media files']);
    expect(buildSummaryParts({ media_files: 0 })).toEqual([]);
  });

  it('counts toward the overall bar while it runs, and a job without it reads it as skipped', () => {
    const seeded = buildInitialProgress({ pages: true, media: true }, { pages: 1, media: 4 });
    const halfway = applyPhaseUpdates(seeded, [
      { phase: 'pages', status: 'done', done: 1, total: 1 },
      { phase: 'media', status: 'running', done: 2, total: 4 },
    ]);
    expect(overallPercent(halfway)).toBe(75);

    const { media: _media, ...phases } = seeded.phases;
    const legacy = { ...seeded, phases } as ImportProgress;
    expect(
      overallPercent(applyPhaseUpdate(legacy, { phase: 'pages', status: 'done', done: 1 }))
    ).toBe(100);
  });
});

describe('the media phase warnings', () => {
  const earlier = ['config: a', 'media library: 3 files (…) not copied: full', 'modules: b'];

  it("are told apart from the content phase's media warnings", () => {
    expect(isMediaLibraryWarning('media library: x')).toBe(true);
    expect(isMediaLibraryWarning('media: Skipped video "a.mp4": full')).toBe(false);
    expect(isMediaLibraryWarning(42)).toBe(false);
  });

  it("replace an earlier run's, in its place, never add to them", () => {
    expect(withMediaLibraryWarnings(earlier, ['2 files (…) not copied: full'])).toEqual([
      'config: a',
      'media library: 2 files (…) not copied: full',
      'modules: b',
    ]);
    // Three runs in a row hold one run's.
    let warnings = earlier;
    for (let run = 0; run < 3; run += 1) {
      warnings = withMediaLibraryWarnings(warnings, ['x not copied: full', 'y not copied: gone']);
    }
    expect(warnings.filter(isMediaLibraryWarning)).toEqual([
      'media library: x not copied: full',
      'media library: y not copied: gone',
    ]);
    expect(warnings).toHaveLength(4);
  });

  it('go last when there were none, a clean run clears them, and the cap holds', () => {
    expect(withMediaLibraryWarnings(['config: a'], ['x not copied: full'])).toEqual([
      'config: a',
      'media library: x not copied: full',
    ]);
    expect(withMediaLibraryWarnings(earlier, [])).toEqual(['config: a', 'modules: b']);
    // Room for two of three: the first library line lands, the second is cut.
    expect(withMediaLibraryWarnings(['a', 'b'], ['x', 'y'], 3)).toEqual([
      'a',
      'b',
      'media library: x',
    ]);
  });

  it('a full list still takes the first library line, in its last slot', () => {
    const full = Array.from({ length: 50 }, (_, i) => `content: w${i}`);
    const next = withMediaLibraryWarnings(full, ['x not copied: full', 'y not copied: gone'], 50);
    expect(next).toHaveLength(50);
    expect(next.slice(0, 49)).toEqual(full.slice(0, 49));
    expect(next[49]).toBe('media library: x not copied: full');
    // And again on the next run: replaced, never dropped, never doubled.
    const again = withMediaLibraryWarnings(next, ['z not copied: full'], 50);
    expect(again.filter(isMediaLibraryWarning)).toEqual(['media library: z not copied: full']);
    expect(again).toHaveLength(50);
  });

  it('a full list whose earlier library line sits in the middle keeps it there', () => {
    const full = [
      ...Array.from({ length: 10 }, (_, i) => `a${i}`),
      'media library: old',
      ...Array.from({ length: 39 }, (_, i) => `b${i}`),
    ];
    const next = withMediaLibraryWarnings(full, ['new'], 50);
    expect(next).toHaveLength(50);
    expect(next[10]).toBe('media library: new');
    expect(next.filter(isMediaLibraryWarning)).toHaveLength(1);
  });
});

describe('a job created before links were copied (no `links` phase)', () => {
  const legacy = (): ImportProgress => {
    const progress = buildInitialProgress({ config: true, pages: true });
    const { links: _links, ...phases } = progress.phases;
    return { ...progress, phases } as ImportProgress;
  };

  it('overallPercent reads the missing phase as skipped', () => {
    const done = applyPhaseUpdates(legacy(), [
      { phase: 'config', status: 'done' },
      { phase: 'pages', status: 'done', done: 2, total: 2 },
    ]);
    expect(done.phases.links).toBeUndefined();
    expect(overallPercent(done)).toBe(100);
  });

  it('a patch to the missing phase starts from a skipped one', () => {
    expect(applyPhaseUpdate(legacy(), { phase: 'links', note: 'x' }).phases.links).toEqual({
      status: 'skipped',
      note: 'x',
    });
  });

  it('its finished row counts no links', () => {
    const row = importFinishedAuditData({
      status: 'COMPLETED',
      phase: null,
      source_classroom_id: 'src',
      progress: { counts: { pages: 2 } },
      warnings: [],
    });
    expect(row).toMatchObject({ counts: { content_links: 0, calendar_links: 0, pages: 2 } });
  });
});

describe('phase key constants', () => {
  it('labels every phase in the render order', () => {
    for (const key of IMPORT_PHASE_ORDER) {
      expect(IMPORT_PHASE_LABELS[key]).toBeTruthy();
    }
  });

  it('partitions the phases into exactly counted + summary', () => {
    expect([...COUNTED_PHASE_KEYS, ...SUMMARY_PHASE_KEYS].sort()).toEqual(
      [...IMPORT_PHASE_ORDER].sort()
    );
  });

  it('expands the coarse content phase into its two counted phases', () => {
    // The ImportJob.phase column says `content`; progress tracks pages and
    // slides separately. Guard the mapping so the two cannot drift.
    expect(CONTENT_PHASE_KEYS).toEqual(['pages', 'slides']);
    for (const key of CONTENT_PHASE_KEYS) {
      expect(COUNTED_PHASE_KEYS).toContain(key);
    }
  });
});

describe('applyPhaseUpdate', () => {
  it('does not mutate the input progress object', () => {
    const before = buildInitialProgress(allSelected, { pages: 4 });
    const snapshot = JSON.parse(JSON.stringify(before)) as ImportProgress;

    const after = applyPhaseUpdate(before, { phase: 'pages', status: 'running', done: 2 });

    expect(before).toEqual(snapshot);
    expect(after).not.toBe(before);
    expect(after.phases).not.toBe(before.phases);
    expect(after.phases.pages.done).toBe(2);
  });

  it('leaves the other phases untouched', () => {
    const before = buildInitialProgress(allSelected, { pages: 4, slides: 9 });
    const after = applyPhaseUpdate(before, { phase: 'pages', done: 1 });

    expect(after.phases.slides).toEqual(before.phases.slides);
    expect(after.phases.config).toEqual(before.phases.config);
  });

  it('patches only the fields supplied', () => {
    const start = buildInitialProgress(allSelected, { repositories: 5 });
    const running = applyPhaseUpdate(start, { phase: 'repositories', status: 'running' });
    const advanced = applyPhaseUpdate(running, { phase: 'repositories', done: 3 });

    expect(advanced.phases.repositories).toEqual({ status: 'running', done: 3, total: 5 });
  });

  it('raises total and done together in one patch', () => {
    const start = buildInitialProgress(allSelected);
    const after = applyPhaseUpdate(start, {
      phase: 'templates',
      status: 'running',
      done: 2,
      total: 7,
    });

    expect(after.phases.templates).toEqual({ status: 'running', done: 2, total: 7 });
  });

  it('clamps done to the known total so the bar never reads 13/12', () => {
    const start = buildInitialProgress(allSelected, { pages: 12 });
    const after = applyPhaseUpdate(start, { phase: 'pages', done: 13 });
    expect(after.phases.pages.done).toBe(12);
  });

  it('clamps a negative done to zero', () => {
    const start = buildInitialProgress(allSelected, { pages: 12 });
    const after = applyPhaseUpdate(start, { phase: 'pages', done: -3 });
    expect(after.phases.pages.done).toBe(0);
  });

  it('allows done to run ahead while the total is still unknown', () => {
    // total 0 means "not counted yet" — clamping to it would freeze the bar.
    const start = buildInitialProgress({ pages: true });
    const after = applyPhaseUpdate(start, { phase: 'pages', done: 4 });
    expect(after.phases.pages).toEqual({ status: 'pending', done: 4, total: 0 });
  });

  it('sets a summary on a summary phase', () => {
    const start = buildInitialProgress(allSelected);
    const after = applyPhaseUpdate(start, {
      phase: 'config',
      status: 'done',
      summary: 'settings, 4 grade mappings',
    });

    expect(after.phases.config).toEqual({
      status: 'done',
      summary: 'settings, 4 grade mappings',
    });
  });

  it('ignores done/total on a summary phase', () => {
    const start = buildInitialProgress(allSelected);
    const after = applyPhaseUpdate(start, {
      phase: 'modules',
      status: 'running',
      done: 9,
      total: 9,
    });

    expect(after.phases.modules).toEqual({ status: 'running' });
    expect(after.phases.modules).not.toHaveProperty('done');
  });

  it('ignores summary on a counted phase', () => {
    const start = buildInitialProgress(allSelected, { pages: 3 });
    const after = applyPhaseUpdate(start, { phase: 'pages', summary: 'nope' });

    expect(after.phases.pages).not.toHaveProperty('summary');
  });

  describe('note (transient status, e.g. a GitHub rate-limit wait)', () => {
    it('sets a note on a counted phase without disturbing its counts', () => {
      const start = applyPhaseUpdate(buildInitialProgress(allSelected, { templates: 14 }), {
        phase: 'templates',
        status: 'running',
        done: 14,
      });
      const waiting = applyPhaseUpdate(start, {
        phase: 'templates',
        note: 'waiting out GitHub rate limit (~45s)',
      });

      expect(waiting.phases.templates).toEqual({
        status: 'running',
        done: 14,
        total: 14,
        note: 'waiting out GitHub rate limit (~45s)',
      });
    });

    it('clears the note with null once the wait ends', () => {
      const waiting = applyPhaseUpdate(buildInitialProgress(allSelected, { templates: 2 }), {
        phase: 'templates',
        note: 'waiting out GitHub rate limit (~45s)',
      });
      const resumed = applyPhaseUpdate(waiting, { phase: 'templates', note: null });

      expect(resumed.phases.templates).not.toHaveProperty('note');
    });

    it('leaves an existing note alone when note is omitted', () => {
      const waiting = applyPhaseUpdate(buildInitialProgress(allSelected, { templates: 2 }), {
        phase: 'templates',
        note: 'pacing repository creation',
      });
      const advanced = applyPhaseUpdate(waiting, { phase: 'templates', done: 1 });

      expect(advanced.phases.templates.note).toBe('pacing repository creation');
    });

    it('supports notes on summary phases too', () => {
      const after = applyPhaseUpdate(buildInitialProgress(allSelected), {
        phase: 'config',
        note: 'retrying',
      });
      expect(after.phases.config.note).toBe('retrying');
    });
  });
});

describe('applyPhaseUpdates', () => {
  it('applies a batch in order, last write winning per field', () => {
    const after = applyPhaseUpdates(buildInitialProgress(allSelected, { pages: 3 }), [
      { phase: 'pages', status: 'running' },
      { phase: 'pages', done: 1 },
      { phase: 'pages', done: 3 },
      { phase: 'pages', status: 'done' },
      { phase: 'config', status: 'done', summary: 'settings' },
    ]);

    expect(after.phases.pages).toEqual({ status: 'done', done: 3, total: 3 });
    expect(after.phases.config).toEqual({ status: 'done', summary: 'settings' });
  });

  it('returns the input unchanged for an empty batch', () => {
    const start = buildInitialProgress(allSelected);
    expect(applyPhaseUpdates(start, [])).toBe(start);
  });
});

describe('withSummaryParts', () => {
  it('attaches parts without mutating or disturbing the phases', () => {
    const start = buildInitialProgress(allSelected, { pages: 2 });
    const after = withSummaryParts(start, ['3 repositories', '2 pages']);

    expect(after.parts).toEqual(['3 repositories', '2 pages']);
    expect(after.phases).toEqual(start.phases);
    expect(start).not.toHaveProperty('parts');
  });
});

describe('overallPercent', () => {
  it('is 0 for a freshly seeded job', () => {
    expect(overallPercent(buildInitialProgress(allSelected, { pages: 10 }))).toBe(0);
  });

  it('is 100 when every selected phase is done', () => {
    const progress = applyPhaseUpdates(buildInitialProgress({ config: true, modules: true }), [
      { phase: 'config', status: 'done' },
      { phase: 'modules', status: 'done' },
    ]);
    expect(overallPercent(progress)).toBe(100);
  });

  it('excludes skipped phases from the denominator', () => {
    // Importing settings alone must be able to reach 100%.
    const progress = applyPhaseUpdate(buildInitialProgress({ config: true }), {
      phase: 'config',
      status: 'done',
    });
    expect(overallPercent(progress)).toBe(100);
  });

  it('is 100 when nothing at all was selected', () => {
    expect(overallPercent(buildInitialProgress())).toBe(100);
  });

  it('counts a running counted phase by its real done/total ratio', () => {
    // Two phases selected; one done, one half way => 75%.
    const progress = applyPhaseUpdates(buildInitialProgress({ config: true, pages: true }), [
      { phase: 'config', status: 'done' },
      { phase: 'pages', status: 'running', done: 5, total: 10 },
    ]);
    expect(overallPercent(progress)).toBe(75);
  });

  it('treats a failed phase as finished so the bar cannot stall forever', () => {
    const progress = applyPhaseUpdates(buildInitialProgress({ config: true, pages: true }), [
      { phase: 'config', status: 'failed' },
      { phase: 'pages', status: 'done' },
    ]);
    expect(overallPercent(progress)).toBe(100);
  });

  it('contributes nothing for a running phase whose total is unknown', () => {
    const progress = applyPhaseUpdates(buildInitialProgress({ config: true, pages: true }), [
      { phase: 'config', status: 'done' },
      { phase: 'pages', status: 'running', done: 3 },
    ]);
    expect(overallPercent(progress)).toBe(50);
  });

  it('does not credit a pending counted phase that already reports a total', () => {
    const progress = applyPhaseUpdates(buildInitialProgress(allSelected, { pages: 4 }), [
      { phase: 'pages', done: 4 },
    ]);
    // Still pending, so it contributes 0 of the 6 selected phases.
    expect(overallPercent(progress)).toBe(0);
  });

  it('returns a whole number', () => {
    const progress = applyPhaseUpdates(buildInitialProgress(allSelected, { pages: 3 }), [
      { phase: 'pages', status: 'running', done: 1, total: 3 },
    ]);
    expect(Number.isInteger(overallPercent(progress))).toBe(true);
  });
});

describe('withIdMaps', () => {
  const base = buildInitialProgress({ pages: true, slides: true });

  it('attaches maps to a progress object that had none', () => {
    const next = withIdMaps(base, { pages: { 'src-1': 'new-1' } });
    expect(next.id_maps).toEqual({ pages: { 'src-1': 'new-1' } });
  });

  it('MERGES rather than replaces — one phase must not erase another phase hand-off', () => {
    const withRepos = withIdMaps(base, { repositories: { 'r-1': 'R1' }, quizzes: { 'q-1': 'Q1' } });
    const withPages = withIdMaps(withRepos, { pages: { 'p-1': 'P1' } });
    expect(withPages.id_maps).toEqual({
      repositories: { 'r-1': 'R1' },
      quizzes: { 'q-1': 'Q1' },
      pages: { 'p-1': 'P1' },
    });
  });

  it('merges INTO an existing kind, later entries winning per key', () => {
    const first = withIdMaps(base, { pages: { 'p-1': 'P1', 'p-2': 'P2' } });
    const second = withIdMaps(first, { pages: { 'p-2': 'P2-again', 'p-3': 'P3' } });
    expect(second.id_maps?.pages).toEqual({ 'p-1': 'P1', 'p-2': 'P2-again', 'p-3': 'P3' });
  });

  it('is pure: neither the progress nor the incoming maps are mutated', () => {
    const incoming = { pages: { 'p-1': 'P1' } };
    const first = withIdMaps(base, incoming);
    withIdMaps(first, { pages: { 'p-2': 'P2' } });
    expect(base.id_maps).toBeUndefined();
    expect(first.id_maps?.pages).toEqual({ 'p-1': 'P1' });
    expect(incoming).toEqual({ pages: { 'p-1': 'P1' } });
  });

  it('leaves the phases untouched', () => {
    expect(withIdMaps(base, { slides: { 's-1': 'S1' } }).phases).toEqual(base.phases);
  });

  // The media copy's resume map rides the same merge: one pair per copy, as
  // each lands, and a later pair never erases an earlier one.
  it('merges media copy pairs one at a time', () => {
    const first = withIdMaps(base, { media: { 'm-1': 'M1' } });
    const second = withIdMaps(first, { media: { 'm-2': 'M2' } });
    expect(second.id_maps?.media).toEqual({ 'm-1': 'M1', 'm-2': 'M2' });
  });
});

describe('importedSourceIds', () => {
  it('returns the SOURCE ids already imported for a kind — the resume skip-set', () => {
    const progress = withIdMaps(buildInitialProgress({ pages: true }), {
      pages: { 'src-a': 'new-a', 'src-b': 'new-b' },
    });
    const skip = importedSourceIds(progress, 'pages');
    expect(skip.has('src-a')).toBe(true);
    expect(skip.has('src-b')).toBe(true);
    expect(skip.has('new-a')).toBe(false);
    expect(skip.size).toBe(2);
  });

  it('is empty for a kind never written, and for a job with no maps at all', () => {
    const progress = withIdMaps(buildInitialProgress({ pages: true }), { pages: { a: 'A' } });
    expect(importedSourceIds(progress, 'slides').size).toBe(0);
    expect(importedSourceIds(buildInitialProgress({}), 'pages').size).toBe(0);
  });
});

describe('buildSummaryParts', () => {
  it('emits the fragments in the order the synchronous action used', () => {
    expect(
      buildSummaryParts({
        repositories: 2,
        assignments: 3,
        quizzes: 1,
        forms: 2,
        settings: true,
        grade_mappings: 4,
        calendar_events: 5,
        pages: 24,
        slides: 19,
        modules: 6,
        duplicated_templates: 2,
      })
    ).toEqual([
      '2 repositories',
      '3 assignments',
      '1 quiz',
      '2 forms',
      'settings',
      '4 grade mappings',
      '5 calendar events',
      '24 pages',
      '19 slide decks',
      '6 modules',
      '2 duplicated templates',
    ]);
  });

  it('singularizes each count, including the irregular plurals', () => {
    expect(
      buildSummaryParts({
        repositories: 1,
        assignments: 1,
        quizzes: 1,
        forms: 1,
        grade_mappings: 1,
        calendar_events: 1,
        pages: 1,
        slides: 1,
        modules: 1,
        duplicated_templates: 1,
      })
    ).toEqual([
      '1 repository',
      '1 assignment',
      '1 quiz',
      '1 form',
      '1 grade mapping',
      '1 calendar event',
      '1 page',
      '1 slide deck',
      '1 module',
      '1 duplicated template',
    ]);
  });

  it('omits zero and absent counts — a run must never claim "0 quizzes"', () => {
    expect(buildSummaryParts({ pages: 3, slides: 0, quizzes: 0, settings: false })).toEqual([
      '3 pages',
    ]);
    expect(buildSummaryParts({})).toEqual([]);
  });

  it('reports settings as a bare word, with no count', () => {
    expect(buildSummaryParts({ settings: true })).toEqual(['settings']);
  });
});

describe('importFinishedAuditData', () => {
  const job = (over: Record<string, unknown> = {}) => ({
    status: 'COMPLETED',
    phase: null,
    source_classroom_id: 'src',
    progress: { counts: { pages: 3, settings: true, modules: 2 } },
    warnings: [],
    ...over,
  });

  it('is null while the job is not finished', () => {
    expect(importFinishedAuditData(job({ status: 'PENDING' }))).toBeNull();
    expect(importFinishedAuditData(job({ status: 'RUNNING' }))).toBeNull();
  });

  it('completed, partial (with warnings, counted) and failed (with its phase)', () => {
    expect(importFinishedAuditData(job())).toMatchObject({
      event: 'import_finished',
      status: 'completed',
      source_classroom_id: 'src',
      counts: { pages: 3, settings: true, modules: 2, slides: 0 },
      warnings: 0,
    });
    expect(importFinishedAuditData(job({ warnings: ['a', 'b'] }))).toMatchObject({
      status: 'partial',
      warnings: 2,
      notes: 0,
    });
    expect(importFinishedAuditData(job({ status: 'FAILED', phase: 'content' }))).toMatchObject({
      status: 'failed',
      failed_phase: 'content',
    });
    expect(importFinishedAuditData(job())).not.toHaveProperty('failed_phase');
  });

  it('a note is not an item that failed or was skipped: alone it leaves the import completed', () => {
    expect(importFinishedAuditData(job({ warnings: [API_KEYS_STRIPPED_NOTE] }))).toMatchObject({
      status: 'completed',
      warnings: 1,
      notes: 1,
    });
    // With an item warning beside it, the import is partial; both are counted.
    expect(
      importFinishedAuditData(job({ warnings: [API_KEYS_STRIPPED_NOTE, 'pages: one skipped'] }))
    ).toMatchObject({ status: 'partial', warnings: 2, notes: 1 });
    // A failure stays a failure, notes or not.
    expect(
      importFinishedAuditData(job({ status: 'FAILED', warnings: [API_KEYS_STRIPPED_NOTE] }))
    ).toMatchObject({ status: 'failed', notes: 1 });
  });

  it('tells a note by its exact text only', () => {
    expect(isImportNote(API_KEYS_STRIPPED_NOTE)).toBe(true);
    expect(isImportNote(`${API_KEYS_STRIPPED_NOTE} `)).toBe(false);
    expect(isImportNote('pages: one skipped')).toBe(false);
    expect(isImportNote({ text: API_KEYS_STRIPPED_NOTE })).toBe(false);
  });

  it('counts a project template note as a note, told apart by how it starts', () => {
    const note = projectTemplateNote(['project']);
    expect(isImportNote(note)).toBe(true);
    expect(isImportNote(`x${note}`)).toBe(false);
    expect(importFinishedAuditData(job({ warnings: [note] }))).toMatchObject({
      status: 'completed',
      warnings: 1,
      notes: 1,
    });
  });

  it('counts a quizzes-left note as a note, told apart by how it starts', () => {
    const note = quizzesLeftBehindNote({
      total: 5,
      ofRepositoriesWithout: 4,
      placed: 0,
      inNoModule: 0,
    });
    if (!note) throw new Error('expected a note');
    expect(isImportNote(note)).toBe(true);
    expect(isImportNote(`x${note}`)).toBe(false);
    expect(importFinishedAuditData(job({ warnings: [note] }))).toMatchObject({
      status: 'completed',
      notes: 1,
    });
  });

  it('counts the Free-plan note as a note: a complete import with it stays completed', () => {
    expect(isImportNote(FREE_PLAN_COPY_NOTE)).toBe(true);
    expect(importFinishedAuditData(job({ warnings: [FREE_PLAN_COPY_NOTE] }))).toMatchObject({
      status: 'completed',
      warnings: 1,
      notes: 1,
    });
    expect(
      importFinishedAuditData(
        job({ warnings: [FREE_PLAN_COPY_NOTE, API_KEYS_STRIPPED_NOTE, 'media: one skipped'] })
      )
    ).toMatchObject({ status: 'partial', warnings: 3, notes: 2 });
    // Counts only: never the note's text.
    expect(
      JSON.stringify(importFinishedAuditData(job({ warnings: [FREE_PLAN_COPY_NOTE] })))
    ).not.toContain('Free plan');
  });

  it('the Free-plan note is fixed text: no counts, product-general wording', () => {
    expect(FREE_PLAN_COPY_NOTE).not.toMatch(/\d/);
    expect(FREE_PLAN_COPY_NOTE).not.toMatch(/GitHub|GitLab|background|job|seconds|minutes/);
    expect(FREE_PLAN_COPY_NOTE).toContain('Free plan');
  });

  it('the widened peer review note is a fixed note: a complete import with it stays completed', () => {
    expect(isImportNote(FORM_SCOPE_WIDENED_NOTE)).toBe(true);
    expect(FORM_SCOPE_WIDENED_NOTE).not.toMatch(/\d|"/);
    expect(FORM_SCOPE_WIDENED_NOTE).not.toMatch(/GitHub|GitLab|background|job|seconds|minutes/);
    expect(importFinishedAuditData(job({ warnings: [FORM_SCOPE_WIDENED_NOTE] }))).toMatchObject({
      status: 'completed',
      warnings: 1,
      notes: 1,
    });
  });

  it('the Free-plan note names every kind that needs Pro, forms included', () => {
    expect(FREE_PLAN_COPY_NOTE).toContain('quizzes, forms, Ask Moji and media files');
  });

  it('counts the forms a job copied, as a number', () => {
    expect(
      importFinishedAuditData(job({ progress: { counts: { forms: 4, quizzes: 1 } } }))
    ).toMatchObject({ counts: { forms: 4, quizzes: 1, pages: 0 } });
    // A job from before forms were copied records 0.
    expect(importFinishedAuditData(job())).toMatchObject({ counts: { forms: 0 } });
  });

  it('keeps counts and codes only: unknown keys, bad numbers and a free-text phase are dropped', () => {
    const data = importFinishedAuditData(
      job({
        status: 'FAILED',
        phase: 'Error: token ghp_x',
        progress: { counts: { pages: -1, slides: 2.5, title: 'Secret', settings: 'yes' } },
        warnings: 'not a list',
      })
    );
    expect(data).toMatchObject({
      failed_phase: 'start',
      warnings: 0,
      notes: 0,
      counts: { pages: 0, slides: 0, settings: false },
    });
    expect(JSON.stringify(data)).not.toMatch(/Secret|ghp_x/);
  });
});

describe('withImportNote', () => {
  it('puts the note first, once', () => {
    expect(withImportNote(['pages: one skipped'], FREE_PLAN_COPY_NOTE)).toEqual([
      FREE_PLAN_COPY_NOTE,
      'pages: one skipped',
    ]);
  });

  it('leaves a list that already has it as it is (a retry, or both halves deciding it)', () => {
    const warnings = [API_KEYS_STRIPPED_NOTE, FREE_PLAN_COPY_NOTE, 'pages: one skipped'];
    expect(withImportNote(warnings, FREE_PLAN_COPY_NOTE)).toEqual(warnings);
  });

  it('keeps the note in a list at its cap, dropping the last item warning', () => {
    const full = ['a', 'b', 'c'];
    expect(withImportNote(full, FREE_PLAN_COPY_NOTE, 3)).toEqual([FREE_PLAN_COPY_NOTE, 'a', 'b']);
  });
});

describe('the Free-plan note as jobs stored it before forms were copied', () => {
  it('is still a note: a complete import that holds it stays completed', () => {
    expect(FREE_PLAN_COPY_NOTE_BEFORE_FORMS).not.toBe(FREE_PLAN_COPY_NOTE);
    expect(isImportNote(FREE_PLAN_COPY_NOTE_BEFORE_FORMS)).toBe(true);
    expect(
      importFinishedAuditData({
        status: 'COMPLETED',
        phase: null,
        source_classroom_id: 'src',
        progress: {},
        warnings: [FREE_PLAN_COPY_NOTE_BEFORE_FORMS],
      })
    ).toMatchObject({ status: 'completed', warnings: 1, notes: 1 });
  });

  it('counts as the note already being there: a retry adds no second wording', () => {
    const stored = [FREE_PLAN_COPY_NOTE_BEFORE_FORMS, 'pages: one skipped'];
    expect(withImportNote(stored, FREE_PLAN_COPY_NOTE)).toEqual(stored);
  });
});

describe('the lexicon phase', () => {
  it('runs after the template copies and before the pages, as a summary phase', () => {
    const order = [...IMPORT_PHASE_ORDER];
    expect(order.indexOf('lexicon')).toBe(order.indexOf('templates') + 1);
    expect(order.indexOf('lexicon')).toBeLessThan(order.indexOf('pages'));
    expect(SUMMARY_PHASE_KEYS).toContain('lexicon');
    expect(IMPORT_PHASE_LABELS.lexicon).toBe('Lexicon');
  });

  it('starts pending when selected and skipped otherwise', () => {
    expect(buildInitialProgress({ lexicon: true }).phases.lexicon).toEqual({ status: 'pending' });
    expect(buildInitialProgress({ pages: true }).phases.lexicon).toEqual({ status: 'skipped' });
  });

  it('merges the term id map like every other kind', () => {
    const start = withIdMaps(buildInitialProgress({ lexicon: true }), {
      lexicon_terms: { a: 'x' },
    });
    const next = withIdMaps(start, { lexicon_terms: { b: 'y' } });
    expect(next.id_maps?.lexicon_terms).toEqual({ a: 'x', b: 'y' });
    expect(importedSourceIds(next, 'lexicon_terms')).toEqual(new Set(['a', 'b']));
  });

  it('names the copied terms in the summary, after the slide decks', () => {
    expect(buildSummaryParts({ pages: 2, slides: 1, lexicon_terms: 3, modules: 1 })).toEqual([
      '2 pages',
      '1 slide deck',
      '3 lexicon terms',
      '1 module',
    ]);
    expect(buildSummaryParts({ lexicon_terms: 1 })).toEqual(['1 lexicon term']);
    expect(buildSummaryParts({ lexicon_terms: 0 })).toEqual([]);
  });

  it('counts the terms in the finished row, and records a failure in it by its phase', () => {
    const job = {
      status: 'FAILED',
      phase: 'lexicon',
      source_classroom_id: 'src',
      progress: { counts: { lexicon_terms: 4 } },
      warnings: [],
    };
    const data = importFinishedAuditData(job);
    expect(data?.counts).toMatchObject({ lexicon_terms: 4 });
    expect(data?.failed_phase).toBe('lexicon');
  });

  it('keeps the lexicon note a note: a complete import that carries it is completed', () => {
    expect(isImportNote(LEXICON_LEFT_NOTE)).toBe(true);
    const data = importFinishedAuditData({
      status: 'COMPLETED',
      phase: null,
      source_classroom_id: 'src',
      progress: {},
      warnings: [LEXICON_LEFT_NOTE],
    });
    expect(data?.status).toBe('completed');
    expect(data?.notes).toBe(1);
  });
});
