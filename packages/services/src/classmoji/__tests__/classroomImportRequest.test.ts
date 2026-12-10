import { describe, expect, it } from 'vitest';
import {
  MAX_IMPORT_ID_LENGTH,
  MAX_IMPORT_REPOSITORIES,
  parseImportRequest,
  parseStoredSelections,
} from '../classroomImportRequest.ts';

/**
 * The import part of a create request, read by its types
 * (`parseImportRequest`), and the same read of a job row's stored
 * `selections` (`parseStoredSelections`).
 */

/** What the create wizard sends (route.tsx and GitLabClassroomForm.tsx). */
const WIZARD = {
  sourceClassroomId: 'class-src',
  repositories: [
    { id: 'repo-1', includeQuizzes: true },
    { id: 'repo-2', includeQuizzes: false },
  ],
  config: {
    grading: true,
    gradeScales: true,
    tokens: true,
    features: true,
    aiConfig: true,
    apiKeys: false,
    calendar: false,
  },
  content: {
    pages: true,
    slides: true,
    modules: true,
    forms: true,
    lexicon: true,
    duplicateTemplates: false,
  },
};

const read = (raw: unknown) => {
  const parsed = parseImportRequest(raw);
  if (!parsed.ok) throw new Error('expected a request');
  return parsed.request;
};

describe('parseImportRequest', () => {
  it('reads what the create wizard sends as it is', () => {
    expect(read(WIZARD)).toEqual(WIZARD);
  });

  it.each([undefined, null])('reads %j as a create with no import', raw => {
    expect(read(raw)).toEqual({
      sourceClassroomId: null,
      repositories: [],
      config: {},
      content: {},
    });
  });

  it('reads absent or null fields as empty', () => {
    expect(read({})).toEqual({
      sourceClassroomId: null,
      repositories: [],
      config: {},
      content: {},
    });
    expect(
      read({ sourceClassroomId: null, repositories: null, config: null, content: null })
    ).toEqual({ sourceClassroomId: null, repositories: [], config: {}, content: {} });
  });

  it.each([
    ['a list', ['class-src']],
    ['text', 'class-src'],
    ['a number', 1],
    ['true', true],
  ])('refuses an import part that is %s', (_label, raw) => {
    expect(parseImportRequest(raw)).toEqual({ ok: false });
  });

  describe('the source id', () => {
    it.each([
      ['an object', { id: 'class-a' }],
      ['an empty object', {}],
      ['a list', ['class-a']],
      ['a number', 42],
      ['a boolean', true],
      ['empty text', ''],
      ['text longer than an id', 'x'.repeat(MAX_IMPORT_ID_LENGTH + 1)],
      ['text with a NUL', 'class-a\u0000'],
      ['text with a space', ' class-a'],
      ['text with a newline', 'class-a\n'],
      ['text with a slash', 'class/a'],
      ['text with a dot', 'class.a'],
    ])('refuses a source id that is %s', (_label, sourceClassroomId) => {
      expect(parseImportRequest({ ...WIZARD, sourceClassroomId })).toEqual({ ok: false });
    });

    it('refuses a source id of the wrong type even when nothing is selected', () => {
      expect(
        parseImportRequest({ sourceClassroomId: { id: 'a' }, repositories: [], config: {} })
      ).toEqual({ ok: false });
    });

    it('takes text up to the longest id', () => {
      const id = 'x'.repeat(MAX_IMPORT_ID_LENGTH);
      expect(read({ ...WIZARD, sourceClassroomId: id }).sourceClassroomId).toBe(id);
    });

    it('takes a uuid, as every classroom id is', () => {
      const id = '3f2b6c1e-8d4a-4f7b-9c2e-1a5d6e7f8a9b';
      expect(read({ ...WIZARD, sourceClassroomId: id }).sourceClassroomId).toBe(id);
    });
  });

  describe('repositories', () => {
    it.each([
      ['an object', { id: 'repo-1' }],
      ['text', 'repo-1'],
      ['a number', 3],
      ['a list holding text', ['repo-1']],
      ['a list holding null', [null]],
      ['a list holding a list', [['repo-1']]],
      ['an id that is an object', [{ id: { id: 'repo-1' } }]],
      ['an id that is a list', [{ id: ['repo-1'] }]],
      ['an id that is a number', [{ id: 7 }]],
      ['an empty id', [{ id: '' }]],
      ['no id', [{ includeQuizzes: true }]],
      ['an id longer than an id', [{ id: 'r'.repeat(MAX_IMPORT_ID_LENGTH + 1) }]],
      ['an id with a NUL', [{ id: 'repo-1\u0000' }]],
      ['an id with a space', [{ id: 'repo 1' }]],
      ['an id with a newline', [{ id: '\nrepo-1' }]],
      ['an id with a slash', [{ id: 'org/repo-1' }]],
    ])('refuses repositories that are %s', (_label, repositories) => {
      expect(parseImportRequest({ ...WIZARD, repositories })).toEqual({ ok: false });
    });

    it(`refuses more than ${MAX_IMPORT_REPOSITORIES} repositories`, () => {
      const repositories = Array.from({ length: MAX_IMPORT_REPOSITORIES + 1 }, (_, i) => ({
        id: `repo-${i}`,
      }));
      expect(parseImportRequest({ ...WIZARD, repositories })).toEqual({ ok: false });
      expect(read({ ...WIZARD, repositories: repositories.slice(1) }).repositories).toHaveLength(
        MAX_IMPORT_REPOSITORIES
      );
    });

    it('reads includeQuizzes as true only when it is true', () => {
      const repositories = [true, 'true', 1, {}, null, undefined, false].map((v, i) => ({
        id: `repo-${i}`,
        includeQuizzes: v,
      }));
      expect(read({ ...WIZARD, repositories }).repositories.map(r => r.includeQuizzes)).toEqual([
        true,
        false,
        false,
        false,
        false,
        false,
        false,
      ]);
    });

    it('leaves includeQuizzes absent when the request left it out', () => {
      expect(read({ ...WIZARD, repositories: [{ id: 'repo-1' }] }).repositories).toEqual([
        { id: 'repo-1' },
      ]);
    });

    it('keeps only id and includeQuizzes', () => {
      expect(
        read({ ...WIZARD, repositories: [{ id: 'repo-1', includeQuizzes: true, extra: 'x' }] })
          .repositories
      ).toEqual([{ id: 'repo-1', includeQuizzes: true }]);
    });

    it('reads each id once: the first wins, and a later one asking for quizzes turns them on', () => {
      expect(
        read({
          ...WIZARD,
          repositories: [
            { id: 'repo-1' },
            { id: 'repo-2', includeQuizzes: true },
            { id: 'repo-1', includeQuizzes: true },
            { id: 'repo-2', includeQuizzes: false },
          ],
        }).repositories
      ).toEqual([
        { id: 'repo-1', includeQuizzes: true },
        { id: 'repo-2', includeQuizzes: true },
      ]);
    });
  });

  describe('the switches', () => {
    it.each([
      ['config', 'a list', [true]],
      ['config', 'text', 'all'],
      ['config', 'a number', 1],
      ['config', 'true', true],
      ['content', 'a list', ['forms']],
      ['content', 'text', 'forms'],
      ['content', 'a number', 0],
    ])('refuses %s that is %s', (field, _label, value) => {
      expect(parseImportRequest({ ...WIZARD, [field]: value })).toEqual({ ok: false });
    });

    it('reads each switch as true only when it is true', () => {
      expect(
        read({
          ...WIZARD,
          config: { grading: 'yes', gradeScales: 1, tokens: {}, features: null, calendar: true },
          content: { pages: 'true', forms: true, lexicon: 'yes' },
        })
      ).toMatchObject({
        config: {
          grading: false,
          gradeScales: false,
          tokens: false,
          features: false,
          calendar: true,
        },
        content: { pages: false, forms: true, lexicon: false },
      });
    });

    it('drops names it does not know, and keeps only the names sent', () => {
      const request = read({
        ...WIZARD,
        config: { apiKeys: false, settings: true },
        content: { modules: true, everything: true },
      });
      expect(request.config).toEqual({ apiKeys: false });
      expect(request.content).toEqual({ modules: true });
    });
  });
});

