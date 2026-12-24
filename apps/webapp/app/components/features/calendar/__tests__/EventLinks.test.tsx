import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { NEEDS_GIT_ACCOUNT_MESSAGE } from '~/utils/repoAccess';
import type { CalendarEventWithLinks } from '../types';

vi.mock('~/hooks/useGitWeb', () => ({
  useGitContext: () => ({ provider: 'GITHUB', login: 'org' }),
}));

const { default: EventLinks } = await import('../EventLinks');

const deadline = (over: Partial<CalendarEventWithLinks> = {}): CalendarEventWithLinks => ({
  id: 'deadline-a1',
  event_type: 'DEADLINE',
  title: 'Due: Lab 1',
  start_time: '2026-09-10T00:00:00Z',
  end_time: '2026-09-10T00:00:00Z',
  is_deadline: true,
  pages: [],
  slides: [],
  ...over,
});

const render = (event: CalendarEventWithLinks) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <EventLinks event={event} classSlug="cs1" slidesUrl="https://slides.test" />
    </MemoryRouter>
  );

describe('EventLinks — a deadline that needs a git account', () => {
  it('says so, and links nothing', () => {
    const html = render(deadline({ needs_git_account: true }));
    expect(html).toContain(NEEDS_GIT_ACCOUNT_MESSAGE);
    expect(html).not.toContain('<a ');
  });

  it('shows nothing for a deadline with no links and no such need', () => {
    expect(render(deadline())).toBe('');
  });
});
