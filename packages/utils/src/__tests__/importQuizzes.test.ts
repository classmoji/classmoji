import { describe, expect, it } from 'vitest';
import { importBringsQuiz } from '../importQuizzes.ts';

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
