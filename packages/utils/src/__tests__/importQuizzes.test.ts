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

  /** The source with its quizzes switch off, copied by the features settings. */
  const off = { source: { ...source, quizzes_enabled: false }, featuresSelected: true };
  const sum = (left: NonNullable<ReturnType<typeof quizzesLeftBehind>>) =>
    left.ofRepositoriesWithout + left.placed + left.inNoModule + left.switchedOff;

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
    ['nothing picked, modules on', [], true],
    ['one picked with its quizzes, modules off', [['R1', true]], false],
    ['one picked without its quizzes, modules off', [['R1', false]], false],
  ])(
    'with %s, copied and left add up to every quiz, the switch on or off',
    (_case, entries, modulesSelected) => {
      const args = { source, selectedModules: picks(entries), modulesSelected, ...on };
      const left = quizzesLeftBehind(args);
      if (!left) throw new Error('expected the quizzes left');
      expect(left.total).toBe(10);
      expect(left.switchedOff).toBe(0);
      expect(quizzesToImport(args) + sum(left)).toBe(10);
      // The switch copied off: nothing is copied, and the causes still add up.
      const leftOff = quizzesLeftBehind({ ...args, ...off });
      if (!leftOff) throw new Error('expected the quizzes left');
      expect(quizzesToImport({ ...args, ...off })).toBe(0);
      expect(sum(leftOff)).toBe(10);
      // What the switch keeps out is exactly what the rest would copy.
      expect(leftOff.switchedOff).toBe(quizzesToImport(args));
    }
  );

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
      sourceSwitchOff: false,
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
      sourceSwitchOff: false,
    });
  });

  it('none where quiz import is not offered: nothing in the selection would bring them', () => {
    const args = { source, selectedModules: picks([]), modulesSelected: true };
    expect(
      quizzesLeftBehind({ ...args, quizzesOffered: false, featuresSelected: false })
    ).toBeNull();
  });

  it('none for a selection that asks for no coursework: no repository picked, modules off', () => {
    const args = { source, selectedModules: picks([]), modulesSelected: false };
    expect(quizzesLeftBehind({ ...args, ...on })).toBeNull();
    expect(quizzesLeftBehind({ ...args, quizzesOffered: true, ...off })).toBeNull();
    // A repository outside the source asks for none of the source's.
    expect(
      quizzesLeftBehind({ ...args, selectedModules: picks([['elsewhere', true]]), ...on })
    ).toBeNull();
  });

  describe("the source's quizzes switch copied off: credited only with what the rest would copy", () => {
    // Six quizzes: R1 has three (one in no module, two placed); on no
    // repository, two in no module and one placed.
    const six = {
      repositories: [{ id: 'R1', _count: { quizzes: 3 }, quizzes_in_no_module: 1 }],
      quizzes_in_no_module: 2,
      placed_quizzes_without_repository: 1,
      quizzes_enabled: false,
    };
    const switchedOff = { source: six, quizzesOffered: true, featuresSelected: true };

    it('R1 without its quizzes, modules off: leaving the settings out still copies none', () => {
      expect(
        quizzesLeftBehind({
          ...switchedOff,
          selectedModules: picks([['R1', false]]),
          modulesSelected: false,
        })
      ).toEqual({
        total: 6,
        ofRepositoriesWithout: 3,
        placed: 1,
        inNoModule: 2,
        switchedOff: 0,
        sourceSwitchOff: true,
      });
    });

    it("R1 without its quizzes, modules on: leaving them out copies 3, and R1's 3 still stay", () => {
      expect(
        quizzesLeftBehind({
          ...switchedOff,
          selectedModules: picks([['R1', false]]),
          modulesSelected: true,
        })
      ).toEqual({
        total: 6,
        ofRepositoriesWithout: 3,
        placed: 0,
        inNoModule: 0,
        switchedOff: 3,
        sourceSwitchOff: true,
      });
    });

    it('R1 with its quizzes, modules off: leaving them out copies 5, and 1 placed one still stays', () => {
      expect(
        quizzesLeftBehind({
          ...switchedOff,
          selectedModules: picks([['R1', true]]),
          modulesSelected: false,
        })
      ).toEqual({
        total: 6,
        ofRepositoriesWithout: 0,
        placed: 1,
        inNoModule: 0,
        switchedOff: 5,
        sourceSwitchOff: true,
      });
    });

    it('one repository with its quizzes, one without: says the switch keeps all of them off', () => {
      const withR3 = {
        ...six,
        repositories: [
          ...six.repositories,
          { id: 'R3', _count: { quizzes: 2 }, quizzes_in_no_module: 0 },
        ],
      };
      expect(
        quizzesLeftBehind({
          ...switchedOff,
          source: withR3,
          selectedModules: picks([
            ['R1', true],
            ['R3', false],
          ]),
          modulesSelected: false,
        })
      ).toEqual({
        total: 8,
        // R3's two stay for their own reason, and need the switch step too.
        ofRepositoriesWithout: 2,
        placed: 1,
        inNoModule: 0,
        switchedOff: 5,
        sourceSwitchOff: true,
      });
    });

    it('nothing picked, modules off: no note at all (no coursework asked for)', () => {
      expect(
        quizzesLeftBehind({ ...switchedOff, selectedModules: picks([]), modulesSelected: false })
      ).toBeNull();
    });
  });
});
