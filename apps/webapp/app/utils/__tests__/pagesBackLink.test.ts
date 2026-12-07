import { describe, expect, it } from 'vitest';
import { retagPagesBackLink, withPagesBackLink } from '../pagesBackLink';

describe('withPagesBackLink', () => {
  it('appends fromLabel/fromUrl to a bare form URL', () => {
    expect(withPagesBackLink('https://pages.test/cs52/forms/f-1', 'Assignments', 'https://app.test/student/cs52/assignments')).toBe(
      'https://pages.test/cs52/forms/f-1?fromLabel=Assignments&fromUrl=https%3A%2F%2Fapp.test%2Fstudent%2Fcs52%2Fassignments'
    );
  });
});

describe('retagPagesBackLink', () => {
  it('replaces an existing fromLabel/fromUrl pair rather than appending a second one', () => {
    const original = withPagesBackLink(
      'https://pages.test/cs52/forms/f-1',
      'Assignments',
      'https://app.test/student/cs52/assignments'
    );

    const retagged = retagPagesBackLink(original, 'Dashboard', 'https://app.test/student/cs52/dashboard');
    const url = new URL(retagged);

    expect(url.searchParams.get('fromLabel')).toBe('Dashboard');
    expect(url.searchParams.get('fromUrl')).toBe('https://app.test/student/cs52/dashboard');
    // Exactly one of each — not a second pair appended after the first.
    expect(url.searchParams.getAll('fromLabel')).toHaveLength(1);
    expect(url.searchParams.getAll('fromUrl')).toHaveLength(1);
  });
});
