import { describe, expect, it } from 'vitest';
import { navFromItem, retagNavFrom, withNavFrom } from '../navFrom';

describe('withNavFrom', () => {
  it('appends ?from=<section> to a bare path', () => {
    expect(withNavFrom('/admin/cs52/assignments/a-1', 'modules')).toBe(
      '/admin/cs52/assignments/a-1?from=modules'
    );
  });

  it('appends &from=<section> to a path that already has a query', () => {
    expect(withNavFrom('/admin/cs52/assignments/a-1?edit=1', 'repos')).toBe(
      '/admin/cs52/assignments/a-1?edit=1&from=repos'
    );
  });
});

describe('retagNavFrom', () => {
  it('replaces an existing from value, keeping the rest of the query', () => {
    expect(retagNavFrom('/student/cs52/quizzes/q-1?from=assignments', 'dashboard')).toBe(
      '/student/cs52/quizzes/q-1?from=dashboard'
    );
  });

  it('adds from to a path that has no query', () => {
    expect(retagNavFrom('/student/cs52/quizzes/q-1', 'dashboard')).toBe(
      '/student/cs52/quizzes/q-1?from=dashboard'
    );
  });

  it('leaves other query params untouched', () => {
    expect(retagNavFrom('/x?a=1&from=assignments&b=2', 'dashboard')).toBe(
      '/x?a=1&from=dashboard&b=2'
    );
  });
});

describe('navFromItem', () => {
  it('resolves a known section to its nav item (link and label)', () => {
    expect(navFromItem('from=modules')).toEqual({
      section: 'modules',
      label: 'Modules',
      link: '/modules',
    });
    expect(navFromItem('?from=grading')).toEqual({
      section: 'grading',
      label: 'Grading',
      link: '/grading',
    });
    expect(navFromItem('from=repos')).toEqual({
      section: 'repos',
      label: 'Repositories',
      link: '/repos',
    });
  });

  it('is null when from is unset', () => {
    expect(navFromItem('')).toBeNull();
    expect(navFromItem('edit=1')).toBeNull();
  });

  it('is null when from names no real nav item (stale or hand-edited URL)', () => {
    expect(navFromItem('from=not-a-real-section')).toBeNull();
  });
});
