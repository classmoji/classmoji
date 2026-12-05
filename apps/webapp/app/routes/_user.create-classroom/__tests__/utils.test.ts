import { describe, it, expect } from 'vitest';
import { quizzesToImport, slugify, slugifyInput } from '../utils.ts';

describe('slugify', () => {
  it('normalizes a name into a slug', () => {
    expect(slugify('Rendering Algorithms Fall 2024')).toBe('rendering-algorithms-fall-2024');
    expect(slugify('  CS87 -- Dartmouth!  ')).toBe('cs87-dartmouth');
  });

  // The slug is the sole key in every app URL and is globally unique, so the
  // character set is deliberately narrower than the one GitHub accepts for repo
  // names: dash is the only separator. `sanitizeRepoName` in @classmoji/utils
  // intentionally allows [a-z0-9._-] because that is what GitHub allows for
  // `content_repo` — the two are separate namespaces with separate rules, and
  // this test exists so the slug side is not widened to match by mistake.
  it('permits only [a-z0-9-], collapsing dots and underscores to dashes', () => {
    expect(slugify('cs.101')).toBe('cs-101');
    expect(slugify('cs_101')).toBe('cs-101');
    expect(slugify('CS.101_Fall/2026')).toBe('cs-101-fall-2026');

    for (const input of ['a.b', 'a_b', 'a b', 'a/b', 'a+b', 'aB', 'å∫ç', 'a..b', 'a__b']) {
      expect(slugify(input)).toMatch(/^[a-z0-9-]*$/);
    }
  });
});

describe('slugifyInput', () => {
  // The reason this function exists: `slugify` trims edge dashes, so running it
  // on every keystroke deletes the dash as soon as it is typed and a hyphenated
  // slug can never be entered by hand.
  it('keeps a trailing dash so the next character can be typed', () => {
    expect(slugifyInput('cs-')).toBe('cs-');
    expect(slugifyInput('cs-1')).toBe('cs-1');
  });

  it('survives typing a hyphenated slug one character at a time', () => {
    const typed = 'cs-101-fall';
    const progressive = typed.split('').map((_, i) => slugifyInput(typed.slice(0, i + 1)));
    expect(progressive[progressive.length - 1]).toBe(typed);
    // every prefix is preserved verbatim, which is what makes typing possible
    expect(progressive).toEqual(typed.split('').map((_, i) => typed.slice(0, i + 1)));
  });

  it('still lowercases and converts characters a slug cannot hold', () => {
    expect(slugifyInput('CS 101')).toBe('cs-101');
    expect(slugifyInput('Dartmouth!!')).toBe('dartmouth-');
  });

  // Dash is the only separator a slug may hold, so typing '.' or '_' produces a
  // dash rather than being silently dropped — the character the user typed still
  // separates the words either way.
  it('converts a typed dot or underscore to a dash rather than swallowing it', () => {
    expect(slugifyInput('cs.')).toBe('cs-');
    expect(slugifyInput('cs_')).toBe('cs-');
    expect(slugifyInput('cs.101')).toBe('cs-101');
    expect(slugifyInput('cs_101')).toBe('cs-101');
  });

  it('leaves a value that slugify then settles on blur', () => {
    expect(slugify(slugifyInput('cs-101-'))).toBe('cs-101');
    expect(slugify(slugifyInput('CS 101 -- Fall'))).toBe('cs-101-fall');
  });
});

describe('quizzesToImport: the number the server copies', () => {
  // r1: 3 quizzes, 1 in no module; r2: 4, 2 in no module; r3: 5, 1 in no
  // module. With no repository: 2 in no module, 6 placed.
  const source = {
    id: 'source-1',
    name: 'CS 52',
    is_owner: true,
    repositories: [
      {
        id: 'r1',
        title: 'lab-1',
        type: 'INDIVIDUAL',
        _count: { assignments: 2, quizzes: 3 },
        quizzes_in_no_module: 1,
      },
      {
        id: 'r2',
        title: 'lab-2',
        type: 'INDIVIDUAL',
        _count: { assignments: 1, quizzes: 4 },
        quizzes_in_no_module: 2,
      },
      {
        id: 'r3',
        title: 'lab-3',
        type: 'INDIVIDUAL',
        _count: { assignments: 1, quizzes: 5 },
        quizzes_in_no_module: 1,
      },
    ],
    quizzes_in_no_module: 2,
    placed_quizzes_without_repository: 6,
  };
  const count = (
    picked: Array<[string, boolean]>,
    { offered = true, modules = false, features = false, sourceQuizzes = true } = {}
  ) =>
    quizzesToImport({
      source: { ...source, quizzes_enabled: sourceQuizzes },
      selectedModules: new Map(picked.map(([id, includeQuizzes]) => [id, { includeQuizzes }])),
      quizzesOffered: offered,
      modulesSelected: modules,
      featuresSelected: features,
    });

  it('a repository picked with its quizzes brings them all; one not picked its quizzes in no module', () => {
    // r1 with (3), r2 without (none), r3 not picked (1), no repository (2).
    expect(
      count([
        ['r1', true],
        ['r2', false],
      ])
    ).toBe(3 + 1 + 2);
  });

  it('with the modules, also the placed quizzes of a repository not picked and of none', () => {
    expect(
      count(
        [
          ['r1', true],
          ['r2', false],
        ],
        { modules: true }
      )
    ).toBe(3 + 5 + 2 + 6);
  });

  it('counts the quizzes the modules bring when no repository is picked', () => {
    expect(count([], { modules: true })).toBe(3 + 4 + 5 + 2 + 6);
    // Picked without its quizzes: that repository's stay behind.
    expect(count([['r1', false]], { modules: true })).toBe(4 + 5 + 2 + 6);
  });

  it('counts none when nothing copies quizzes: no repository with them and no modules', () => {
    expect(count([])).toBe(0);
    expect(count([['r1', false]])).toBe(0);
  });

  it('counts none when quiz import is not offered, whatever is picked', () => {
    expect(count([['r1', true]], { offered: false })).toBe(0);
    expect(count([['r1', true]], { offered: false, modules: true })).toBe(0);
    expect(count([['r1', false]], { offered: false, modules: true })).toBe(0);
    expect(count([], { offered: false, modules: true })).toBe(0);
  });

  it('counts none when the copied settings switch quizzes off in the new class', () => {
    // The "features" group copies the source's switch, and the server decides
    // after that copy.
    expect(count([['r1', true]], { modules: true, features: true, sourceQuizzes: false })).toBe(0);
    expect(count([], { modules: true, features: true, sourceQuizzes: false })).toBe(0);
  });

  it('counts them when the source has quizzes off but its settings are not copied', () => {
    // The new class keeps the default, quizzes on.
    expect(count([], { modules: true, features: false, sourceQuizzes: false })).toBe(
      3 + 4 + 5 + 2 + 6
    );
    // And with the switch copied while on.
    expect(count([], { modules: true, features: true, sourceQuizzes: true })).toBe(
      3 + 4 + 5 + 2 + 6
    );
  });

  it('counts none without a source', () => {
    expect(
      quizzesToImport({
        source: null,
        selectedModules: new Map(),
        quizzesOffered: true,
        modulesSelected: true,
        featuresSelected: false,
      })
    ).toBe(0);
  });
});
