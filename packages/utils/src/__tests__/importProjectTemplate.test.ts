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
    { title: 'project', hasProjectTemplate: true },
    { title: 'hw1', hasProjectTemplate: false },
    { title: 'capstone', hasProjectTemplate: true },
  ];
  const notesFor = (target: ReturnType<typeof github> | ReturnType<typeof gitlab>) =>
    projectTemplateNotes({ sourceOrganizationId: 'org-x', target, repositories });

  it('names each repository with a template, in order, when the template may be foreign', () => {
    expect(notesFor(github('org-y'))).toEqual([
      projectTemplateNote('project'),
      projectTemplateNote('capstone'),
    ]);
  });

  it('says nothing in the same organization or a Gitlab class', () => {
    expect(notesFor(github('org-x'))).toEqual([]);
    expect(notesFor(gitlab('g'))).toEqual([]);
  });
});

describe('projectTemplateNote', () => {
  it('names the repository and says what to do', () => {
    expect(projectTemplateNote('project')).toBe(
      "Github Project template: 'project' still points to a project in the source class's " +
        "organization, so its teams may get no project board. On the repository's form, choose " +
        'a template from this organization or clear it.'
    );
  });

  it('cuts a long title and flattens control characters, staying within what an agent is shown', () => {
    const note = projectTemplateNote(`a\nb${'x'.repeat(500)}`);
    const title = note.slice(PROJECT_TEMPLATE_NOTE_PREFIX.length + 1, note.indexOf("' still"));
    expect(Array.from(title)).toHaveLength(PROJECT_TEMPLATE_NOTE_TITLE_MAX);
    expect(title.startsWith('a b')).toBe(true);
    expect(title.endsWith('…')).toBe(true);
    expect(Array.from(note).length).toBeLessThanOrEqual(AGENT_JOB_WARNING_MAX_CHARS);
  });

  it('never splits a character made of two code units', () => {
    const note = projectTemplateNote('😀'.repeat(200));
    expect(note).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe('isProjectTemplateNote', () => {
  it('tells a project template note from any other warning', () => {
    expect(isProjectTemplateNote(projectTemplateNote('x'))).toBe(true);
    expect(isProjectTemplateNote('repository copy failed')).toBe(false);
    expect(isProjectTemplateNote(null)).toBe(false);
  });
});
