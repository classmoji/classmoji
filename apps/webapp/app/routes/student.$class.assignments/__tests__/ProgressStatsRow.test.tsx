import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import ProgressStatsRow, { type NextDue } from '../ProgressStatsRow';

const render = (nextDue: NextDue | null) =>
  renderToStaticMarkup(
    <ProgressStatsRow
      counts={{ completed: 0, current: 1, total: 1, dueThisWeek: 1 }}
      nextDue={nextDue}
      balance={0}
    />
  );

describe('ProgressStatsRow — next due', () => {
  it('says work due needs a git account', () => {
    const html = render({
      title: 'Lab 1',
      deadline: '2026-12-22T23:59:00Z',
      needsGitAccount: true,
    });
    expect(html).toContain('Lab 1');
    expect(html).toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
    expect(html).not.toContain('All caught up');
  });

  it('says so of nothing else', () => {
    expect(render({ title: 'Quiz 1', deadline: null })).not.toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
    expect(render(null)).toContain('All caught up');
  });
});
