import { describe, expect, it } from 'vitest';
import { resolveRepoAssignmentHref } from '../repoAssignmentHref.ts';

describe('resolveRepoAssignmentHref', () => {
  it('opens the in-app windowed instructions screen, never the git host, once there is something to show', () => {
    expect(resolveRepoAssignmentHref('intro-101', 'a-1', true)).toEqual({
      href: '/student/intro-101/assignments/a-1',
      external: false,
    });
  });

  it('carries no link at all when nothing resolves (neither a repo nor an issue url)', () => {
    expect(resolveRepoAssignmentHref('intro-101', 'a-1', false)).toEqual({
      href: null,
      external: false,
    });
  });

  it('defaults to the /student prefix, the only one this screen is mounted under', () => {
    expect(resolveRepoAssignmentHref('intro-101', 'a-1', true).href).toBe(
      '/student/intro-101/assignments/a-1'
    );
  });

  it('follows an explicit role prefix (staff browsing a read-only tree under /teacher or /assistant)', () => {
    expect(resolveRepoAssignmentHref('intro-101', 'a-1', true, 'teacher')).toEqual({
      href: '/teacher/intro-101/assignments/a-1',
      external: false,
    });
  });
});
