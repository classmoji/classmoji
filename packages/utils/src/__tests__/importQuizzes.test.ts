import { describe, expect, it } from 'vitest';
import { importBringsQuiz, quizzesLeftBehind, quizzesToImport } from '../importQuizzes.ts';

describe('importBringsQuiz: the one rule both import copiers and the wizard read', () => {
  const declined = new Set(['picked-without']);

  it('brings a quiz with no repository', () => {
    expect(importBringsQuiz(null, declined)).toBe(true);
  });

  it('brings a quiz of a repository picked with its quizzes, or not picked at all', () => {
    expect(importBringsQuiz('picked-with', declined)).toBe(true);
    expect(importBringsQuiz('not-picked', declined)).toBe(true);
  });

  it('leaves out a quiz of a repository picked without its quizzes', () => {
    expect(importBringsQuiz('picked-without', declined)).toBe(false);
  });
});

describe('quizzesLeftBehind: what quizzesToImport leaves out, by cause', () => {
  // R1 and R2: 3 quizzes each, 1 of them in no module; on no repository, 2 in
  // no module and 2 placed. 10 in all.
  const source = {
    repositories: [
      { id: 'R1', _count: { quizzes: 3 }, quizzes_in_no_module: 1 },
      { id: 'R2', _count: { quizzes: 3 }, quizzes_in_no_module: 1 },
    ],
    quizzes_in_no_module: 2,
    placed_quizzes_without_repository: 2,
  };
  const on = { quizzesOffered: true, featuresSelected: false };
  const picks = (entries: Array<[string, boolean]>) =>
    new Map(entries.map(([id, includeQuizzes]) => [id, { includeQuizzes }]));

  it.each<[string, Array<[string, boolean]>, boolean]>([
    [
      'every repository without its quizzes, modules off',
      [
        ['R1', false],
        ['R2', false],
      ],
      false,
    ],
    [
      'every repository without its quizzes, modules on',
      [
        ['R1', false],
        ['R2', false],
      ],
      true,
    ],
    [
      'one with, one without, modules off',
      [
        ['R1', true],
        ['R2', false],
      ],
      false,
    ],
    [
      'one with, one without, modules on',
      [
        ['R1', true],
        ['R2', false],
      ],
      true,
    ],
    ['nothing picked, modules off', [], false],
    ['nothing picked, modules on', [], true],
    ['one picked with its quizzes, modules off', [['R1', true]], false],
  ])('with %s, copied and left add up to every quiz', (_case, entries, modulesSelected) => {
    const args = { source, selectedModules: picks(entries), modulesSelected, ...on };
    const left = quizzesLeftBehind(args);
    if (!left) throw new Error('expected the quizzes left');
    expect(left.total).toBe(10);
    expect(quizzesToImport(args) + left.ofRepositoriesWithout + left.placed + left.inNoModule).toBe(
      10
    );
  });

  it("every repository without its quizzes, modules on: only the repositories' quizzes stay", () => {
    const selectedModules = picks([
      ['R1', false],
      ['R2', false],
    ]);
    expect(quizzesLeftBehind({ source, selectedModules, modulesSelected: true, ...on })).toEqual({
      total: 10,
      ofRepositoriesWithout: 6,
      placed: 0,
      inNoModule: 0,
      switchedOff: 0,
    });
  });

  it('nothing that copies quizzes: those in no module stay too', () => {
    const selectedModules = picks([['R1', false]]);
    expect(quizzesLeftBehind({ source, selectedModules, modulesSelected: false, ...on })).toEqual({
      total: 10,
      // R1's three; R2's placed two and the placed two on no repository;
      // R2's one in no module and the two on no repository.
      ofRepositoriesWithout: 3,
      placed: 4,
      inNoModule: 3,
      switchedOff: 0,
    });
  });

  it('none where quiz import is not offered: nothing in the selection would bring them', () => {
    const args = { source, selectedModules: picks([]), modulesSelected: true };
    expect(
      quizzesLeftBehind({ ...args, quizzesOffered: false, featuresSelected: false })
    ).toBeNull();
  });

  it("every quiz, when the features settings copy the source's quizzes switched off", () => {
    const args = {
      source: { ...source, quizzes_enabled: false },
      selectedModules: picks([['R1', true]]),
      modulesSelected: true,
      quizzesOffered: true,
    };
    expect(quizzesToImport({ ...args, featuresSelected: true })).toBe(0);
    expect(quizzesLeftBehind({ ...args, featuresSelected: true })).toEqual({
      total: 10,
      ofRepositoriesWithout: 0,
      placed: 0,
      inNoModule: 0,
      switchedOff: 10,
    });
    // Without those settings the new class keeps quizzes on, and they come.
    expect(quizzesLeftBehind({ ...args, featuresSelected: false })?.switchedOff).toBe(0);
  });
});