describe('parseStoredSelections', () => {
  /** What `classroomImport.run` stores on a job. */
  const STORED = {
    config: { grading: true, apiKeys: false },
    repositories: [{ id: 'repo-1', includeQuizzes: false }],
    content: {
      pages: true,
      slides: false,
      modules: true,
      forms: true,
      lexicon: false,
      duplicateTemplates: false,
    },
    quizzes: true,
  };

  it('reads what a create stores as it is', () => {
    expect(parseStoredSelections(STORED)).toEqual(STORED);
  });

  it('leaves quizzes absent on a job saved before it existed', () => {
    const { quizzes: _quizzes, ...older } = STORED;
    const selections = parseStoredSelections(older);
    expect(selections).toEqual(older);
    expect(selections).not.toHaveProperty('quizzes');
  });

  it('reads an empty or missing column as no selections', () => {
    expect(parseStoredSelections(null)).toEqual({});
    expect(parseStoredSelections({})).toEqual({ config: {}, repositories: [], content: {} });
  });

  it('reads a stored repository quiz flag as true only when it is true', () => {
    expect(
      parseStoredSelections({ ...STORED, repositories: [{ id: 'repo-1', includeQuizzes: 'yes' }] })
    ).toMatchObject({ repositories: [{ id: 'repo-1', includeQuizzes: false }] });
  });

  it('keeps stored switches that are false, and leaves absent ones absent', () => {
    expect(
      parseStoredSelections({ ...STORED, content: { modules: false }, config: {} })
    ).toMatchObject({ content: { modules: false }, config: {} });
  });

  it.each([
    ['a list', [STORED]],
    ['text', 'selections'],
    ['repositories that are not a list', { ...STORED, repositories: { id: 'repo-1' } }],
    ['a repository id that is not text', { ...STORED, repositories: [{ id: 7 }] }],
    ['content that is a list', { ...STORED, content: ['pages'] }],
    ['config that is text', { ...STORED, config: 'all' }],
    ['quizzes that is text', { ...STORED, quizzes: 'true' }],
    ['a content switch that is text', { ...STORED, content: { modules: 'yes' } }],
    ['a content switch that is a number', { ...STORED, content: { pages: 1 } }],
    ['a content switch that is null', { ...STORED, content: { slides: null } }],
    ['a settings switch that is text', { ...STORED, config: { grading: 'true' } }],
  ])('refuses selections holding %s', (_label, raw) => {
    expect(parseStoredSelections(raw)).toBeNull();
  });
});
