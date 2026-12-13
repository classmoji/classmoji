// @vitest-environment jsdom
/**
 * ReposTeamCard: the other half of the old three-tab RetroTabsCard, plus a
 * genuinely new "Repos" tab the mockup adds (production has no general
 * "your repos" list today — only UpNextCard's repo-only-class fallback).
 * The Team tab is a simple list, like Repos — every self-formed module the
 * student is part of, not just a single newest team (the old RetroTabsCard's
 * own pre-existing limitation, from before this redesign).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ReposTeamCard, {
  type DashboardRepoRow,
  type SelfFormedNeedsTeam,
  type TeamSummary,
} from '../ReposTeamCard';

let container: HTMLDivElement;
let root: Root;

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
  teams?: TeamSummary[];
  needsTeamRows?: SelfFormedNeedsTeam[];
}) => {
  act(() => {
    root.render(
      <MemoryRouter>
        <ReposTeamCard
          repositories={props.repositories ?? []}
          teams={props.teams ?? []}
          needsTeamRows={props.needsTeamRows ?? []}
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
    const el = render({ repositories, needsTeamRows: [needsTeam] });
    expect(el.textContent).toContain('Choose a team');
    expect(el.textContent).not.toContain('cs31-ps4-recursion');
  });

  it('makes the repo name itself the link when it has a url and no joinHref', () => {
    const el = render({ repositories });
    const link = [...el.querySelectorAll('a')].find(a => a.textContent?.includes('cs31-ps4-recursion'));
    expect(link?.getAttribute('href')).toBe('/repo/1');
  });

  it('shows a "Join team" link instead for a self-formed repo with no url, no name link', () => {
    const el = render({
      repositories: [
        { id: 'repo2', title: 'Group Project', url: null, lastPushAt: null, joinHref: '/join' },
      ],
    });
    expect(el.textContent).toContain('Join team');
    const nameLink = [...el.querySelectorAll('a')].find(a => a.textContent?.includes('Group Project'));
    expect(nameLink).toBeUndefined();
  });

  it('switches to the Team tab and lists every formed team, not just one', () => {
    const teams: TeamSummary[] = [
      {
        moduleTitle: 'Problem Set 5',
        moduleSlug: 'ps5',
        teamName: 'Recursion Rangers',
        members: [{ id: 'u1', name: 'You', login: 'you', image: null }],
      },
      {
        moduleTitle: 'Final Project',
        moduleSlug: 'final-project',
        teamName: 'Team Alpha',
        members: [
          { id: 'u1', name: 'You', login: 'you', image: null },
          { id: 'u2', name: 'A Friend', login: 'friend', image: null },
        ],
      },
    ];
    const el = render({ repositories, teams });
    clickTab('Team');
    expect(el.textContent).toContain('Recursion Rangers');
    expect(el.textContent).toContain('Team Alpha');
  });

  it('lists a team still to form above already-formed teams', () => {
    const needsTeam: SelfFormedNeedsTeam = { moduleTitle: 'Problem Set 6', moduleSlug: 'ps6' };
    const teams: TeamSummary[] = [
      {
        moduleTitle: 'Problem Set 5',
        moduleSlug: 'ps5',
        teamName: 'Recursion Rangers',
        members: [{ id: 'u1', name: 'You', login: 'you', image: null }],
      },
    ];
    const el = render({ repositories, teams, needsTeamRows: [needsTeam] });
    clickTab('Team');
    const needsIdx = el.textContent!.indexOf('Problem Set 6');
    const teamIdx = el.textContent!.indexOf('Recursion Rangers');
    expect(needsIdx).toBeGreaterThan(-1);
    expect(teamIdx).toBeGreaterThan(needsIdx);
  });

  it('shows an empty state when there are no repositories', () => {
    const el = render({ repositories: [] });
    expect(el.textContent).toContain('No repositories yet');
  });
});
