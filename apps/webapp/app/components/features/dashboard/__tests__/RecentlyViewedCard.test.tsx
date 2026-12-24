import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { RecentlyViewedItem } from '@classmoji/services';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import RecentlyViewedCard from '../RecentlyViewedCard';

const item = (over: Partial<RecentlyViewedItem> = {}): RecentlyViewedItem => ({
  kind: 'assignment',
  id: 'a1',
  title: 'Lab 1',
  href: '/student/cs1/assignments/a1?from=dashboard',
  external: false,
  viewedAt: new Date('2026-12-01T00:00:00Z'),
  assignmentType: 'REPO',
  ...over,
});

const render = (row: RecentlyViewedItem) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <RecentlyViewedCard items={[row]} />
    </MemoryRouter>
  );

describe('RecentlyViewedCard', () => {
  it('names an assignment that needs a git account without linking it', () => {
    const html = render(item({ href: null, needsGitAccount: true }));
    expect(html).toContain('Lab 1');
    expect(html).toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
    expect(html).not.toContain('<a ');
  });

  it('links any other row, and says nothing of the kind', () => {
    const html = render(item());
    expect(html).toContain('href="/student/cs1/assignments/a1?from=dashboard"');
    expect(html).not.toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
  });
});
