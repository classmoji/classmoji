import { describe, expect, it } from 'vitest';

import {
  CODE_EXERCISE_FALLBACK_TITLE,
  CODE_EXERCISE_MAX_BYTES,
  codeExerciseNotice,
  codeExerciseProblem,
  codeExerciseStartProblem,
  codeExerciseText,
  readCodeExercise,
} from '../codeExercise.ts';

const exercise = (change: Record<string, unknown> = {}) => ({
  format: 'mojishell.exercise',
  formatVersion: 1,
  id: 'x',
  revision: 1,
  title: 'Cities',
  instructions: 'Find the large ones.',
  language: 'sql',
  runtime: 'sqlite@3.55.0',
  files: [
    { path: 'data.sql', content: 'CREATE TABLE cities (name TEXT);', role: 'read-only' },
    { path: 'answers.sql', content: 'SELECT secret;', role: 'hidden' },
    { path: 'query.sql', content: 'SELECT name FROM cities;', role: 'starter' },
  ],
  entry: 'query.sql',
  ...change,
});
const json = (change?: Record<string, unknown>) => JSON.stringify(exercise(change));

describe('readCodeExercise', () => {
  it('gives the title and shown files, the entry first and hidden ones left out', () => {
    expect(readCodeExercise(json())).toEqual({
      title: 'Cities',
      instructions: 'Find the large ones.',
      files: [
        { path: 'query.sql', content: 'SELECT name FROM cities;' },
        { path: 'data.sql', content: 'CREATE TABLE cities (name TEXT);' },
      ],
    });
  });

  it('follows the tab order', () => {
    const view = readCodeExercise(json({ tabOrder: ['data.sql', 'query.sql'] }));
    expect(view?.files.map(file => file.path)).toEqual(['data.sql', 'query.sql']);
  });

  it('names an untitled exercise', () => {
    expect(readCodeExercise(json({ title: ' ' }))?.title).toBe(CODE_EXERCISE_FALLBACK_TITLE);
  });

  it.each(['', '  ', 'nonsense', '[]', '"text"', 'null', '{}', '{"files":3}', undefined, 7])(
    'is null for %j',
    value => {
      expect(readCodeExercise(value)).toBeNull();
      expect(codeExerciseText(value)).toBe('');
    }
  );

  it('skips files that are not files', () => {
    const view = readCodeExercise(
      json({ files: [null, 3, { path: 'a' }, { path: 'b', content: 'x' }] })
    );
    expect(view?.files).toEqual([{ path: 'b', content: 'x' }]);
  });
});

describe('codeExerciseText', () => {
  it('holds the words a student sees and nothing hidden', () => {
    const text = codeExerciseText(json());
    expect(text).toContain('Cities');
    expect(text).toContain('SELECT name FROM cities;');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('mojishell');
  });
});

describe('codeExerciseNotice', () => {
  it('stands in for an exercise with the words given', () => {
    const view = readCodeExercise(codeExerciseNotice(json(), 'It cannot run.', true));
    expect(view).toEqual({ ...readCodeExercise(json()), notice: 'It cannot run.' });
    expect(readCodeExercise(codeExerciseNotice(json(), 'No.', false))?.files).toEqual([]);
  });

  it('is told apart from a stored exercise that has a notice field', () => {
    expect(readCodeExercise(json({ notice: 'x' }))).not.toHaveProperty('notice');
  });
});

describe('codeExerciseStartProblem', () => {
  const page = { template: 'vanilla' };
  const react = { language: 'jsx', template: 'react' };
  const python = { language: 'python' };
  const sql = { language: 'sql', seed: 'data.sql' };
  const problem = (exercise: object, ...paths: string[]) =>
    codeExerciseStartProblem({ ...exercise, files: paths.map(path => ({ path })) });

  it.each<[string, object, string[]]>([
    ['a page', page, ['notes.txt', 'index.html']],
    ['a page of one script', { ...page, entry: 'app.js' }, ['app.js']],
    ['a component by its usual name', react, ['src/App.tsx']],
    ['any script', { language: 'javascript' }, ['notes.txt', 'a.MJS']],
    ['the entry', { ...python, entry: 'b.py' }, ['notes.txt', 'b.py']],
    ['main.py', python, ['notes.txt', 'main.py']],
    ['the first file', python, ['b.py', 'notes.txt']],
    ['queries', { ...sql, entry: 'q.sql' }, ['data.sql', 'q.sql']],
  ])('is null for %s', (_name, exercise, paths) => {
    expect(problem(exercise, ...paths)).toBeNull();
  });

  it.each<[string, object, string[], RegExp]>([
    ['a page', page, ['notes.txt', 'App.js'], /“index\.html”, or a script/],
    ['React', { ...react, entry: 'notes.txt' }, ['notes.txt'], /“index\.html”, or a script/],
    ['JavaScript', { language: 'javascript' }, ['notes.txt'], /needs a script/],
    ['no language', {}, ['main.py'], /needs a script/],
    ['Python', { ...python, entry: 'notes.txt' }, ['notes.txt', 'main.py'], /\.py file/],
    ['Python with text first', python, ['notes.txt', 'b.py'], /\.py file/],
    ['SQL with its tables only', sql, ['data.sql'], /\.sql file of queries/],
    ['SQL that runs its tables', { ...sql, entry: 'data.sql' }, ['data.sql', 'q.sql'], /queries/],
  ])('says what %s needs', (_name, exercise, paths, message) => {
    expect(problem(exercise, ...paths)).toMatch(message);
  });
});

describe('codeExerciseProblem', () => {
  it('takes a well-formed exercise', () => {
    expect(codeExerciseProblem(json())).toBeNull();
  });

  it.each([
    ['not text', exercise(), /JSON text/],
    ['not JSON', '{', /not a JSON object/],
    ['another format', json({ format: 'other' }), /format must be/],
    ['no version', json({ formatVersion: undefined }), /formatVersion/],
    ['no language', json({ language: undefined }), /no language/],
    ['a blank language', json({ language: ' ' }), /no language/],
    ['no files', json({ files: [] }), /no files/],
    ['files as an object', json({ files: { 'a.sql': 'x' } }), /must be a list/],
    ['a file with no text', json({ files: [{ path: 'a' }] }), /path and content/],
    [
      'too many files',
      json({ files: Array.from({ length: 201 }, (_, i) => ({ path: `f${i}`, content: '' })) }),
      /more than 200/,
    ],
    ['too much text', `"${'a'.repeat(CODE_EXERCISE_MAX_BYTES)}"`, /larger than/],
  ])('refuses %s', (_name, value, message) => {
    expect(codeExerciseProblem(value)).toMatch(message);
  });
});
