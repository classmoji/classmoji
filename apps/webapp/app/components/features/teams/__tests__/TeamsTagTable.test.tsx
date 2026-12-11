// @vitest-environment jsdom
/**
 * The owner's Teams tab, grouped by tag:
 *
 *   - tags in human order (project-2 before project-10), untagged teams last;
 *   - a team with two tags under both, counted once in the total;
 *   - a collapsed tag hides its teams, and a search opens it again;
 *   - the chevron works during a search; clearing the search brings back the
 *     collapsed tags from before it, and a new search opens every tag again;
 *   - a tag lists TEAMS_PER_TAG teams and a "Show all" row (named with its tag),
 *     except under a search; a tag of exactly TEAMS_PER_TAG gets no such row;
 *   - clicking the team's thumbnail (View) and Delete hand back the team of
 *     their row.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamsTagTableTeam } from '../TeamsTagTable';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no matchMedia; antd's Table subscribes to breakpoints on mount.
window.matchMedia ??= (() => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
})) as unknown as typeof window.matchMedia;

const { default: TeamsTagTable, TEAMS_PER_TAG } = await import('../TeamsTagTable');

let tagSeq = 0;
const team = (name: string, tags: string[] = []): TeamsTagTableTeam => ({
  id: `id-${name}`,
  name,
  slug: name.toLowerCase().replace(/\s+/g, '-'),
  avatar_url: null,
  tags: tags.map(t => ({ id: `tt-${++tagSeq}`, tag: { name: t } })),
  memberships: [],
});

// project-10 holds more teams than the cap; Delta is under two tags.
const many = Array.from({ length: TEAMS_PER_TAG + 2 }, (_, i) =>
  team(`Group ${String(i + 1).padStart(2, '0')}`, ['project-10'])
);
const delta = team('Delta', ['project-2', 'lab-partners']);
const TEAMS = [
  team('Alpha'),
  ...many,
  delta,
  team('Birch', ['project-2']),
  team('Cedar', ['lab-partners']),
];

let container: HTMLDivElement;
let root: Root;
const onView = vi.fn();
const onDelete = vi.fn();

const render = async (teams: TeamsTagTableTeam[], query = '') => {
  await act(async () => {
    root.render(
      <TeamsTagTable
        teams={teams}
        query={query}
        emptyText="No teams"
        onView={onView}
        onDelete={onDelete}
      />
    );
  });
};

/** Mirrors the route's filter on team name. */
const search = (query: string) =>
  render(
    TEAMS.filter(t => t.name.toLowerCase().includes(query.toLowerCase())),
    query
  );

const rows = (level: 0 | 1) => [
  ...container.querySelectorAll<HTMLTableRowElement>(`tr.ant-table-row-level-${level}`),
];
const groupNames = () => rows(0).map(r => r.querySelector('td')!.textContent!.trim());
/** The team names listed under a tag, in order. */
const teamsUnder = (tag: string) => {
  const out: string[] = [];
  let inGroup = false;
  for (const row of container.querySelectorAll<HTMLTableRowElement>('tr.ant-table-row')) {
    if (row.classList.contains('ant-table-row-level-0')) {
      inGroup = row.querySelector('td')!.textContent!.trim() === tag;
    } else if (inGroup && row.querySelector('[data-testid="team-thumbnail-view"]')) {
      // The thumbnail's bold line is the team name.
      out.push(row.querySelector('td .font-bold')!.textContent!.trim());
    }
  }
  return out;
};
const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    b => b.getAttribute('aria-label') === name || b.textContent === name
  );
