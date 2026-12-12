// @vitest-environment jsdom
/**
 * ReposTeamCard: the other half of the old three-tab RetroTabsCard, plus a
 * genuinely new "Repos" tab the mockup adds (production has no general
 * "your repos" list today — only UpNextCard's repo-only-class fallback).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import ReposTeamCard, {
  type DashboardRepoRow,
  type SelfFormedNeedsTeam,
  type TeamSummary,
} from '../ReposTeamCard';

let container: HTMLDivElement;
let root: Root;

// A formed team renders antd's Avatar.Group, whose responsive hook calls
// window.matchMedia — absent in jsdom by default.
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (props: {
  repositories?: DashboardRepoRow[];
  team?: TeamSummary | null;
  needsTeam?: SelfFormedNeedsTeam | null;
}) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <ReposTeamCard
          repositories={props.repositories ?? []}
          team={props.team ?? null}
          needsTeam={props.needsTeam ?? null}
          classSlug="intro-101"
        />
      </MemoryRouter>
    );
  });
  return container;
};

const clickTab = (label: string) => {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === label)!;
  act(() => button.click());
};

describe('ReposTeamCard', () => {
  const repositories: DashboardRepoRow[] = [
    { id: 'repo1', title: 'cs31-ps4-recursion', url: '/repo/1', lastPushAt: null, joinHref: null },
  ];

  it('opens on the Repos tab by default', () => {
    const el = render({ repositories });
    expect(el.textContent).toContain('cs31-ps4-recursion');
  });

  it('opens on the Team tab instead when a self-formed team still needs forming', () => {
    const needsTeam: SelfFormedNeedsTeam = { moduleTitle: 'Problem Set 5', moduleSlug: 'ps5' };
    const el = render({ repositories, needsTeam });
    expect(el.textContent).toContain('Choose a team');
    expect(el.textContent).not.toContain('cs31-ps4-recursion');
  });

  it('shows a "Go to repo" link when the repository has a url and no joinHref', () => {
    const el = render({ repositories });
    expect(el.textContent).toContain('Go to repo');
  });

  it('shows a "Join team" link instead for a self-formed repo with no team yet', () => {
    const el = render({
      repositories: [
        { id: 'repo2', title: 'Group Project', url: null, lastPushAt: null, joinHref: '/join' },
      ],
    });
    expect(el.textContent).toContain('Join team');
    expect(el.textContent).not.toContain('Go to repo');
  });

  it('switches to the Team tab and shows the formed team', () => {
    const team: TeamSummary = {
      moduleTitle: 'Problem Set 5',
      moduleSlug: 'ps5',
      teamName: 'Recursion Rangers',
      members: [{ id: 'u1', name: 'You', login: 'you', image: null }],
      repoUrl: null,
    };
    const el = render({ repositories, team });
    clickTab('Team');
    expect(el.textContent).toContain('Recursion Rangers');
  });

  it('shows an empty state when there are no repositories', () => {
    const el = render({ repositories: [] });
    expect(el.textContent).toContain('No repositories yet');
  });
});
