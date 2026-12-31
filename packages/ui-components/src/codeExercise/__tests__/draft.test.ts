import { beforeAll, describe, expect, it } from 'vitest';
import type { MojishellAuthoring, MojishellExercise } from '@classmoji/ui-components/mojishell';
import * as real from '../../mojishell/index.js';
import { mojishellState } from '../../mojishell/vite.js';
import { CODE_EXERCISE_STARTERS } from '../CodeExercisePicker.tsx';
import { authorCopy, differs, mendEntry, nextRevision, withFiles } from '../draft.ts';

const exercise: MojishellExercise = {
  id: 'x',
  revision: 4,
  title: 'Cities',
  files: [
    { path: 'data.sql', content: 'one', role: 'read-only' },
    { path: 'query.sql', content: 'two', role: 'starter' },
    { path: 'answers.sql', content: 'three', role: 'hidden' },
  ],
  tabOrder: ['query.sql', 'data.sql'],
};

describe('authorCopy', () => {
  it('opens every file to the author, under another id, and leaves the exercise alone', () => {
    const before = structuredClone(exercise);
    const copy = authorCopy(exercise, 'edit-1');
    expect(copy.id).toBe('edit-1');
    expect(copy.files.map(file => file.role)).toEqual(['starter', 'starter', 'starter']);
    expect(copy.tabOrder).toEqual(['query.sql', 'data.sql', 'answers.sql']);
    expect(exercise).toEqual(before);
  });

  it('keeps the seed of a SQL exercise read-only', () => {
    const copy = authorCopy({ ...exercise, seed: 'data.sql' }, 'edit-1');
    expect(copy.files.map(file => file.role)).toEqual(['read-only', 'starter', 'starter']);
  });
});

describe('differs and nextRevision', () => {
  it('does not count the revision as a change', () => {
    expect(differs(exercise, { ...exercise, revision: 9 })).toBe(false);
    expect(differs(exercise, { ...exercise, title: 'Towns' })).toBe(true);
  });

  it('stores one revision on, however many steps an edit took', () => {
    expect(nextRevision(exercise, { ...exercise, revision: 12 }).revision).toBe(5);
  });
});

describe.skipIf(mojishellState() === 'empty')('with Mojishell', () => {
  let authoring: MojishellAuthoring;
  beforeAll(async () => {
    authoring = await (await real.loadMojishell()).loadAuthoring();
  });

  it('offers every starter Mojishell has, in its order', () => {
    expect(CODE_EXERCISE_STARTERS.map(({ kind }) => kind)).toEqual(authoring.STARTER_KINDS);
  });

  it.each(CODE_EXERCISE_STARTERS)('$label can be opened by an author and edited', ({ kind }) => {
    const made = authoring.createExercise(kind);
    if (!made.ok) throw new Error(made.problems[0].message);
    // The author's copy is itself an exercise Mojishell takes.
    expect(authoring.normaliseExercise(authorCopy(made.exercise, 'edit-1')).ok).toBe(true);

    const [file] = made.exercise.files;
    const edited = withFiles(authoring, made.exercise, { [file.path]: 'changed', other: 'x' });
    if (!edited.ok) throw new Error(edited.problems[0].message);
    const now = edited.exercise.files.find(({ path }) => path === file.path);
    expect(now).toMatchObject({ content: 'changed', role: file.role });
    expect(edited.exercise.files).toHaveLength(made.exercise.files.length);
  });

  it.each(CODE_EXERCISE_STARTERS)('$label can be mended when its entry is no file', ({ kind }) => {
    const made = authoring.createExercise(kind);
    if (!made.ok) throw new Error('no starter');
    const broken = { ...made.exercise, entry: 'nope.txt' };
    expect(authoring.normaliseExercise(broken).ok).toBe(false);
    // The starter's own again: a web page has none.
    expect(mendEntry(authoring, broken)).toEqual(made.exercise);
  });

  it('mends with a file that can run, or with none', () => {
    const made = authoring.createExercise('python');
    if (!made.ok) throw new Error('no starter');
    const file = (path: string) => ({ path, content: '', role: 'starter' });
    const broken = (...paths: string[]) => ({
      ...made.exercise,
      files: paths.map(file),
      entry: 'nope.txt',
    });
    expect(mendEntry(authoring, broken('notes.txt', 'a.py'))?.entry).toBe('a.py');
    expect(mendEntry(authoring, broken('notes.txt'))).not.toHaveProperty('entry');
  });

  it('mends nothing else', () => {
    const made = authoring.createExercise('python');
    if (!made.ok) throw new Error('no starter');
    expect(mendEntry(authoring, made.exercise)).toBeNull();
    expect(mendEntry(authoring, { ...made.exercise, entry: 'nope.py', files: [] })).toBeNull();
    expect(mendEntry(authoring, null)).toBeNull();
  });

  it('leaves an exercise alone when nothing was typed', () => {
    const made = authoring.createExercise('python');
    if (!made.ok) throw new Error('no starter');
    expect(withFiles(authoring, made.exercise, {})).toEqual({ ok: true, exercise: made.exercise });
  });
});