const click = async (el: Element | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
};
const total = () => container.querySelector('[data-testid="teams-total"]')?.textContent;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onView.mockReset();
  onDelete.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('TeamsTagTable', () => {
  it('orders tags naturally with untagged teams last', async () => {
    await render(TEAMS);
    expect(groupNames()).toEqual(['lab-partners', 'project-2', 'project-10', 'No tags']);
    expect(teamsUnder('No tags')).toEqual(['Alpha']);
  });

  it('lists a team with two tags under both and counts it once', async () => {
    await render(TEAMS);
    expect(teamsUnder('lab-partners')).toContain('Delta');
    expect(teamsUnder('project-2')).toContain('Delta');
    // Alpha + 12 groups + Delta + Birch + Cedar: Delta once, not once per tag.
    expect(total()).toBe(`${1 + many.length + 3} teams`);
  });

  it('hides the teams of a collapsed tag', async () => {
    await render(TEAMS);
    await click(button('Collapse project-2'));
    expect(teamsUnder('project-2')).toEqual([]);
    expect(groupNames()).toContain('project-2');
    expect(teamsUnder('lab-partners')).toEqual(['Delta', 'Cedar']);

    await click(button('Expand project-2'));
    expect(teamsUnder('project-2')).toEqual(['Delta', 'Birch']);
  });

  it('opens a collapsed tag while searching and restores it after', async () => {
    await render(TEAMS);
    await click(button('Collapse project-10'));
    expect(teamsUnder('project-10')).toEqual([]);

    await search('Group 11');
    expect(groupNames()).toEqual(['project-10']);
    expect(teamsUnder('project-10')).toEqual(['Group 11']);
    expect(total()).toBe('1 team');

    await search('');
    expect(teamsUnder('project-10')).toEqual([]);
    expect(button('Expand project-10')).toBeTruthy();
  });

  it('lets the chevron collapse a tag during a search, and forgets it after', async () => {
    await render(TEAMS);
    // Before the search: lab-partners collapsed, project-10 open.
    await click(button('Collapse lab-partners'));
    expect(teamsUnder('lab-partners')).toEqual([]);

    await search('Group');
    expect(teamsUnder('project-10')).toEqual(many.map(t => t.name));
    const chevron = button('Collapse project-10')!;
    expect(chevron.getAttribute('aria-expanded')).toBe('true');

    await click(chevron);
    expect(teamsUnder('project-10')).toEqual([]);
    expect(groupNames()).toEqual(['project-10']);
    expect(button('Collapse project-10')).toBeUndefined();
    expect(button('Expand project-10')!.getAttribute('aria-expanded')).toBe('false');

    // Narrowing the same search keeps what was collapsed during it.
    await search('Group 1');
    expect(teamsUnder('project-10')).toEqual([]);
    await click(button('Expand project-10'));
    expect(teamsUnder('project-10')).toEqual(['Group 10', 'Group 11', 'Group 12']);
    await click(button('Collapse project-10'));

    // Cleared: exactly the collapsed set from before the search.
    await search('');
    expect(teamsUnder('lab-partners')).toEqual([]);
    expect(button('Expand lab-partners')!.getAttribute('aria-expanded')).toBe('false');
    expect(teamsUnder('project-10')).toHaveLength(TEAMS_PER_TAG);
    expect(button('Collapse project-10')!.getAttribute('aria-expanded')).toBe('true');

    // A new search starts with every tag open again.
    await search('e');
    expect(teamsUnder('lab-partners')).toEqual(['Delta', 'Cedar']);
    expect(button('Collapse lab-partners')!.getAttribute('aria-expanded')).toBe('true');
    expect(teamsUnder('project-2')).toEqual(['Delta']);
  });

  it('gives a tag of TEAMS_PER_TAG + 1 a "Show all" row and one of TEAMS_PER_TAG none', async () => {
    const exact = Array.from({ length: TEAMS_PER_TAG }, (_, i) =>
      team(`Exact ${i + 1}`, ['exact'])
    );
    const over = Array.from({ length: TEAMS_PER_TAG + 1 }, (_, i) =>
      team(`Over ${i + 1}`, ['over'])
    );
    await render([...exact, ...over]);
    expect(teamsUnder('exact')).toHaveLength(TEAMS_PER_TAG);
    expect(teamsUnder('over')).toHaveLength(TEAMS_PER_TAG);
    const showAll = [...container.querySelectorAll('button')].filter(b =>
      b.textContent?.startsWith('Show all')
    );
    expect(showAll.map(b => b.getAttribute('aria-label'))).toEqual([
      `Show all ${TEAMS_PER_TAG + 1} teams in over`,
    ]);
  });

  it('names the "Show all" button with its tag and says whether the tag is fully shown', async () => {
    const untagged = Array.from({ length: TEAMS_PER_TAG + 1 }, (_, i) => team(`Solo ${i + 1}`));
    await render([...TEAMS, ...untagged]);

    const showAll = button(`Show all ${many.length} teams in project-10`)!;
    expect(showAll.textContent).toBe(`Show all ${many.length} teams`);
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    // The untagged group goes by its visible label.
    const showAllUntagged = button(`Show all ${untagged.length + 1} teams in No tags`)!;
    expect(showAllUntagged.textContent).toBe(`Show all ${untagged.length + 1} teams`);
    expect(showAllUntagged.getAttribute('aria-expanded')).toBe('false');

    await click(showAll);
    const fewer = button('Show fewer teams in project-10')!;
    expect(fewer.textContent).toBe('Show fewer');
    expect(fewer.getAttribute('aria-expanded')).toBe('true');
  });

  it('caps a tag at TEAMS_PER_TAG teams behind "Show all", except under a search', async () => {
    await render(TEAMS);
    expect(teamsUnder('project-10')).toEqual(many.slice(0, TEAMS_PER_TAG).map(t => t.name));
    expect(button(`Show all ${many.length} teams`)).toBeTruthy();
    // Tags under the cap get no such row.
    expect(
      [...container.querySelectorAll('button')].filter(b => b.textContent?.startsWith('Show all'))
    ).toHaveLength(1);

    await click(button(`Show all ${many.length} teams`));
    expect(teamsUnder('project-10')).toEqual(many.map(t => t.name));
    await click(button('Show fewer'));
    expect(teamsUnder('project-10')).toHaveLength(TEAMS_PER_TAG);

    await search('Group');
    expect(teamsUnder('project-10')).toEqual(many.map(t => t.name));
    expect(button(`Show all ${many.length} teams`)).toBeUndefined();
    expect(total()).toBe(`${many.length} teams`);
  });

  it('hands View and Delete the team of their row', async () => {
    await render(TEAMS);
    const birch = rows(1).find(r => r.textContent?.includes('Birch'))!;
    await click(birch.querySelector('[data-testid="team-thumbnail-view"]')!);
    expect(onView).toHaveBeenCalledTimes(1);
    expect(onView.mock.calls[0][0]).toMatchObject({ id: 'id-Birch', slug: 'birch' });

    const cedar = rows(1).find(r => r.textContent?.includes('Cedar'))!;
    await click(cedar.querySelector('[data-testid="table-action-delete"]')!);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete.mock.calls[0][0]).toMatchObject({ id: 'id-Cedar' });
  });

  it('shows the empty text and no total without teams', async () => {
    await render([]);
    expect(container.textContent).toContain('No teams');
    expect(total()).toBeUndefined();
  });
});
