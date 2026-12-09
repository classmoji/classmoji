import { describe, expect, it } from 'vitest';
import {
  isProjectTemplateNote,
  PROJECT_TEMPLATE_NOTE_PREFIX,
  PROJECT_TEMPLATE_NOTE_TITLE_MAX,
  projectTemplateMayBeForeign,
  projectTemplateNote,
  projectTemplateNotes,
} from '../importProjectTemplate.ts';

/** How long a job warning may be before the agent's view cuts it (`AGENT_JOB_WARNING_MAX_CHARS`). */
const AGENT_JOB_WARNING_MAX_CHARS = 300;

const github = (organizationId: string | null) => ({ provider: 'GITHUB', organizationId }) as const;
const gitlab = (organizationId: string | null) => ({ provider: 'GITLAB', organizationId }) as const;
const length = (value: string) => Array.from(value).length;

describe('projectTemplateMayBeForeign', () => {
  it('is true for a Github target in another organization, or one not recorded yet', () => {
    expect(projectTemplateMayBeForeign('org-x', github('org-y'))).toBe(true);
    expect(projectTemplateMayBeForeign('org-x', github(null))).toBe(true);
    // A source with no organization read: not known to be the same one.
    expect(projectTemplateMayBeForeign(null, github('org-y'))).toBe(true);
    expect(projectTemplateMayBeForeign(undefined, github(null))).toBe(true);
  });

  it('is false in the same organization, and for any Gitlab target', () => {
    expect(projectTemplateMayBeForeign('org-x', github('org-x'))).toBe(false);
    expect(projectTemplateMayBeForeign('org-x', gitlab('g'))).toBe(false);
    expect(projectTemplateMayBeForeign('org-x', gitlab(null))).toBe(false);
  });
});

describe('projectTemplateNotes', () => {
  const repositories = [
    { title: 'project', type: 'GROUP', hasProjectTemplate: true },
    { title: 'hw1', type: 'INDIVIDUAL', hasProjectTemplate: false },
    // Holds a template, but only team repositories get boards.
    { title: 'solo', type: 'INDIVIDUAL', hasProjectTemplate: true },
    { title: 'capstone', type: 'GROUP', hasProjectTemplate: true },
    { title: 'teams-no-board', type: 'GROUP', hasProjectTemplate: false },
  ];
  const notesFor = (target: ReturnType<typeof github> | ReturnType<typeof gitlab>) =>
    projectTemplateNotes({ sourceOrganizationId: 'org-x', target, repositories });

  it('is one note naming the team repositories with a template, in title order', () => {
    expect(notesFor(github('org-y'))).toEqual([projectTemplateNote(['capstone', 'project'])]);
  });

  it('names the same repositories whatever order it is handed them in', () => {
    // As ticked on the web (the plan and the import) and as the picker lists them.
    const ticked = ['zeta', 'mid', 'alpha'].map(title => ({
      title,
      type: 'GROUP',
      hasProjectTemplate: true,
    }));
    const listed = [...ticked].reverse();
    const note = (repositories: typeof ticked) =>
      projectTemplateNotes({
        sourceOrganizationId: 'org-x',
        target: github('org-y'),
        repositories,
      });
    expect(note(ticked)).toEqual(note(listed));
    expect(note(ticked)).toEqual([projectTemplateNote(['alpha', 'mid', 'zeta'])]);
    expect(note(ticked)[0]).toContain("'alpha', 'mid' and 1 more");
  });

  it('says nothing for an individual repository with a template', () => {
    expect(
      projectTemplateNotes({
        sourceOrganizationId: 'org-x',
        target: github('org-y'),
        repositories: [{ title: 'solo', type: 'INDIVIDUAL', hasProjectTemplate: true }],
      })
    ).toEqual([]);
  });

  it('says nothing in the same organization or a Gitlab class', () => {
    expect(notesFor(github('org-x'))).toEqual([]);
    expect(notesFor(gitlab('g'))).toEqual([]);
  });
});

describe('projectTemplateNote', () => {
  it('one repository', () => {
    expect(projectTemplateNote(['project'])).toBe(
      "Github Project template: 'project' came from a class in another organization, so its " +
        'template may not belong to this one. If not, its teams get no project board: on the ' +
        "repository's form, choose a template from this organization or clear it."
    );
  });

  it('two repositories', () => {
    expect(projectTemplateNote(['project', 'capstone'])).toBe(
      "Github Project template: 'project' and 'capstone' came from a class in another " +
        'organization, so their templates may not belong to this one. If not, their teams get ' +
        "no project board: on each repository's form, choose one from this organization or " +
        'clear it.'
    );
  });

  it('many repositories: two named, then how many more', () => {
    expect(projectTemplateNote(['a', 'b', 'c', 'd', 'e'])).toBe(
      "Github Project template: 'a', 'b' and 3 more came from a class in another " +
        'organization, so their templates may not belong to this one. If not, their teams get ' +
        "no project board: on each repository's form, choose one from this organization or " +
        'clear it.'
    );
  });

  it('cuts a long title and flattens control characters', () => {
    const note = projectTemplateNote([`a\nb${'x'.repeat(500)}`]);
    const title = note.slice(PROJECT_TEMPLATE_NOTE_PREFIX.length + 1, note.indexOf("' came"));
    expect(length(title)).toBe(PROJECT_TEMPLATE_NOTE_TITLE_MAX);
    expect(title.startsWith('a b')).toBe(true);
    expect(title.endsWith('…')).toBe(true);
  });

  it('fits what an agent is shown, whatever the titles and the count', () => {
    const long = '😀'.repeat(500);
    expect(length(projectTemplateNote([long]))).toBeLessThanOrEqual(AGENT_JOB_WARNING_MAX_CHARS);
    expect(length(projectTemplateNote([long, long]))).toBeLessThanOrEqual(
      AGENT_JOB_WARNING_MAX_CHARS
    );
    // The largest count an array can hold.
    const most = [long, long];
    most.length = 2 ** 32 - 1;
    const note = projectTemplateNote(most);
    expect(note).toContain(`and ${2 ** 32 - 3} more`);
    expect(length(note)).toBeLessThanOrEqual(AGENT_JOB_WARNING_MAX_CHARS);
  });

  it('never splits a character made of two code units', () => {
    const note = projectTemplateNote(['😀'.repeat(200)]);
    expect(note).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe('isProjectTemplateNote', () => {
  it('tells a project template note from any other warning', () => {
    expect(isProjectTemplateNote(projectTemplateNote(['x']))).toBe(true);
    expect(isProjectTemplateNote('repository copy failed')).toBe(false);
    expect(isProjectTemplateNote(null)).toBe(false);
  });
});
